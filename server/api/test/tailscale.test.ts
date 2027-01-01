/*
 * Admin -> Tailscale end to end: the /api/v1/tailscale routes and the service (tailscale/service.ts) on a real
 * database, with tshelper running in-process (createHelperServer) over the fake tailscaled, and the fake
 * Tailscale API. The monitor is driven by calling tick() with an injected clock. Synthetic values only: keys and
 * secrets are made at run time (fakeSecret), addresses are in 100.64.0.0/10, 198.18.0.0/15 and 192.0.2.0/24.
 *
 * Every request carries its own X-Forwarded-For (the harness trusts 127.0.0.1), so the per-route rate limits,
 * keyed by the client address, never interfere between tests.
 */
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import type http from "node:http";
import type os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseTsKey, SECRET_MASK, type TsCredentialSaveResult, type TsDevice, type TsDevicesResponse, type TsStatus } from "@segap/shared";
import { migrate } from "../src/migrate.js";
import { createHelperServer } from "../src/tailscale/helper.js";
import { TsHelper } from "../src/tailscale/helperclient.js";
import { LocalApi } from "../src/tailscale/localapi.js";
import { PAUSE_DEAUTHORIZED, PAUSE_EXPIRED_EARLY, PAUSE_REMOVED, type TsRow } from "../src/tailscale/logic.js";
import { createTailscaleService, type TailscaleService } from "../src/tailscale/service.js";
import { applyRow } from "../src/tailscale/store.js";
import { TailscaleApi } from "../src/tailscale/tsapi.js";
import type { HelperLimits, PeerStatus } from "../src/tailscale/types.js";
import { FAKE_SELF, startFakeTailscaled, testSocketPath, type FakeTailscaled, type FakeTailscaledOptions } from "./fakes/tailscaled.js";
import { fakeSecret, startFakeTsApi, type FakeOAuthClient, type FakeTsApi } from "./fakes/tsapi.js";
import { createTestDb, MIGRATIONS, openSocket, sleep, startServer, waitFor, type TestServer } from "./harness.js";

const MIN = 60_000;
const DAY = 86_400_000;
const TAG = "tag:segap-mgmt";
const SELF_ID = FAKE_SELF.ID;
const LINK = "https://login.tailscale.com/a/" + "f4k3l1nkd1aa";

let t: TestServer;
/** Every secret and key the tests made (the leak checks at the end look for them). */
const secrets: string[] = [];
const rigs: Rig[] = [];
const cleanup: (() => Promise<void>)[] = [];

beforeAll(async () => {
  t = await startServer("tailscale");
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  expect(ok.status).toBe(200);
  t.cookies["admin"] = ok.sid!;
  for (const [u, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    expect((await t.api("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` })).status).toBe(200);
    const login = await t.api("POST", "/api/v1/auth/login", { username: u, password: `long-password-${u}` }, null);
    t.cookies[u] = login.sid!;
  }
});

afterAll(async () => {
  await t?.close();
});

beforeEach(async () => {
  await t.ctx.db.query("DELETE FROM tailscale_settings");
  await t.ctx.db.query("INSERT INTO tailscale_settings (id) VALUES (1)");
  await t.ctx.db.query("DELETE FROM devices");
});

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

/* ---------------------------------------------------------------- the rig */

let ipSeq = 0;
/** A client address of its own for each request (198.18.0.0/15, a benchmarking range). */
const nextIp = () => {
  ipSeq += 1;
  return `198.18.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
};

function call(method: string, path: string, body?: unknown, who: string | null = "admin", extra: Record<string, string> = {}) {
  return t.api(method, path, body, who, { "x-forwarded-for": nextIp(), ...extra });
}

interface Rig {
  ts: FakeTailscaled;
  fake: FakeTsApi;
  svc: TailscaleService;
  clock: { t: number };
  logs: string[];
  helperLogs: string[];
  advance(ms: number): void;
  /** Stops tshelper (its socket goes away). */
  stopHelper(): Promise<void>;
  /** Another service on the same helper, fake API and database: the server after a restart (no memory). */
  newService(): TailscaleService;
}

interface RigOptions {
  ts?: FakeTailscaledOptions;
  /** false: no helper configured (MGMT_TS_HELPER empty). */
  helper?: boolean;
  /** Tailnet addresses on this server's interfaces (tailscale0). */
  ifaces?: string[];
  /** The API client's fetch (default: Node's). */
  fetchImpl?: typeof fetch;
  /** tshelper's answer limits (default HELPER_ANSWER_MS). */
  answerMs?: HelperLimits;
  /** As with the package: no containerboot logs in by itself. */
  plainTailscaled?: boolean;
}

function ifacesOf(ips: string[]): NodeJS.Dict<os.NetworkInterfaceInfo[]> {
  return {
    tailscale0: ips.map((address) => ({
      address, netmask: "", family: address.includes(":") ? "IPv6" : "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: null, scopeid: 0,
    }) as os.NetworkInterfaceInfo),
  };
}

function listenOn(server: http.Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
}

/** The fakes, tshelper in-process over the fake tailscaled, and a service on the test server's database (ctx.tailscale). */
async function rig(o: RigOptions = {}): Promise<Rig> {
  const clock = { t: Math.floor(Date.now() / 1000) * 1000 };
  const ts = await startFakeTailscaled(o.ts ?? {});
  const fake = await startFakeTsApi({ now: () => clock.t });
  const logs: string[] = [];
  const helperLogs: string[] = [];
  // the helper's own clock only spaces login links (3 s): every reading is 10 s later
  let helperT = 0;
  const server = createHelperServer({
    local: new LocalApi({ socketPath: ts.path, timeoutMs: 3000 }), log: (l) => helperLogs.push(l), keyLoginTimeoutMs: 5000,
    answerMs: o.answerMs, now: () => (helperT += 10_000),
  });
  const path = testSocketPath("tsd1");
  await listenOn(server, path);
  let helperUp = true;
  const stopHelper = async () => {
    if (!helperUp) return;
    helperUp = false;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  const capture = (level: string) => (obj: unknown, msg?: string) => {
    logs.push(`${level} ${JSON.stringify(obj)} ${msg ?? ""}`);
  };
  const newService = () => createTailscaleService({
    db: t.ctx.db, ring: t.ctx.ring, publicUrl: t.ctx.cfg.publicUrl,
    log: { info: capture("info"), warn: capture("warn"), error: capture("error"), debug: capture("debug") },
    helper: o.helper === false ? null : new TsHelper({ socketPath: path, timeoutMs: 3000 }),
    api: new TailscaleApi({ baseUrl: fake.url, fetchImpl: o.fetchImpl }), now: () => clock.t, ifaces: () => ifacesOf(o.ifaces ?? []), lockWaitMs: 300,
    plainTailscaled: o.plainTailscaled,
  });
  const svc = newService();
  t.ctx.tailscale = svc;
  const r: Rig = { ts, fake, svc, clock, logs, helperLogs, advance: (ms) => { clock.t += ms; }, stopHelper, newService };
  rigs.push(r);
  cleanup.push(async () => {
    svc.stop();
    await stopHelper();
    await ts.close();
    await fake.close();
  });
  return r;
}

const RUNNING: FakeTailscaledOptions = { state: "Running", haveNodeKey: true };

/** This server's machine in the fake API (the same-tailnet check finds it). */
function addSelf(r: Rig, over: Parameters<FakeTsApi["addDevice"]>[0] = { nodeId: SELF_ID }) {
  return r.fake.addDevice({ hostname: "segap-mgmt", name: "segap-mgmt.tail1234.ts.net", addresses: [...FAKE_SELF.TailscaleIPs!], ...over });
}

/** Stores an OAuth client through the route (its checks must pass). */
async function saveOauth(r: Rig, o: { scope?: string; tags?: string[] } = {}): Promise<FakeOAuthClient> {
  const c = r.fake.addOAuthClient(o);
  secrets.push(c.secret);
  const res = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", secret: c.secret, tags: c.tags });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return c;
}

const row = async (): Promise<TsRow> => (await t.ctx.db.query("SELECT * FROM tailscale_settings WHERE id = 1")).rows[0];
const setRow = (set: Partial<TsRow>) => applyRow(t.ctx.db, set);
const lastAudit = async (action: string) =>
  (await t.ctx.db.query("SELECT * FROM audit_log WHERE action = $1 ORDER BY id DESC LIMIT 1", [action])).rows[0] ?? null;
const auditCount = async (action: string) =>
  Number((await t.ctx.db.query("SELECT count(*)::int AS n FROM audit_log WHERE action = $1", [action])).rows[0].n);
const status = async (r: Rig, query = ""): Promise<TsStatus> => {
  r.advance(5_000);
  const res = await call("GET", `/api/v1/tailscale/status${query}`);
  expect(res.status).toBe(200);
  return res.json as TsStatus;
};
/** The `start` requests that carried an auth key. */
const keyStarts = (r: Rig) => r.ts.starts().filter((b) => typeof b["AuthKey"] === "string");

function peer(id: string, host: string, ips: string[], over: Partial<PeerStatus> = {}): PeerStatus {
  return {
    ID: id, PublicKey: `nodekey:${id}`, HostName: host, DNSName: `${host}.tail0000.ts.net.`, OS: "linux", TailscaleIPs: ips,
    Online: true, Created: "2026-01-01T00:00:00Z", UserID: 1, ...over,
  };
}

async function addPhone(name: string, o: { nodeId?: string; ip?: string; ipAt?: Date; groups?: unknown[]; deleted?: boolean } = {}): Promise<string> {
  const id = (await t.ctx.db.query(
    `INSERT INTO devices (name, tailnet_node_id, tailnet_ip, tailnet_ip_at, deleted_at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [name, o.nodeId ?? null, o.ip ?? null, o.ipAt ?? (o.ip ? new Date() : null), o.deleted ? new Date() : null])).rows[0].id as string;
  if (o.groups) {
    await t.ctx.db.query(`INSERT INTO device_configs (device_id, rev, config, source) VALUES ($1, 'r1', $2, 'device')`,
      [id, JSON.stringify({ groups: o.groups })]);
  }
  return id;
}

const CAR_WIFI = { id: "g1", name: "Car Wi-Fi", shareSubnet: true, exitNodeIp: "" };

/* ---------------------------------------------------------------- roles */

const ROUTES: [string, string, unknown?][] = [
  ["GET", "/api/v1/tailscale/status"],
  ["POST", "/api/v1/tailscale/login", { method: "link" }],
  ["POST", "/api/v1/tailscale/logout", { confirm: "segap-mgmt" }],
  ["POST", "/api/v1/tailscale/resume", {}],
  ["POST", "/api/v1/tailscale/self/approve", {}],
  ["POST", "/api/v1/tailscale/self/tags", { confirm: true }],
  ["GET", "/api/v1/tailscale/devices"],
  ["POST", "/api/v1/tailscale/devices/nOTHER1CNTRL/approve", {}],
  ["POST", "/api/v1/tailscale/devices/nOTHER1CNTRL/name", { name: "other-one" }],
  ["POST", "/api/v1/tailscale/devices/nOTHER1CNTRL/key-expiry", { disabled: true }],
  ["DELETE", "/api/v1/tailscale/devices/nOTHER1CNTRL"],
  ["GET", "/api/v1/tailscale/credentials"],
  ["PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", secret: "", tags: [TAG] }],
  ["DELETE", "/api/v1/tailscale/credentials/api"],
  ["POST", "/api/v1/tailscale/credentials/api/test-mint", {}],
  ["PUT", "/api/v1/tailscale/credentials/authkey", { key: "" }],
  ["DELETE", "/api/v1/tailscale/credentials/authkey"],
  ["PATCH", "/api/v1/tailscale/settings", { autoRelogin: true }],
  ["GET", "/api/v1/tailscale/funnel"],
  ["PUT", "/api/v1/tailscale/funnel", { mode: "on" }],
];
/** ROUTES with valid bodies (fresh synthetic secrets). */
const validRoutes = (): [string, string, unknown?][] => ROUTES.map(([m, p, b]) => {
  if (p.endsWith("/credentials/api") && m === "PUT") {
    const secret = fakeSecret("client");
    secrets.push(secret);
    return [m, p, { kind: "oauth", secret, tags: [TAG] }];
  }
  if (p.endsWith("/credentials/authkey") && m === "PUT") {
    const key = fakeSecret("auth");
    secrets.push(key);
    return [m, p, { key }];
  }
  return [m, p, b];
});

describe("roles", () => {
  it("viewers and operators get 403 on all 20 routes, and changes need the CSRF header", async () => {
    const r = await rig({ ts: RUNNING });
    const routes = validRoutes();
    expect(routes).toHaveLength(20);
    for (const who of ["view", "op"]) {
      for (const [m, p, b] of routes) {
        const res = await call(m, p, b, who);
        expect(res.status, `${who} ${m} ${p}`).toBe(403);
        expect(res.json.error.code).toBe("forbidden");
      }
    }
    for (const [m, p, b] of routes.filter(([m]) => m !== "GET")) {
      const res = await call(m, p, b, "admin", { "x-requested-with": "nope" });
      expect(res.status, `${m} ${p}`).toBe(403);
      expect(res.json.error.message).toMatch(/x-requested-with/);
    }
    // nothing reached tailscaled or the Tailscale API
    expect(r.ts.writes()).toEqual([]);
    expect(r.fake.requests).toEqual([]);
    // not logged in at all: 401
    expect((await call("GET", "/api/v1/tailscale/status", undefined, null)).status).toBe(401);
  });

  it("a node ID that is not one is 404", async () => {
    await rig({ ts: RUNNING });
    expect((await call("DELETE", "/api/v1/tailscale/devices/not-an-id!")).status).toBe(404);
    expect((await call("POST", `/api/v1/tailscale/devices/${"n".repeat(65)}/approve`, {})).status).toBe(404);
  });
});

/* ---------------------------------------------------------------- status */

describe("status", () => {
  it("maps a Running server's status", async () => {
    const r = await rig({ ts: { ...RUNNING, certDomains: ["segap-mgmt.example.ts.net"] } });
    const s = await status(r);
    expect(s.state).toBe("Running");
    expect(s.self).toMatchObject({
      nodeId: SELF_ID, machineName: "segap-mgmt", dnsName: "segap-mgmt.tail0000.ts.net", hostName: "segap-mgmt",
      httpsUrl: "https://segap-mgmt.example.ts.net", ips: FAKE_SELF.TailscaleIPs, keyExpiry: null, keyExpiryDisabled: true, online: true, tags: [],
    });
    expect(s).toMatchObject({
      tailnet: "example.org", version: r.ts.version, publicUrl: t.ctx.cfg.publicUrl, publicUrlMatches: true, unavailable: null,
      loginUrl: null, restartLoop: false, selfTagged: null, deauthorized: false, reclaim: null,
      api: { configured: false, canRead: false, canAct: false, canMint: false, tags: [] },
    });
    expect(s.relogin).toMatchObject({ enabled: true, paused: null, cause: null });
    expect(r.svc.httpsOrigin()).toBe("https://segap-mgmt.example.ts.net");
    // the certificate is for another name: MGMT_PUBLIC_URL does not match
    r.ts.certDomains = ["segap-mgmt.tail0000.ts.net"];
    expect((await status(r)).publicUrlMatches).toBe(false);
    expect(r.svc.httpsOrigin()).toBe("https://segap-mgmt.tail0000.ts.net");
  });

  it("is unavailable/tailscaled while the Tailscale container is down, and unavailable/helper while tshelper is", async () => {
    const r = await rig({ ts: RUNNING });
    await r.ts.close();
    let s = await status(r);
    expect(s.state).toBe("unavailable");
    expect(s.unavailable?.reason).toBe("tailscaled");
    await r.stopHelper();
    s = await status(r);
    expect(s.state).toBe("unavailable");
    expect(s.unavailable?.reason).toBe("helper");
    // a change says which part is not answering
    const out = await call("POST", "/api/v1/tailscale/resume", {});
    expect(out.status).toBe(503);
    expect(out.json.error.code).toBe("tailscale_unavailable");
    expect(out.json.error.message).toMatch(/tshelper/);
  });

  it("three restarts of the Tailscale container within 10 min are a restart loop", async () => {
    const r = await rig({ ts: RUNNING });
    await r.svc.tick();
    const restart = async () => {
      await r.ts.close();
      r.advance(10_000);
      await r.svc.tick();
      await r.ts.listen();
      r.advance(10_000);
      await r.svc.tick();
    };
    await restart();
    await restart();
    expect((await r.svc.status()).restartLoop).toBe(false);
    await restart();
    expect((await r.svc.status()).restartLoop).toBe(true);
    r.advance(11 * MIN);
    await r.svc.tick();
    expect((await r.svc.status()).restartLoop).toBe(false);
  });

  it("a tailscaled that does not answer in time is unavailable/tailscaled, and its recovery is not a restart", async () => {
    const r = await rig({ ts: RUNNING, answerMs: { read: 200, change: 400, keyLogin: 2_000 } });
    await r.svc.tick();
    for (let i = 0; i < 3; i++) {
      r.ts.hang.add("status");
      r.advance(10_000);
      await r.svc.tick();
      expect((await r.svc.status()).unavailable).toEqual({ reason: "tailscaled", detail: "timeout" });
      r.ts.hang.delete("status");
      r.advance(10_000);
      await r.svc.tick();
      expect((await r.svc.status()).state).toBe("Running");
    }
    expect((await r.svc.status()).restartLoop).toBe(false);
  });

  it("restarts the server caused (a logout) are not counted", async () => {
    const r = await rig({ ts: RUNNING });
    await r.svc.tick();
    expect((await call("POST", "/api/v1/tailscale/logout", { confirm: "segap-mgmt", autoRelogin: false })).status).toBe(200);
    for (let i = 0; i < 3; i++) {
      await r.ts.close();
      r.advance(5_000);
      await r.svc.tick();
      await r.ts.listen();
      r.advance(5_000);
      await r.svc.tick();
    }
    expect((await r.svc.status()).restartLoop).toBe(false);
  });
});

/* ---------------------------------------------------------------- API access */

describe("Tailscale API access", () => {
  it("saves an OAuth client after its checks; only the mask is ever shown, the secret is encrypted", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    const c = r.fake.addOAuthClient();
    secrets.push(c.secret);
    const res = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", secret: c.secret, tags: [TAG] });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const out = res.json as TsCredentialSaveResult;
    expect(out.checks.map((x) => x.name)).toEqual(["Format", "Token exchange", "Reads machines", "Same tailnet",
      "Approves, renames and removes machines", "Logs this server back in"]);
    expect(out.checks.every((x) => x.ok === true)).toBe(true);
    expect(out.credentials.api).toMatchObject({
      kind: "oauth", id: c.clientId, secret: SECRET_MASK, scopes: ["devices:core", "auth_keys"], tags: [TAG], canRead: true, canAct: true,
      canMint: true, canReadKeys: true, savedBy: "root", lastError: null,
    });
    // this server is not tagged yet; the blast radius is always stated
    expect(out.warnings.some((w) => w.includes(`not tagged ${TAG}`))).toBe(true);
    expect(out.warnings.some((w) => w.includes("skip device approval"))).toBe(true);
    expect(JSON.stringify(res.json)).not.toContain(c.secret);

    const get = await call("GET", "/api/v1/tailscale/credentials");
    expect(get.json.api.secret).toBe(SECRET_MASK);
    expect(JSON.stringify(get.json)).not.toContain(c.secret);
    const stored = await row();
    expect(stored.api_secret_enc).toMatch(/^v1:/);
    expect(stored.api_secret_enc).not.toContain(c.secret.split("-").pop()!);
    const a = await lastAudit("tailscale.api.save");
    expect(a.details).toEqual({ kind: "oauth", id: c.clientId, scopes: ["devices:core", "auth_keys"], tags: [TAG] });
    expect(a.summary).toBe(`saved Tailscale API access (OAuth client ${c.clientId})`);

    const s = await status(r);
    expect(s.api).toEqual({ configured: true, canRead: true, canAct: true, canMint: true, tags: [TAG] });
    expect(s.selfTagged).toBe(false);
  });

  it("warns about tagging only while the server lacks the client's tags", async () => {
    const r = await rig({ ts: { ...RUNNING, self: { Tags: [TAG] } } });
    addSelf(r);
    const c = r.fake.addOAuthClient();
    secrets.push(c.secret);
    const res = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", secret: c.secret, tags: [TAG] });
    expect(res.status).toBe(200);
    expect(res.json.warnings.some((w: string) => w.includes("not tagged"))).toBe(false);
    expect(res.json.warnings.some((w: string) => w.includes("skip device approval"))).toBe(true);
    expect((await status(r)).selfTagged).toBe(true);
  });

  it("refuses a secret the Tailscale API refuses (400 tailscale_credential) and stores nothing", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    const secret = fakeSecret("client");
    secrets.push(secret);
    const res = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", secret, tags: [TAG] });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("tailscale_credential");
    const failed = res.json.error.details.checks.find((x: { ok: boolean | null }) => x.ok === false);
    expect(failed.name).toBe("Token exchange");
    expect(failed.message).toMatch(/OAuth client was refused/);
    expect(JSON.stringify(res.json)).not.toContain(secret);
    expect((await row()).api_kind).toBeNull();
    // a typed client ID must be the secret's
    const c = r.fake.addOAuthClient();
    secrets.push(c.secret);
    const wrong = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", clientId: "kOTHER9CNTRL", secret: c.secret, tags: [TAG] });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error.code).toBe("tailscale_credential");
    expect((await row()).api_kind).toBeNull();
  });

  it("refuses a credential of another tailnet", async () => {
    const r = await rig({ ts: RUNNING });
    r.fake.addDevice({ nodeId: "nOTHER1CNTRL", addresses: ["100.90.0.9"] });
    const c = r.fake.addOAuthClient();
    secrets.push(c.secret);
    const res = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", secret: c.secret, tags: [TAG] });
    expect(res.status).toBe(400);
    // the whole answer when it fails, so the failed check's message shows
    expect(res.json.error.details.checks.find((x: { ok: boolean | null }) => x.ok === false).name, JSON.stringify(res.json)).toBe("Same tailnet");
    expect((await row()).api_kind).toBeNull();
  });

  it("a connection to the API that could not be opened at first does not fail a check", async () => {
    // the token exchange's first connection fails before anything is sent (refused, or a local port clash)
    let refused = 0;
    const r = await rig({
      ts: RUNNING,
      fetchImpl: async (input, init) => {
        if (refused === 0 && String(input).endsWith("/oauth/token")) {
          refused += 1;
          throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect EADDRINUSE 127.0.0.1:1"), { code: "EADDRINUSE", syscall: "connect" }) });
        }
        return fetch(input, init);
      },
    });
    r.fake.addDevice({ nodeId: "nOTHER1CNTRL", addresses: ["100.90.0.9"] });
    const c = r.fake.addOAuthClient();
    secrets.push(c.secret);
    const res = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", secret: c.secret, tags: [TAG] });
    expect(refused).toBe(1);
    expect(res.status).toBe(400);
    const checks = res.json.error.details.checks as { name: string; ok: boolean | null }[];
    expect(checks.find((x) => x.name === "Token exchange")?.ok, JSON.stringify(res.json)).toBe(true);
    expect(checks.find((x) => x.ok === false)?.name).toBe("Same tailnet");
    expect(r.fake.exchanges).toBe(1);
  });

  it("saves a read-only client with the checks it cannot pass as warnings", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    const c = await saveOauth(r, { scope: "devices:core:read" });
    const get = await call("GET", "/api/v1/tailscale/credentials");
    expect(get.json.api).toMatchObject({ id: c.clientId, canRead: true, canAct: false, canMint: false, canReadKeys: false });
    // and the save result said so
    const again = r.fake.addOAuthClient({ scope: "devices:core:read" });
    secrets.push(again.secret);
    const res = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", secret: again.secret, tags: [TAG] });
    const act = res.json.checks.find((x: { name: string }) => x.name.startsWith("Approves"));
    expect(act.ok).toBeNull();
    expect(act.message).toMatch(/Devices: Core, write/);
    expect(res.json.checks.find((x: { name: string }) => x.name === "Logs this server back in").ok).toBeNull();
  });

  it("saves an access token with its expiry", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    const token = fakeSecret("api");
    secrets.push(token);
    const id = parseTsKey(token)!.id;
    const expires = new Date(r.clock.t + 30 * DAY).toISOString();
    r.fake.addToken(token, ["all"]);
    r.fake.addKey({ id, keyType: "api", expires });
    const res = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "token", token });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.credentials.api).toMatchObject({ kind: "token", id, secret: SECRET_MASK, expiresAt: expires, canRead: true, canAct: true, canMint: false });
    expect(res.json.warnings.some((w: string) => w.includes("rights of the user"))).toBe(true);
    expect(JSON.stringify(res.json)).not.toContain(token);
  });

  it("test-mint creates a tagged single-use key and deletes it at once; removing API access forgets the credential", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    const c = await saveOauth(r);
    const res = await call("POST", "/api/v1/tailscale/credentials/api/test-mint", {});
    expect(res.status).toBe(200);
    expect(res.json.checks.map((x: { ok: boolean | null }) => x.ok)).toEqual([true, true]);
    const created = r.fake.calls("POST /tailnet/-/keys");
    expect(created).toHaveLength(1);
    expect(created[0]!.body).toMatchObject({
      capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: [TAG] } } }, expirySeconds: 3600,
    });
    expect(r.fake.calls("DELETE /tailnet/-/keys/:id")).toHaveLength(1);
    expect(r.fake.keys.size).toBe(0);
    expect((await lastAudit("tailscale.api.test_mint")).details).toMatchObject({ kind: "oauth", id: c.clientId, ok: true });

    const del = await call("DELETE", "/api/v1/tailscale/credentials/api");
    expect(del.status).toBe(200);
    expect(del.json.api).toBeNull();
    expect((await row()).api_secret_enc).toBeNull();
    expect((await lastAudit("tailscale.api.clear")).details).toEqual({ kind: "oauth", id: c.clientId });
    const again = await call("POST", "/api/v1/tailscale/credentials/api/test-mint", {});
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe("tailscale_no_credentials");
  });
});

/* ---------------------------------------------------------------- stored auth key */

describe("stored auth key", () => {
  const caps = (o: Partial<{ reusable: boolean; ephemeral: boolean; preauthorized: boolean; tags: string[] }> = {}) =>
    ({ devices: { create: { reusable: true, ephemeral: false, preauthorized: true, tags: [TAG], ...o } } });

  it("reads the key's settings through the API and stores them", async () => {
    const r = await rig({ ts: { state: "NeedsLogin" } });
    await saveOauth(r);
    const key = fakeSecret("auth");
    secrets.push(key);
    const id = parseTsKey(key)!.id;
    r.fake.addKey({ id, key, capabilities: caps() });
    const res = await call("PUT", "/api/v1/tailscale/credentials/authkey", { key });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.credentials.authKey).toMatchObject({
      keyId: id, key: SECRET_MASK, reusable: true, ephemeral: false, preauthorized: true, tags: [TAG], failed: false, savedBy: "root", warnings: [],
    });
    expect(res.json.warnings).toEqual([]);
    expect(JSON.stringify(res.json)).not.toContain(key);
    const stored = await row();
    expect(stored.authkey_caps).toEqual({ reusable: true, ephemeral: false, preauthorized: true, tags: [TAG] });
    expect(stored.authkey_enc).toMatch(/^v1:/);
    expect(stored.authkey_id).toBe(id);
    expect((await lastAudit("tailscale.authkey.save")).summary).toBe(`stored a Tailscale auth key (${id})`);

    const del = await call("DELETE", "/api/v1/tailscale/credentials/authkey");
    expect(del.json.authKey).toBeNull();
    const after = await row();
    expect([after.authkey_enc, after.authkey_id]).toEqual([null, null]);
    expect((await lastAudit("tailscale.authkey.clear")).details).toEqual({ keyId: id });
  });

  it("warns about an ephemeral key", async () => {
    const r = await rig({ ts: { state: "NeedsLogin" } });
    await saveOauth(r);
    const key = fakeSecret("auth");
    secrets.push(key);
    r.fake.addKey({ id: parseTsKey(key)!.id, key, capabilities: caps({ ephemeral: true, reusable: false }) });
    const res = await call("PUT", "/api/v1/tailscale/credentials/authkey", { key });
    expect(res.status).toBe(200);
    expect(res.json.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/removed from the tailnet whenever it goes offline/), expect.stringMatching(/one login only/)]));
    expect(res.json.credentials.authKey.warnings).toEqual(res.json.warnings);
  });

  it("refuses a key Tailscale says is revoked", async () => {
    const r = await rig({ ts: { state: "NeedsLogin" } });
    await saveOauth(r);
    const key = fakeSecret("auth");
    secrets.push(key);
    r.fake.addKey({ id: parseTsKey(key)!.id, key, invalid: true, capabilities: caps() });
    const res = await call("PUT", "/api/v1/tailscale/credentials/authkey", { key });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("tailscale_credential");
    expect(res.json.error.message).toMatch(/expired or revoked/);
    expect((await row()).authkey_id).toBeNull();
  });

  it("stores a key the credential cannot see, with the 'could not read' warning", async () => {
    const r = await rig({ ts: { state: "NeedsLogin" } });
    await saveOauth(r);
    const key = fakeSecret("auth");
    secrets.push(key);
    const expiresAt = new Date(r.clock.t + 60 * DAY).toISOString();
    const res = await call("PUT", "/api/v1/tailscale/credentials/authkey", { key, expiresAt });
    expect(res.status).toBe(200);
    expect(res.json.warnings[0]).toMatch(/could not read the key's settings \(the credential cannot see it/);
    expect(res.json.credentials.authKey).toMatchObject({ reusable: null, tags: null, expiresAt });
    expect((await row()).authkey_caps).toBeNull();
  });

  it("without API access stores the key with a warning about its unknown settings", async () => {
    const r = await rig({ ts: { state: "NeedsLogin" } });
    const key = fakeSecret("auth");
    secrets.push(key);
    const expiresAt = new Date(r.clock.t + 5 * DAY).toISOString();
    const res = await call("PUT", "/api/v1/tailscale/credentials/authkey", { key, expiresAt });
    expect(res.status).toBe(200);
    expect(res.json.warnings[0]).toMatch(/no API access/);
    // it expires within 14 days
    expect(res.json.warnings.some((w: string) => /expires in 5 days/.test(w))).toBe(true);
    expect(res.json.credentials.authKey.expiresAt).toBe(expiresAt);
    expect(r.fake.requests).toEqual([]);
  });
});

/* ---------------------------------------------------------------- devices */

describe("tailnet devices", () => {
  it("lists the API's machines with this server's path to them, self, this browser and the phones", async () => {
    const r = await rig({
      ts: {
        ...RUNNING,
        peers: {
          k1: peer("nCAR1CNTRL", "car-headunit", ["100.80.0.2"], { CurAddr: "192.0.2.7:41641", OS: "android", Online: false }),
          k2: peer("nPHONE1CNTRL", "pixel-7", ["100.80.0.3"], { PeerRelay: "192.0.2.8:7000:vni:12" }),
          k3: peer("nNET1CNTRL", "segap-car-wi-fi", ["100.80.0.4"], { Active: true, Relay: "fra" }),
        },
      },
    });
    addSelf(r);
    const future = new Date(r.clock.t + 100 * DAY).toISOString();
    r.fake.addDevice({ nodeId: "nCAR1CNTRL", hostname: "car-headunit", os: "android", addresses: ["100.80.0.2"], connectedToControl: false,
      lastSeen: new Date(r.clock.t - 3 * 3600_000).toISOString() });
    r.fake.addDevice({ nodeId: "nPHONE1CNTRL", hostname: "pixel-7", os: "android", addresses: ["100.80.0.3"] });
    r.fake.addDevice({ nodeId: "nNET1CNTRL", hostname: "segap-car-wi-fi", addresses: ["100.80.0.4"] });
    r.fake.addDevice({ nodeId: "nLAP1CNTRL", hostname: "laptop-new", os: "windows", addresses: ["100.80.0.5"], authorized: false,
      keyExpiryDisabled: true, expires: future });
    const pixel = await addPhone("Pixel 7", { nodeId: "nPHONE1CNTRL" });
    const car = await addPhone("Car head unit", { ip: "100.80.0.2" });
    const net = await addPhone("Field phone", { groups: [CAR_WIFI] });
    const lost = await addPhone("Spare phone");
    await saveOauth(r);
    const res = await call("GET", "/api/v1/tailscale/devices", undefined, "admin", { "x-forwarded-for": "100.80.0.5" });
    expect(res.status).toBe(200);
    const out = res.json as TsDevicesResponse;
    expect(out.source).toBe("api");
    expect(out.apiError).toBeNull();
    expect(out.selfKnown).toBe(true);
    const by = (id: string) => out.devices.find((d) => d.nodeId === id)!;
    expect(by(SELF_ID)).toMatchObject({ isSelf: true, path: null, phone: null });
    expect(by("nCAR1CNTRL")).toMatchObject({
      name: "car-headunit", os: "android", online: false, path: { kind: "direct", via: null },
      phone: { deviceId: car, name: "Car head unit", match: "ip", deleted: false, network: null },
    });
    expect(by("nCAR1CNTRL").lastSeen).not.toBeNull();
    expect(by("nPHONE1CNTRL")).toMatchObject({ path: { kind: "peer-relay", via: "192.0.2.8:7000" }, phone: { deviceId: pixel, match: "node" } });
    expect(by("nNET1CNTRL")).toMatchObject({ path: { kind: "derp", via: "fra" }, phone: { deviceId: net, match: "network", network: "Car Wi-Fi" } });
    expect(by("nLAP1CNTRL")).toMatchObject({
      isYou: true, isSelf: false, authorized: false, keyExpiryDisabled: true, keyExpiry: null, keyExpiryOriginal: future, expired: false, path: null,
    });
    expect(out.devices.filter((d) => d.isYou)).toHaveLength(1);
    expect(out.unmatchedPhones).toEqual([{ deviceId: lost, name: "Spare phone", online: false, tailnetIp: null }]);
  });

  it("caches the API's list for 30 s (refresh=1 skips a list older than 5 s) and falls back to what this server sees", async () => {
    const r = await rig({ ts: { ...RUNNING, peers: { k1: peer("nCAR1CNTRL", "car-headunit", ["100.80.0.2"]) } } });
    addSelf(r);
    r.fake.addDevice({ nodeId: "nCAR1CNTRL", hostname: "car-headunit", addresses: ["100.80.0.2"] });
    await saveOauth(r);
    const lists = () => r.fake.calls("GET /tailnet/-/devices").length;
    const before = lists();
    expect((await call("GET", "/api/v1/tailscale/devices")).json.source).toBe("api");
    expect(lists()).toBe(before + 1);
    r.advance(3_000);
    await call("GET", "/api/v1/tailscale/devices?refresh=1");
    expect(lists()).toBe(before + 1);
    r.advance(10_000);
    await call("GET", "/api/v1/tailscale/devices");
    expect(lists()).toBe(before + 1);
    await call("GET", "/api/v1/tailscale/devices?refresh=1");
    expect(lists()).toBe(before + 2);
    r.advance(31_000);
    r.fake.fail("GET /tailnet/-/devices", 500, { message: "upstream exploded" });
    const res = await call("GET", "/api/v1/tailscale/devices");
    const out = res.json as TsDevicesResponse;
    expect(out.source).toBe("local");
    expect(out.apiError).toEqual({ message: expect.stringMatching(/failed \(HTTP 500\): upstream exploded/), status: 500 });
    expect(out.devices.map((d) => d.nodeId).sort()).toEqual(["nCAR1CNTRL", SELF_ID].sort());
    expect(out.devices.find((d) => d.nodeId === SELF_ID)!.isSelf).toBe(true);
    expect(out.devices.find((d) => d.nodeId === "nCAR1CNTRL")!.authorized).toBe(true);
    expect((await row()).api_last_error).toMatch(/HTTP 500/);
  });

  it("knows this server by an interface address when tailscaled is not answering; a network two phones claim gives candidates", async () => {
    const r = await rig({ ts: RUNNING, ifaces: ["100.101.0.1"] });
    addSelf(r);
    r.fake.addDevice({ nodeId: "nNET1CNTRL", hostname: "segap-car-wi-fi", addresses: ["100.80.0.4"] });
    await saveOauth(r);
    await r.stopHelper();
    r.advance(2 * MIN);
    const a = await addPhone("Phone A", { groups: [CAR_WIFI] });
    const b = await addPhone("Phone B", { groups: [{ ...CAR_WIFI, id: "g9" }] });
    const out = (await call("GET", "/api/v1/tailscale/devices")).json as TsDevicesResponse;
    expect(out.source).toBe("api");
    expect(out.selfKnown).toBe(true);
    expect(out.devices.find((d) => d.nodeId === SELF_ID)!.isSelf).toBe(true);
    const n = out.devices.find((d) => d.nodeId === "nNET1CNTRL")!;
    expect(n.phone).toBeNull();
    expect(n.phoneCandidates.map((c) => c.deviceId).sort()).toEqual([a, b].sort());
    expect(n.phoneCandidates.every((c) => c.network === "Car Wi-Fi")).toBe(true);
  });

  it("without API access shows what this server sees; with neither, nothing", async () => {
    const r = await rig({ ts: { ...RUNNING, peers: { k1: peer("nCAR1CNTRL", "car-headunit", ["100.80.0.2"]) } } });
    const out = (await call("GET", "/api/v1/tailscale/devices")).json as TsDevicesResponse;
    expect(out.source).toBe("local");
    expect(out.devices.map((d) => d.nodeId).sort()).toEqual(["nCAR1CNTRL", SELF_ID].sort());
    expect(out.devices.find((d: TsDevice) => d.nodeId === "nCAR1CNTRL")!.owner).toBe("owner@example.org");
    await r.stopHelper();
    r.advance(20_000);
    const none = (await call("GET", "/api/v1/tailscale/devices")).json as TsDevicesResponse;
    expect(none.source).toBe("none");
    expect(none.devices).toEqual([]);
  });
});

/* ---------------------------------------------------------------- machine actions */

describe("machine actions", () => {
  it("approve, rename, key expiry and remove send the right requests, and are audited", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    await saveOauth(r);
    r.fake.addDevice({ nodeId: "nLAP2CNTRL", hostname: "laptop-new", authorized: false, keyExpiryDisabled: true,
      expires: new Date(r.clock.t + 50 * DAY).toISOString() });
    const phone = await addPhone("Laptop phone", { nodeId: "nLAP2CNTRL" });
    const body = (route: Parameters<FakeTsApi["calls"]>[0]) => r.fake.calls(route).at(-1)!;

    expect((await call("POST", "/api/v1/tailscale/devices/nLAP2CNTRL/approve", {})).json).toEqual({});
    expect(body("POST /device/:id/authorized")).toMatchObject({ id: "nLAP2CNTRL", body: { authorized: true } });
    const ap = await lastAudit("tailscale.device.approve");
    expect(ap).toMatchObject({ summary: "approved laptop-new", target_type: "tailnet_device", target_id: "nLAP2CNTRL" });
    expect(ap.details).toMatchObject({ name: "laptop-new", hostname: "laptop-new", phoneId: phone });

    expect((await call("POST", "/api/v1/tailscale/devices/nLAP2CNTRL/name", { name: "Laptop-Two" })).status).toBe(200);
    expect(body("POST /device/:id/name").body).toEqual({ name: "laptop-two" });
    expect((await lastAudit("tailscale.device.rename")).summary).toBe("renamed laptop-new → laptop-two");

    expect((await call("POST", "/api/v1/tailscale/devices/nLAP2CNTRL/key-expiry", { disabled: false })).status).toBe(400);
    expect((await call("POST", "/api/v1/tailscale/devices/nLAP2CNTRL/key-expiry", { disabled: false, confirm: true })).status).toBe(200);
    expect(body("POST /device/:id/key").body).toEqual({ keyExpiryDisabled: false });
    expect((await call("POST", "/api/v1/tailscale/devices/nLAP2CNTRL/key-expiry", { disabled: true })).status).toBe(200);
    expect(body("POST /device/:id/key").body).toEqual({ keyExpiryDisabled: true });
    expect((await lastAudit("tailscale.device.key_expiry")).summary).toBe("turned key expiry off for laptop-two");

    expect((await call("DELETE", "/api/v1/tailscale/devices/nLAP2CNTRL")).status).toBe(200);
    expect(r.fake.devices.has("nLAP2CNTRL")).toBe(false);
    expect((await lastAudit("tailscale.device.remove")).summary).toBe("removed laptop-two");
    // gone now
    expect((await call("POST", "/api/v1/tailscale/devices/nLAP2CNTRL/approve", {})).status).toBe(404);
  });

  it("never removes this server's machine", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    await saveOauth(r);
    await r.svc.tick();
    const res = await call("DELETE", `/api/v1/tailscale/devices/${SELF_ID}`);
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("tailscale_self");
    expect(r.fake.calls("DELETE /device/:id")).toEqual([]);
    expect(r.fake.devices.has(SELF_ID)).toBe(true);
  });

  it("this server's machine is approved under This server, not as a tailnet device", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r, { nodeId: SELF_ID, authorized: false });
    await saveOauth(r);
    await r.svc.tick();
    const res = await call("POST", `/api/v1/tailscale/devices/${SELF_ID}/approve`, {});
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("tailscale_self");
    expect(r.fake.calls("POST /device/:id/authorized")).toEqual([]);
  });

  it("a stored credential that cannot be decrypted can do nothing, and says why", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    r.fake.addDevice({ nodeId: "nOTHER1CNTRL", authorized: false, hostname: "other", addresses: ["100.70.0.2"] });
    await saveOauth(r);
    // encrypted with a key the server no longer has (MGMT_SECRET_KEY changed)
    await setRow({ api_secret_enc: "v1:gonekey:AAAAAAAAAAAAAAAAAAAAAAAA" });
    const cr = await call("GET", "/api/v1/tailscale/credentials");
    expect(cr.json.api).toMatchObject({ canRead: false, canAct: false, canMint: false });
    expect(cr.json.api.lastError).toMatch(/cannot be decrypted/);
    const st = await status(r);
    expect(st.api).toMatchObject({ configured: true, canRead: false, canAct: false, canMint: false });
    const res = await call("POST", "/api/v1/tailscale/devices/nOTHER1CNTRL/approve", {});
    expect(res.status).toBe(409);
    expect(res.json.error).toMatchObject({ code: "tailscale_no_credentials" });
    expect(res.json.error.message).toMatch(/cannot be decrypted/);
    expect(r.fake.calls("POST /device/:id/authorized")).toEqual([]);
  });

  it("while tailscaled is not answering: removing the stored machine is refused, others are allowed", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    r.fake.addDevice({ nodeId: "nOTHER1CNTRL", hostname: "other" });
    await saveOauth(r);
    await r.svc.tick();
    expect((await row()).own_node_id).toBe(SELF_ID);
    await r.stopHelper();
    r.advance(2 * MIN);
    const self = await call("DELETE", `/api/v1/tailscale/devices/${SELF_ID}`);
    expect(self.status).toBe(409);
    expect(self.json.error.code).toBe("tailscale_self");
    expect((await call("DELETE", "/api/v1/tailscale/devices/nOTHER1CNTRL")).status).toBe(200);
  });

  it("when nothing tells which machine is this server, every removal is refused and selfKnown is false", async () => {
    const r = await rig({ ts: RUNNING });
    await r.stopHelper();
    addSelf(r);
    r.fake.addDevice({ nodeId: "nOTHER1CNTRL", hostname: "other" });
    await saveOauth(r);
    const out = (await call("GET", "/api/v1/tailscale/devices")).json as TsDevicesResponse;
    expect(out.selfKnown).toBe(false);
    expect(out.devices.some((d) => d.isSelf)).toBe(false);
    for (const id of [SELF_ID, "nOTHER1CNTRL"]) {
      const res = await call("DELETE", `/api/v1/tailscale/devices/${id}`);
      expect(res.status).toBe(409);
      expect(res.json.error.code).toBe("tailscale_self");
    }
    // renaming needs the self confirmation then
    expect((await call("POST", "/api/v1/tailscale/devices/nOTHER1CNTRL/name", { name: "other-two" })).json.error.code).toBe("tailscale_self");
    expect(r.fake.calls("DELETE /device/:id")).toEqual([]);
  });

  it("renaming this server needs confirmSelf, then keeps the new name", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    await saveOauth(r);
    await r.svc.tick();
    const refused = await call("POST", `/api/v1/tailscale/devices/${SELF_ID}/name`, { name: "segap-new" });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe("tailscale_self");
    expect(refused.json.error.message).toMatch(/HTTPS address/);
    expect(r.fake.calls("POST /device/:id/name")).toEqual([]);
    expect((await call("POST", `/api/v1/tailscale/devices/${SELF_ID}/name`, { name: "segap-new", confirmSelf: true })).status).toBe(200);
    expect((await row()).own_name).toBe("segap-new");
    // tailscaled reports the new name a little later: the monitor keeps the stored one meanwhile
    r.advance(10_000);
    await r.svc.tick();
    expect((await row()).own_name).toBe("segap-new");
    expect((await status(r)).self?.machineName).toBe("segap-new");
    r.ts.self.DNSName = "segap-new.tail0000.ts.net.";
    r.advance(10_000);
    await r.svc.tick();
    expect((await row()).own_name).toBe("segap-new");
  });

  it("refuses turning key expiry back on when the original expiry has passed, or is unknown on this server", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r, { nodeId: SELF_ID, keyExpiryDisabled: true, expires: "0001-01-01T00:00:00Z" });
    r.fake.addDevice({ nodeId: "nOLDKEY1CNTRL", hostname: "old-key", keyExpiryDisabled: true, expires: new Date(r.clock.t - DAY).toISOString() });
    await saveOauth(r);
    await r.svc.tick();
    const past = await call("POST", "/api/v1/tailscale/devices/nOLDKEY1CNTRL/key-expiry", { disabled: false, confirm: true });
    expect(past.status).toBe(409);
    expect(past.json.error.code).toBe("tailscale_state");
    const self = await call("POST", `/api/v1/tailscale/devices/${SELF_ID}/key-expiry`, { disabled: false, confirm: true });
    expect(self.status).toBe(409);
    expect(self.json.error.code).toBe("tailscale_state");
    expect(r.fake.calls("POST /device/:id/key")).toEqual([]);
  });

  it("without API access every action is 409 tailscale_no_credentials", async () => {
    await rig({ ts: RUNNING });
    for (const [m, p, b] of [
      ["POST", "/api/v1/tailscale/devices/nOTHER1CNTRL/approve", {}],
      ["POST", "/api/v1/tailscale/devices/nOTHER1CNTRL/name", { name: "x1" }],
      ["POST", "/api/v1/tailscale/devices/nOTHER1CNTRL/key-expiry", { disabled: true }],
      ["DELETE", "/api/v1/tailscale/devices/nOTHER1CNTRL", undefined],
      ["POST", "/api/v1/tailscale/self/tags", { confirm: true }],
    ] as const) {
      const res = await call(m, p, b);
      expect(res.status, p).toBe(409);
      expect(res.json.error.code).toBe("tailscale_no_credentials");
    }
  });

  it("a Tailscale API refusal is 502 tailscale_api with the request ID, never 401 or 403", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    r.fake.addDevice({ nodeId: "nOTHER1CNTRL", hostname: "other" });
    await saveOauth(r);
    r.fake.fail("POST /device/:id/authorized", 403, { message: "calling actor does not have enough permissions" });
    const res = await call("POST", "/api/v1/tailscale/devices/nOTHER1CNTRL/approve", {});
    expect(res.status).toBe(502);
    expect(res.json.error.code).toBe("tailscale_api");
    expect(res.json.error.details).toEqual({ status: 403, requestId: expect.stringMatching(/^REQ-\d+$/) });
    expect(res.json.error.message).toMatch(/lacks the permission/);
    // a 401 even after a fresh token exchange
    r.fake.fail("POST /device/:id/name", 401, { times: 2 });
    const unauth = await call("POST", "/api/v1/tailscale/devices/nOTHER1CNTRL/name", { name: "other-two" });
    expect(unauth.status).toBe(502);
    expect(unauth.json.error.details.status).toBe(401);
    expect((await row()).api_last_error).toMatch(/refused the credential/);
    expect(await auditCount("tailscale.device.approve")).toBeGreaterThanOrEqual(0);
  });

  it("tags this server and turns its key expiry off", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    await saveOauth(r);
    await r.svc.tick();
    const res = await call("POST", "/api/v1/tailscale/self/tags", { confirm: true });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const s = res.json as TsStatus;
    expect(s.selfTagged).toBe(true);
    expect(s.self).toMatchObject({ tags: [TAG], keyExpiryDisabled: true });
    expect(r.fake.calls("POST /device/:id/tags").at(-1)).toMatchObject({ id: SELF_ID, body: { tags: [TAG] } });
    expect(r.fake.calls("POST /device/:id/key").at(-1)).toMatchObject({ id: SELF_ID, body: { keyExpiryDisabled: true } });
    const stored = await row();
    expect(stored.own_tags).toEqual([TAG]);
    expect(stored.own_key_expiry_disabled).toBe(true);
    expect((await lastAudit("tailscale.self.tag")).details).toEqual({ nodeId: SELF_ID, tags: [TAG] });
    // the API's record read before (key expiry on) does not bring the old setting back
    r.advance(10_000);
    await r.svc.tick();
    expect((await status(r)).self?.keyExpiryDisabled).toBe(true);
    // it carries them now
    const again = await call("POST", "/api/v1/tailscale/self/tags", { confirm: true });
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe("tailscale_state");
    // confirm must be true
    expect((await call("POST", "/api/v1/tailscale/self/tags", {})).status).toBe(400);
  });
});

/* ---------------------------------------------------------------- logging in and out */

describe("logging in, out and back on", () => {
  it("link returns the pending login link; fresh asks Tailscale for a new one", async () => {
    const r = await rig({ ts: { state: "NeedsLogin", authUrl: LINK } });
    const a = await call("POST", "/api/v1/tailscale/login", { method: "link" });
    expect(a.status).toBe(200);
    expect(a.json.loginUrl).toBe(LINK);
    expect(a.json.status.state).toBe("NeedsLogin");
    expect(r.ts.writes()).toEqual([]);
    const b = await call("POST", "/api/v1/tailscale/login", { method: "link", fresh: true });
    expect(b.status).toBe(200);
    expect(b.json.loginUrl).toMatch(/^https:\/\/login\.tailscale\.com\/a\//);
    expect(b.json.loginUrl).not.toBe(LINK);
    expect(r.ts.writes()).toEqual(["start", "login-interactive"]);
    expect(b.json.status.relogin.holdUntil).not.toBeNull();
    const audit = await lastAudit("tailscale.login");
    expect(audit.details).toEqual({ method: "link", result: "new login link" });
    expect(JSON.stringify(audit)).not.toContain(b.json.loginUrl);
  });

  it("a one-off key logs in (and is not stored); logging in again while Running is 409", async () => {
    const r = await rig({ ts: { state: "NeedsLogin", authUrl: LINK } });
    const key = fakeSecret("auth");
    secrets.push(key);
    const res = await call("POST", "/api/v1/tailscale/login", { method: "key", key });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.status.state).toBe("Running");
    expect(res.json.message).toBe("logged in");
    expect(keyStarts(r).map((b) => b["AuthKey"])).toEqual([key]);
    expect(JSON.stringify(res.json)).not.toContain(key);
    const stored = await row();
    expect(stored.login_started_method).toBe("key");
    expect(stored.authkey_id).toBeNull();
    expect((await lastAudit("tailscale.login")).details).toEqual({ method: "key", result: "logged in" });
    const again = await call("POST", "/api/v1/tailscale/login", { method: "link" });
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe("tailscale_state");
  });

  it("a key login waits until Tailscale's own login is waiting; OAuth needs a client that can mint", async () => {
    const r = await rig({ ts: { state: "NeedsLogin" } });
    const key = fakeSecret("auth");
    secrets.push(key);
    const early = await call("POST", "/api/v1/tailscale/login", { method: "key", key });
    expect(early.status).toBe(409);
    expect(early.json.error.message).toMatch(/still starting/);
    const oauth = await call("POST", "/api/v1/tailscale/login", { method: "oauth" });
    expect([oauth.status, oauth.json.error.code]).toEqual([409, "tailscale_state"]);
    r.advance(16_000);
    const noClient = await call("POST", "/api/v1/tailscale/login", { method: "oauth" });
    expect([noClient.status, noClient.json.error.code]).toEqual([409, "tailscale_no_credentials"]);
    const noKey = await call("POST", "/api/v1/tailscale/login", { method: "stored-key" });
    expect([noKey.status, noKey.json.error.code]).toEqual([409, "tailscale_no_credentials"]);
    expect(keyStarts(r)).toEqual([]);
  });

  it("logout needs the exact machine name, and pauses automatic re-login", async () => {
    const r = await rig({ ts: RUNNING });
    const wrong = await call("POST", "/api/v1/tailscale/logout", { confirm: "segap" });
    expect(wrong.status).toBe(400);
    expect(r.ts.writes()).toEqual([]);
    const res = await call("POST", "/api/v1/tailscale/logout", { confirm: "segap-mgmt" });
    expect(res.status).toBe(200);
    expect(r.ts.writes()).toEqual(["logout"]);
    expect(res.json.state).toBe("NeedsLogin");
    const stored = await row();
    expect(stored.relogin_paused).toBe(true);
    expect(stored.relogin_paused_reason).toBe("logged out by root");
    expect((await lastAudit("tailscale.logout")).details).toEqual({ autoRelogin: false });
    expect(res.json.relogin.paused.reason).toBe("logged out by root");
    // not Running any more
    expect((await call("POST", "/api/v1/tailscale/logout", { confirm: "segap-mgmt" })).status).toBe(409);
  });

  it("logout with the box ticked does not pause", async () => {
    await rig({ ts: RUNNING });
    await setRow({ relogin_paused: true, relogin_paused_reason: "old", relogin_paused_at: new Date() });
    expect((await call("POST", "/api/v1/tailscale/logout", { confirm: "segap-mgmt", autoRelogin: true })).status).toBe(200);
    expect((await row()).relogin_paused).toBe(false);
  });

  it("resume turns a stopped Tailscale back on", async () => {
    const r = await rig({ ts: { state: "Stopped", haveNodeKey: true } });
    const res = await call("POST", "/api/v1/tailscale/resume", {});
    expect(res.status).toBe(200);
    expect(r.ts.starts().at(-1)!["UpdatePrefs"]).toMatchObject({ WantRunning: true, LoggedOut: false });
    expect(res.json.state).toBe("Running");
    expect(await lastAudit("tailscale.resume")).toMatchObject({ summary: "turned Tailscale back on" });
    expect((await call("POST", "/api/v1/tailscale/resume", {})).status).toBe(409);
  });

  it("approving this server by hand needs NeedsMachineAuth and API access", async () => {
    const r = await rig({ ts: { state: "NeedsMachineAuth", haveNodeKey: true } });
    expect((await call("POST", "/api/v1/tailscale/self/approve", {})).json.error.code).toBe("tailscale_no_credentials");
    addSelf(r, { nodeId: SELF_ID, authorized: false });
    await saveOauth(r);
    const res = await call("POST", "/api/v1/tailscale/self/approve", {});
    expect(res.status).toBe(200);
    expect(r.fake.devices.get(SELF_ID)!.authorized).toBe(true);
    expect((await lastAudit("tailscale.self.approve")).details).toEqual({ nodeId: SELF_ID, automatic: false, requestId: null });
    r.ts.state = "Running";
    r.advance(5_000);
    expect((await call("POST", "/api/v1/tailscale/self/approve", {})).status).toBe(409);
  });

  it("a manual change while a monitor round holds the lock answers 409 busy", async () => {
    const r = await rig({ ts: { state: "NeedsLogin", authUrl: LINK } });
    await saveOauth(r);
    await r.svc.tick();
    r.advance(16_000);
    const hold = r.fake.hold("POST /tailnet/-/keys");
    const round = r.svc.tick();
    await hold.reached;
    const res = await call("POST", "/api/v1/tailscale/login", { method: "link" });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("tailscale_state");
    expect(res.json.error.message).toMatch(/busy/);
    hold.release();
    await round;
    expect(r.ts.state).toBe("Running");
  });
});

/* ---------------------------------------------------------------- the monitor */

describe("monitor", () => {
  /** NeedsLogin with a node key whose key expired (in the API too), and an OAuth client. */
  async function expiredKey(o: { tagged: boolean; plainTailscaled?: boolean }) {
    const r = await rig({ ts: { state: "NeedsLogin", haveNodeKey: true, authUrl: o.plainTailscaled ? "" : LINK }, plainTailscaled: o.plainTailscaled });
    await saveOauth(r);
    await setRow({
      own_node_id: SELF_ID, own_name: "segap-mgmt", own_tags: o.tagged ? [TAG] : [], own_key_expiry: new Date(r.clock.t - DAY),
      own_key_expiry_disabled: false,
    });
    addSelf(r, { nodeId: SELF_ID, expires: new Date(r.clock.t - 1000).toISOString(), keyExpiryDisabled: false, tags: o.tagged ? [TAG] : [] });
    return r;
  }

  it("key expiry, server tagged: mints a key, logs in with it, deletes it, audits", async () => {
    const r = await expiredKey({ tagged: true });
    await r.svc.tick();
    // containerboot's own login must be waiting 15 s first
    expect(r.fake.calls("POST /tailnet/-/keys")).toEqual([]);
    expect((await status(r)).relogin).toMatchObject({ cause: "key-expired", method: "oauth" });
    r.advance(16_000);
    await r.svc.tick();
    const mint = r.fake.calls("POST /tailnet/-/keys");
    expect(mint).toHaveLength(1);
    expect(mint[0]!.body).toMatchObject({ capabilities: { devices: { create: { preauthorized: true, reusable: false, ephemeral: false, tags: [TAG] } } } });
    const sent = keyStarts(r);
    expect(sent).toHaveLength(1);
    secrets.push(sent[0]!["AuthKey"] as string);
    const keyId = parseTsKey(sent[0]!["AuthKey"] as string)!.id;
    expect(r.fake.calls("DELETE /tailnet/-/keys/:id").map((c) => c.id)).toEqual([keyId]);
    expect(r.fake.keys.has(keyId)).toBe(false);
    expect(r.ts.state).toBe("Running");
    const audit = await lastAudit("tailscale.relogin.auto");
    expect(audit.user_id).toBeNull();
    expect(audit.details).toMatchObject({ method: "oauth", cause: "key-expired", result: "logged in", failures: 0 });
    expect((await row()).relogin_last_result).toBe("logged in");
  });

  it("key expiry with a plain tailscaled (the package): no login link ever waits, and it logs in all the same", async () => {
    const r = await expiredKey({ tagged: true, plainTailscaled: true });
    await r.svc.tick();
    expect(keyStarts(r)).toEqual([]);
    expect((await status(r)).relogin).toMatchObject({ cause: "key-expired", method: "oauth", nextAttemptAt: expect.any(String) });
    r.advance(16_000);
    await r.svc.tick();
    expect(keyStarts(r)).toHaveLength(1);
    secrets.push(keyStarts(r)[0]!["AuthKey"] as string);
    expect(r.ts.state).toBe("Running");
  });

  it("key expiry, server untagged: no OAuth login (the tag rule), but a stored untagged key is used", async () => {
    const r = await expiredKey({ tagged: false });
    await r.svc.tick();
    r.advance(16_000);
    await r.svc.tick();
    expect(r.fake.calls("POST /tailnet/-/keys")).toEqual([]);
    expect(keyStarts(r)).toEqual([]);
    expect((await status(r)).relogin.blocked).toMatch(/not tagged tag:segap-mgmt/);
    const key = fakeSecret("auth");
    secrets.push(key);
    r.fake.addKey({ id: parseTsKey(key)!.id, key, capabilities: { devices: { create: { reusable: true, ephemeral: false, preauthorized: true, tags: [] } } } });
    expect((await call("PUT", "/api/v1/tailscale/credentials/authkey", { key })).status).toBe(200);
    r.advance(10_000);
    await r.svc.tick();
    expect(keyStarts(r).map((b) => b["AuthKey"])).toEqual([key]);
    expect(r.fake.calls("POST /tailnet/-/keys")).toEqual([]);
    expect(r.ts.state).toBe("Running");
    const stored = await row();
    expect([stored.authkey_failed, stored.authkey_result]).toEqual([false, "ok"]);
    expect((await lastAudit("tailscale.relogin.auto")).details).toMatchObject({ method: "authkey", cause: "key-expired" });
  });

  it("a machine removed in the admin console pauses re-login, and nothing is minted", async () => {
    const r = await rig({ ts: { state: "NeedsLogin", haveNodeKey: true, authUrl: LINK } });
    await saveOauth(r);
    await setRow({ own_node_id: SELF_ID, own_name: "segap-mgmt", own_tags: [TAG], own_key_expiry: new Date(r.clock.t - DAY) });
    await r.svc.tick();
    r.advance(16_000);
    await r.svc.tick();
    const stored = await row();
    expect([stored.relogin_paused, stored.relogin_paused_reason]).toEqual([true, PAUSE_REMOVED]);
    expect(r.fake.calls("POST /tailnet/-/keys")).toEqual([]);
    expect((await lastAudit("tailscale.relogin.paused")).details).toEqual({ reason: PAUSE_REMOVED });
    const s = await status(r);
    expect(s.relogin.cause).toBe("removed");
    expect(s.relogin.paused?.reason).toBe(PAUSE_REMOVED);
    // an admin resumes it: the same cause does not pause it again, and still does not log back in
    const before = await auditCount("tailscale.relogin.paused");
    expect((await call("PATCH", "/api/v1/tailscale/settings", { unpause: true })).status).toBe(200);
    r.advance(10_000);
    await r.svc.tick();
    expect((await row()).relogin_paused).toBe(false);
    expect(await auditCount("tailscale.relogin.paused")).toBe(before);
    expect(r.fake.calls("POST /tailnet/-/keys")).toEqual([]);
    expect((await lastAudit("tailscale.settings.update")).details).toEqual({ unpause: true });
  });

  it("a key expired early in the admin console pauses re-login", async () => {
    const r = await rig({ ts: { state: "NeedsLogin", haveNodeKey: true, authUrl: LINK } });
    await saveOauth(r);
    await setRow({ own_node_id: SELF_ID, own_name: "segap-mgmt", own_tags: [TAG], own_key_expiry: new Date(r.clock.t + 3600_000), own_key_expiry_disabled: false });
    addSelf(r, { nodeId: SELF_ID, expires: new Date(r.clock.t - 23 * 3600_000).toISOString(), keyExpiryDisabled: false });
    await r.svc.tick();
    const stored = await row();
    expect([stored.relogin_paused, stored.relogin_paused_reason]).toEqual([true, PAUSE_EXPIRED_EARLY]);
    r.advance(16_000);
    await r.svc.tick();
    expect(r.fake.calls("POST /tailnet/-/keys")).toEqual([]);
  });

  it("a new state volume logs back in", async () => {
    const r = await rig({ ts: { state: "NeedsLogin", haveNodeKey: false, authUrl: LINK } });
    await saveOauth(r);
    await setRow({ own_node_id: SELF_ID, own_name: "segap-mgmt", own_tags: [TAG] });
    await r.svc.tick();
    expect((await status(r)).relogin.cause).toBe("new-volume");
    r.advance(16_000);
    await r.svc.tick();
    expect(r.fake.calls("POST /tailnet/-/keys")).toHaveLength(1);
    secrets.push(...keyStarts(r).map((b) => b["AuthKey"] as string));
    expect(r.ts.state).toBe("Running");
    expect((await lastAudit("tailscale.relogin.auto")).details).toMatchObject({ cause: "new-volume", method: "oauth" });
    // the device lookup is not needed without a node key
    expect(r.fake.calls("GET /device/:id")).toEqual([]);
  });

  it("waits while the page shows the login link, for 15 min", async () => {
    const r = await expiredKey({ tagged: true });
    await r.svc.tick();
    const s = await status(r, "?page=1");
    expect(s.relogin.holdUntil).not.toBeNull();
    for (let i = 0; i < 5; i++) {
      r.advance(60_000);
      await r.svc.tick();
    }
    expect(r.fake.calls("POST /tailnet/-/keys")).toEqual([]);
    expect((await r.svc.status()).relogin.blocked).toMatch(/login link open/);
    r.advance(15 * MIN);
    await r.svc.tick();
    expect(r.fake.calls("POST /tailnet/-/keys")).toHaveLength(1);
    secrets.push(...keyStarts(r).map((b) => b["AuthKey"] as string));
  });

  it("a monitor round that read Running before a logout does not resume it; Running after a non-Running round does", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    await saveOauth(r);
    // the round reads Running, then waits for the API's record of this server (before taking the lock)
    const hold = r.fake.hold("GET /device/:id");
    const round = r.svc.tick();
    await hold.reached;
    r.advance(1_000);
    expect((await call("POST", "/api/v1/tailscale/logout", { confirm: "segap-mgmt" })).status).toBe(200);
    hold.release();
    await round;
    expect((await row()).relogin_paused).toBe(true);
    r.advance(10_000);
    await r.svc.tick();
    expect((await row()).relogin_paused).toBe(true);
    expect(keyStarts(r)).toEqual([]);
    // logged in by hand: Running again
    r.ts.state = "Running";
    r.ts.haveNodeKey = true;
    r.advance(10_000);
    await r.svc.tick();
    const stored = await row();
    expect([stored.relogin_paused, stored.relogin_paused_reason]).toEqual([false, null]);
    expect((await lastAudit("tailscale.relogin.resumed")).details).toEqual({ reason: "logged out by root" });
  });

  it("a pause is not cleared by Running rounds alone: only by Running after a non-Running round later than the pause", async () => {
    const r = await rig({ ts: RUNNING });
    await r.svc.tick();
    await setRow({ relogin_paused: true, relogin_paused_at: new Date(r.clock.t), relogin_paused_reason: "logged out by root" });
    for (let i = 0; i < 3; i++) {
      r.advance(10_000);
      await r.svc.tick();
    }
    expect((await row()).relogin_paused).toBe(true);
    r.ts.state = "NeedsLogin";
    r.advance(10_000);
    await r.svc.tick();
    expect((await row()).relogin_paused).toBe(true);
    r.ts.state = "Running";
    r.advance(10_000);
    await r.svc.tick();
    expect((await row()).relogin_paused).toBe(false);
  });

  it("de-authorized in the admin console: pauses, and does not approve itself", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    await saveOauth(r);
    await r.svc.tick();
    r.ts.state = "NeedsMachineAuth";
    r.advance(10_000);
    await r.svc.tick();
    const stored = await row();
    expect([stored.relogin_paused, stored.relogin_paused_reason]).toEqual([true, PAUSE_DEAUTHORIZED]);
    r.advance(10 * MIN);
    await r.svc.tick();
    expect(r.fake.calls("POST /device/:id/authorized")).toEqual([]);
    expect((await r.svc.status(true)).deauthorized).toBe(true);
  });

  it("a round that waited for the lock while an admin approved this server by hand does not pause it", async () => {
    const r = await rig({ ts: RUNNING });
    addSelf(r);
    await saveOauth(r);
    await r.svc.tick();
    r.ts.state = "NeedsMachineAuth";
    // the admin's approval holds the lock while it waits for the API
    const hold = r.fake.hold("POST /device/:id/authorized");
    const manual = call("POST", "/api/v1/tailscale/self/approve", {});
    await hold.reached;
    r.advance(10_000);
    const round = r.svc.tick();
    await sleep(100);
    r.ts.state = "Running";
    hold.release();
    expect((await manual).status).toBe(200);
    await round;
    expect((await row()).relogin_paused).toBe(false);
    r.advance(10_000);
    await r.svc.tick();
    expect((await row()).relogin_paused).toBe(false);
  });

  it("approves itself right after a key login it started, once: a later NeedsMachineAuth is an admin's de-authorization", async () => {
    const r = await rig({ ts: { state: "NeedsLogin", authUrl: LINK, onStart: () => "machineauth" } });
    addSelf(r, { nodeId: SELF_ID, authorized: false });
    await saveOauth(r);
    await r.svc.tick();
    r.advance(16_000);
    await r.svc.tick();
    secrets.push(...keyStarts(r).map((b) => b["AuthKey"] as string));
    expect(r.ts.state).toBe("NeedsMachineAuth");
    const approvals = () => r.fake.calls("POST /device/:id/authorized").filter((c) => c.id === SELF_ID).length;
    expect(approvals()).toBe(1);
    expect((await lastAudit("tailscale.relogin.auto")).details).toMatchObject({ result: "logged in and approved" });
    expect((await lastAudit("tailscale.self.approve")).details).toEqual({ nodeId: SELF_ID, automatic: true, requestId: null });
    // the approval ends the key login's window at once
    expect((await row()).login_started_at).toBeNull();
    // an admin de-authorizes it before any round saw Running: it is never approved again
    r.fake.devices.get(SELF_ID)!.authorized = false;
    for (let i = 0; i < 4; i++) {
      r.advance(5 * MIN + 1000);
      await r.svc.tick();
    }
    expect(approvals()).toBe(1);
    expect(r.fake.devices.get(SELF_ID)!.authorized).toBe(false);
  });

  it("a self-approval the API refuses is tried again 5 min apart, at most 3 times", async () => {
    const r = await rig({ ts: { state: "NeedsLogin", authUrl: LINK, onStart: () => "machineauth" } });
    addSelf(r, { nodeId: SELF_ID, authorized: false });
    await saveOauth(r);
    r.fake.fail("POST /device/:id/authorized", 500, { times: 10 });
    await r.svc.tick();
    r.advance(16_000);
    await r.svc.tick();
    secrets.push(...keyStarts(r).map((b) => b["AuthKey"] as string));
    expect(r.ts.state).toBe("NeedsMachineAuth");
    const approvals = () => r.fake.calls("POST /device/:id/authorized").filter((c) => c.id === SELF_ID).length;
    expect(approvals()).toBe(1);
    r.advance(MIN);
    await r.svc.tick();
    expect(approvals()).toBe(1);
    for (const n of [2, 3, 3]) {
      r.advance(5 * MIN + 1000);
      await r.svc.tick();
      expect(approvals()).toBe(n);
    }
    expect((await row()).approve_attempts).toBe(3);
    expect(r.fake.devices.get(SELF_ID)!.authorized).toBe(false);
  });

  it("finding its machine by node key, it approves only the machine with that key (even if the API ignored the filter)", async () => {
    // an API that ignores ?nodeKey=
    const fetchImpl: typeof fetch = (input, init) => {
      const u = new URL(String(input));
      u.searchParams.delete("nodeKey");
      return fetch(u, init);
    };
    const r = await rig({ ts: { state: "NeedsMachineAuth", haveNodeKey: false }, fetchImpl });
    r.fake.addDevice({ nodeId: "nOTHERWAIT1CNTRL", authorized: false, hostname: "stranger", name: "stranger.tail0000.ts.net",
      addresses: ["100.70.0.9"], nodeKey: "nodekey:aaaa" });
    r.fake.addDevice({ nodeId: SELF_ID, authorized: false, hostname: "segap-mgmt", name: "segap-mgmt.tail0000.ts.net", addresses: [],
      nodeKey: FAKE_SELF.PublicKey });
    await saveOauth(r);
    const res = await call("POST", "/api/v1/tailscale/self/approve", {});
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(r.fake.calls("POST /device/:id/authorized").map((c) => c.id)).toEqual([SELF_ID]);
    expect(r.fake.devices.get("nOTHERWAIT1CNTRL")!.authorized).toBe(false);
  });


  it("NeedsMachineAuth without a login the server started: no approval, no pause", async () => {
    const r = await rig({ ts: { state: "NeedsMachineAuth", haveNodeKey: true } });
    addSelf(r, { nodeId: SELF_ID, authorized: false });
    await saveOauth(r);
    for (let i = 0; i < 3; i++) {
      await r.svc.tick();
      r.advance(6 * MIN);
    }
    expect(r.fake.calls("POST /device/:id/authorized")).toEqual([]);
    expect((await row()).relogin_paused).toBe(false);
    expect((await r.svc.status(true)).deauthorized).toBe(false);
  });

  describe("self-approval ends with its key login", () => {
    /** NeedsLogin with a login link; a key login leads to NeedsMachineAuth. */
    const waiting = () => rig({ ts: { state: "NeedsLogin", authUrl: LINK, onStart: () => "machineauth" } });
    /** A one-off key login that waits for approval, with no API access yet: nothing approves it. */
    async function keyLoginWaiting() {
      const key = fakeSecret("auth");
      secrets.push(key);
      const res = await call("POST", "/api/v1/tailscale/login", { method: "key", key });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.status.state).toBe("NeedsMachineAuth");
      expect((await row()).login_started_method).toBe("key");
    }
    /** The waiting machine is removed in the admin console: logged out again, its node key kept (cause unknown). */
    function loggedOutAgain(r: Rig) {
      r.advance(2 * MIN);
      r.ts.state = "NeedsLogin";
      r.ts.authUrl = LINK;
    }
    /** Someone logs in with the login link: waiting for approval again, well within 60 min of the key login. */
    function linkLoginDone(r: Rig) {
      r.advance(MIN);
      r.ts.authUrl = "";
      r.ts.state = "NeedsMachineAuth";
    }
    const approvals = (r: Rig) => r.fake.calls("POST /device/:id/authorized").length;

    it("a link login after a key login is not approved by the server: a round saw NeedsLogin in between", async () => {
      const r = await waiting();
      addSelf(r, { nodeId: SELF_ID, authorized: false });
      await keyLoginWaiting();
      await r.svc.tick();
      loggedOutAgain(r);
      await r.svc.tick();
      expect((await row()).login_started_at).toBeNull();
      // API access that can approve machines is added afterwards; the cause is unknown, so no re-login either
      await saveOauth(r);
      for (let i = 0; i < 3; i++) {
        r.advance(20_000);
        await r.svc.tick();
      }
      expect(r.fake.calls("POST /tailnet/-/keys")).toEqual([]);
      linkLoginDone(r);
      for (let i = 0; i < 3; i++) {
        await r.svc.tick();
        r.advance(6 * MIN);
      }
      expect(approvals(r)).toBe(0);
      expect(r.fake.devices.get(SELF_ID)!.authorized).toBe(false);
      const stored = await row();
      expect([stored.login_started_at, stored.relogin_paused]).toEqual([null, false]);
    });

    it("the same when only the page's status read saw NeedsLogin, between two rounds", async () => {
      const r = await waiting();
      addSelf(r, { nodeId: SELF_ID, authorized: false });
      await keyLoginWaiting();
      await r.svc.tick();
      loggedOutAgain(r);
      expect((await status(r)).state).toBe("NeedsLogin");
      linkLoginDone(r);
      await saveOauth(r);
      await r.svc.tick();
      r.advance(6 * MIN);
      await r.svc.tick();
      expect(approvals(r)).toBe(0);
      expect((await row()).login_started_at).toBeNull();
    });

    it("asking for a login link ends it at once, so it holds across a restart before the next round", async () => {
      const r = await waiting();
      addSelf(r, { nodeId: SELF_ID, authorized: false });
      await keyLoginWaiting();
      loggedOutAgain(r);
      const res = await call("POST", "/api/v1/tailscale/login", { method: "link" });
      expect(res.status).toBe(200);
      expect(res.json.loginUrl).toBe(LINK);
      const stored = await row();
      expect([stored.login_started_at, stored.login_started_method]).toEqual([null, null]);
      linkLoginDone(r);
      await saveOauth(r);
      // the server restarts: its first round has no memory of the NeedsLogin it saw
      const after = r.newService();
      await after.tick();
      r.advance(6 * MIN);
      await after.tick();
      expect(approvals(r)).toBe(0);
    });

    it("status reads that overlap a key login do not end it: the server still approves itself", async () => {
      const r = await waiting();
      addSelf(r, { nodeId: SELF_ID, authorized: false });
      await saveOauth(r);
      // the approval right after the login fails once: the monitor tries again 5 min later
      r.fake.fail("POST /device/:id/authorized", 500, { times: 1 });
      const late: Promise<TsStatus>[] = [];
      // a read that begins before the key login and is answered after it, with the NeedsLogin from before
      r.ts.delayNext.set("status", 1500);
      late.push(r.svc.status(true));
      await waitFor(() => r.ts.requests.some((q) => q.path.startsWith("status")), "the first status read");
      // the key goes out once the helper's bus watch starts; a read that begins then is answered after the login
      r.ts.watchDelayMs = 500;
      r.ts.onRequest = (name) => {
        if (name !== "watch-ipn-bus" || late.length > 1) return;
        r.ts.delayNext.set("status", 1500);
        late.push(r.svc.status(true));
      };
      const key = fakeSecret("auth");
      secrets.push(key);
      const res = await call("POST", "/api/v1/tailscale/login", { method: "key", key });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.message).toBe("logged in; waiting for approval");
      expect(late).toHaveLength(2);
      for (const s of await Promise.all(late)) expect(s.state).toBe("NeedsLogin");
      expect(r.ts.state).toBe("NeedsMachineAuth");
      expect(approvals(r)).toBe(1);
      expect(r.fake.devices.get(SELF_ID)!.authorized).toBe(false);
      r.advance(5 * MIN + 1000);
      await r.svc.tick();
      expect(approvals(r)).toBe(2);
      expect(r.fake.devices.get(SELF_ID)!.authorized).toBe(true);
      expect((await lastAudit("tailscale.self.approve")).details).toEqual({ nodeId: SELF_ID, automatic: true, requestId: null });
    });
  });

  it("a stored key that is refused is marked failed and not tried again", async () => {
    const r = await rig({ ts: { state: "NeedsLogin", authUrl: LINK, onStart: () => "error:invalid key: API key does not exist" } });
    const key = fakeSecret("auth");
    secrets.push(key);
    expect((await call("PUT", "/api/v1/tailscale/credentials/authkey", { key })).status).toBe(200);
    await r.svc.tick();
    r.advance(16_000);
    await r.svc.tick();
    expect(keyStarts(r).map((b) => b["AuthKey"])).toEqual([key]);
    const stored = await row();
    expect(stored.authkey_failed).toBe(true);
    expect(stored.authkey_result).toMatch(/invalid key/);
    expect(stored.login_started_at).toBeNull();
    expect(stored.relogin_failures).toBe(1);
    for (let i = 0; i < 3; i++) {
      r.advance(2 * MIN);
      await r.svc.tick();
    }
    expect(keyStarts(r)).toHaveLength(1);
    const creds = (await call("GET", "/api/v1/tailscale/credentials")).json;
    expect(creds.authKey).toMatchObject({ failed: true });
    expect((await lastAudit("tailscale.relogin.auto")).summary).toMatch(/\(stored auth key\): failed/);
    expect((await r.svc.status()).relogin.blocked).toMatch(/stored auth key failed/);
  });

  describe("taking the machine name back", () => {
    const NEW = "nNEW1CNTRL";
    const OLD = "nOLD1CNTRL";

    async function newMachine(o: { oldOnline: boolean }) {
      const r = await rig({ ts: { ...RUNNING, self: { ID: NEW, DNSName: "segap-mgmt-1.tail0000.ts.net." } } });
      r.fake.addDevice({ nodeId: NEW, hostname: "segap-mgmt", name: "segap-mgmt-1.tail1234.ts.net", addresses: [...FAKE_SELF.TailscaleIPs!] });
      r.fake.addDevice({ nodeId: OLD, hostname: "segap-mgmt", name: "segap-mgmt.tail1234.ts.net", addresses: ["100.101.0.9"], connectedToControl: o.oldOnline });
      await saveOauth(r);
      await setRow({ own_node_id: OLD, own_name: "segap-mgmt", own_tags: [TAG] });
      return r;
    }
    const deletes = (r: Rig) => r.fake.calls("DELETE /device/:id").map((c) => c.id);
    const renames = (r: Rig) => r.fake.calls("POST /device/:id/name").map((c) => [c.id, (c.body as { name: string }).name]);

    it("removes the old offline machine and renames the new one to the stored name; own_name never becomes segap-mgmt-1", async () => {
      const r = await newMachine({ oldOnline: false });
      await r.svc.tick();
      expect(deletes(r)).toEqual([OLD]);
      expect(renames(r)).toEqual([[NEW, "segap-mgmt"]]);
      let stored = await row();
      expect(stored).toMatchObject({ own_node_id: NEW, own_name: "segap-mgmt", prev_node_id: null, reclaim_result: "ok" });
      expect((await lastAudit("tailscale.self.reclaim")).details).toEqual({ oldNodeId: OLD, newNodeId: NEW, name: "segap-mgmt", result: "ok" });
      // tailscaled still reports the old name for a moment
      r.advance(10_000);
      await r.svc.tick();
      expect((await row()).own_name).toBe("segap-mgmt");
      r.ts.self.DNSName = "segap-mgmt.tail0000.ts.net.";
      r.advance(10_000);
      await r.svc.tick();
      stored = await row();
      expect(stored.own_name).toBe("segap-mgmt");
      expect(renames(r)).toHaveLength(1);
    });

    it("retries after the API fails, with backoff", async () => {
      const r = await newMachine({ oldOnline: false });
      r.fake.fail("DELETE /device/:id", 500);
      await r.svc.tick();
      let stored = await row();
      expect(stored).toMatchObject({ prev_node_id: OLD, prev_name: "segap-mgmt", own_name: "segap-mgmt", reclaim_attempts: 1 });
      expect(stored.reclaim_result).toMatch(/HTTP 500/);
      r.advance(30_000);
      await r.svc.tick();
      expect(deletes(r)).toEqual([OLD]);
      r.advance(31_000);
      await r.svc.tick();
      expect(deletes(r)).toEqual([OLD, OLD]);
      stored = await row();
      expect(stored).toMatchObject({ prev_node_id: null, own_name: "segap-mgmt", reclaim_result: "ok" });
    });

    it("leaves the old machine alone while it is online, and gives up after 24 h keeping the current name", async () => {
      const r = await newMachine({ oldOnline: true });
      await r.svc.tick();
      let stored = await row();
      expect(stored).toMatchObject({ prev_node_id: OLD, own_name: "segap-mgmt", reclaim_result: "the previous machine is still online" });
      r.advance(15 * MIN + 1000);
      await r.svc.tick();
      expect((await row()).prev_node_id).toBe(OLD);
      r.advance(24 * 3600_000);
      await r.svc.tick();
      stored = await row();
      expect(stored).toMatchObject({ prev_node_id: null, own_name: "segap-mgmt-1" });
      expect(stored.reclaim_result).toMatch(/^gave up: the previous machine stayed online/);
      expect(deletes(r)).toEqual([]);
      expect(renames(r)).toEqual([]);
      expect((await lastAudit("tailscale.self.reclaim")).summary).toMatch(/^gave up taking the machine name segap-mgmt back/);
    });
  });
});

/* ---------------------------------------------------------------- phones */

describe("phones' agent connections", () => {
  it("remember a phone's tailnet address and machine; another address changes nothing", async () => {
    await rig({
      ts: {
        ...RUNNING,
        whois: {
          "100.101.102.103": {
            Node: { StableID: "nPHONE9CNTRL", Name: "pixel-9.tail0000.ts.net.", Addresses: ["100.101.102.103/32"], Hostinfo: { Hostname: "pixel-9", OS: "android" } },
          },
        },
      },
    });
    const connect = async (name: string, ip: string) => {
      const e = await call("POST", "/api/v1/enrollments", { name });
      expect(e.status).toBe(200);
      const en = await fetch(`${t.base}/agent/v1/enroll`, {
        method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": nextIp() },
        body: JSON.stringify({ code: e.json.code, device: { model: "SIM-1" } }),
      }).then((res) => res.json() as Promise<{ deviceId: string; token: string }>);
      const s = await openSocket(t.base.replace(/^http/, "ws") + "/agent/v1/ws", { authorization: `Bearer ${en.token}`, "x-forwarded-for": ip });
      cleanup.push(async () => {
        s.ws.close();
      });
      s.ws.send(JSON.stringify({ t: "hello", proto: 1, time: Date.now(), app: { version: "1.5-sim", code: 99 }, device: { model: "SIM-1" }, caps: [], configRev: null }));
      await waitFor(() => s.msgs.find((m) => m.t === "welcome"), "welcome");
      return en.deviceId;
    };
    const a = await connect("Pixel 9", "100.101.102.103");
    const got = await waitFor(async () => {
      const q = (await t.ctx.db.query("SELECT * FROM devices WHERE id = $1", [a])).rows[0];
      return q?.tailnet_node_id ? q : null;
    }, "the phone's tailnet machine");
    expect(got).toMatchObject({ tailnet_ip: "100.101.102.103", tailnet_node_id: "nPHONE9CNTRL", tailnet_name: "pixel-9", tailnet_hostname: "pixel-9", tailnet_os: "android" });
    expect(got.tailnet_ip_at).not.toBeNull();
    const b = await connect("Other phone", "192.0.2.10");
    await sleep(300);
    const other = (await t.ctx.db.query("SELECT tailnet_ip, tailnet_node_id FROM devices WHERE id = $1", [b])).rows[0];
    expect(other).toEqual({ tailnet_ip: null, tailnet_node_id: null });
  });
});

/* ---------------------------------------------------------------- migration */

describe("migration 007", () => {
  it("backfills a phone's tailnet address from its enrollment on a database at 006", async () => {
    const dir = await mkdtemp(join(tmpdir(), "segap-mig-"));
    for (const f of (await readdir(MIGRATIONS)).filter((n) => /^00[1-6]_.*\.sql$/.test(n))) await copyFile(join(MIGRATIONS, f), join(dir, f));
    const tdb = await createTestDb("ts_backfill", dir);
    try {
      const add = async (name: string) => (await tdb.db.query("INSERT INTO devices (name) VALUES ($1) RETURNING id", [name])).rows[0].id as string;
      const a = await add("Phone A");
      const b = await add("Phone B");
      const c = await add("Phone C");
      const enroll = (id: string, ip: string) => tdb.db.query(
        `INSERT INTO audit_log (action, target_type, target_id, summary, ip) VALUES ('device.enroll', 'device', $1, 'enrolled', $2)`, [id, ip]);
      await enroll(a, "100.101.102.103");
      await enroll(b, "127.0.0.1");
      await enroll(c, "fd7a:115c:a1e0::5");
      expect((await tdb.db.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'tailscale_settings'")).rowCount).toBe(0);
      await migrate(tdb.db, MIGRATIONS);
      const ip = async (id: string) => (await tdb.db.query("SELECT tailnet_ip, tailnet_ip_at FROM devices WHERE id = $1", [id])).rows[0];
      expect((await ip(a)).tailnet_ip).toBe("100.101.102.103");
      expect((await ip(a)).tailnet_ip_at).not.toBeNull();
      expect((await ip(b)).tailnet_ip).toBeNull();
      expect((await ip(c)).tailnet_ip).toBe("fd7a:115c:a1e0::5");
      const settings = (await tdb.db.query("SELECT * FROM tailscale_settings")).rows;
      expect(settings).toHaveLength(1);
      expect(settings[0]).toMatchObject({ id: 1, auto_relogin: true, reclaim_name: true, relogin_paused: false, api_kind: null });
    } finally {
      await tdb.drop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/* ---------------------------------------------------------------- without a helper */

describe("without tshelper and without credentials", () => {
  it("every route answers, none with 500", async () => {
    await rig({ helper: false });
    const seen: Record<string, number> = {};
    for (const [m, p, b] of validRoutes()) {
      const res = await call(m, p, b);
      seen[`${m} ${p}`] = res.status;
      expect(res.status, `${m} ${p}: ${JSON.stringify(res.json)}`).not.toBe(500);
    }
    expect(seen["GET /api/v1/tailscale/status"]).toBe(200);
    expect((await call("GET", "/api/v1/tailscale/status")).json.state).toBe("not_configured");
    expect((await call("GET", "/api/v1/tailscale/devices")).json).toMatchObject({ source: "none", devices: [], selfKnown: false });
    expect(seen["POST /api/v1/tailscale/login"]).toBe(503);
    expect(seen["POST /api/v1/tailscale/self/approve"]).toBe(503);
    expect(seen["PUT /api/v1/tailscale/credentials/api"]).toBe(400);
    expect(seen["POST /api/v1/tailscale/credentials/api/test-mint"]).toBe(409);
    expect(seen["DELETE /api/v1/tailscale/devices/nOTHER1CNTRL"]).toBe(409);
    expect(seen["PUT /api/v1/tailscale/credentials/authkey"]).toBe(200);
    // public enrollment cannot be turned on without Tailscale control; its status says so
    expect(seen["PUT /api/v1/tailscale/funnel"]).toBe(503);
    expect((await call("GET", "/api/v1/tailscale/funnel")).json).toMatchObject({ mode: "auto", enabled: false, state: "unavailable", publicUrl: null });
  });

  it("without the service every route is 503 tailscale_unavailable", async () => {
    t.ctx.tailscale = undefined;
    for (const [m, p, b] of validRoutes()) {
      const res = await call(m, p, b);
      expect(res.status, `${m} ${p}`).toBe(503);
      expect(res.json.error.code).toBe("tailscale_unavailable");
    }
  });
});

/* ---------------------------------------------------------------- audit and secrets (after everything above) */

describe("audit and secrets (checks what the tests above left behind)", () => {
  it("every action in the audit table was audited", async () => {
    const { rows } = await t.ctx.db.query("SELECT DISTINCT action FROM audit_log WHERE action LIKE 'tailscale.%'");
    const got = new Set(rows.map((x) => x.action as string));
    for (const a of [
      "tailscale.login", "tailscale.relogin.auto", "tailscale.relogin.paused", "tailscale.relogin.resumed", "tailscale.logout", "tailscale.resume",
      "tailscale.self.approve", "tailscale.self.tag", "tailscale.self.reclaim", "tailscale.device.approve", "tailscale.device.rename",
      "tailscale.device.key_expiry", "tailscale.device.remove", "tailscale.api.save", "tailscale.api.clear", "tailscale.api.test_mint",
      "tailscale.authkey.save", "tailscale.authkey.clear", "tailscale.settings.update",
    ]) {
      expect(got.has(a), a).toBe(true);
    }
  });

  it("no secret, key, token or login link reached the audit log, the server's logs or the helper's logs", async () => {
    const audit = JSON.stringify((await t.ctx.db.query("SELECT * FROM audit_log")).rows);
    const logs = rigs.flatMap((r) => [...r.logs, ...r.helperLogs]).join("\n");
    const minted = rigs.flatMap((r) => r.ts.starts().map((b) => b["AuthKey"]).filter((k): k is string => typeof k === "string"));
    const tokens = rigs.flatMap((r) => r.fake.requests.map((q) => q.authorization?.replace(/^Bearer /, "")).filter((x): x is string => !!x));
    const all = [...new Set([...secrets, ...minted, ...tokens])];
    expect(all.length).toBeGreaterThan(20);
    for (const s of all) {
      const tail = s.split("-").pop()!;
      expect(tail.length).toBeGreaterThanOrEqual(16);
      expect(audit.includes(tail), `audit has ${s.slice(0, 16)}…`).toBe(false);
      expect(logs.includes(tail), `logs have ${s.slice(0, 16)}…`).toBe(false);
    }
    expect(audit).not.toMatch(/login\.tailscale\.com\/a\/[A-Za-z0-9]/);
    expect(logs).not.toMatch(/login\.tailscale\.com\/a\/[A-Za-z0-9]/);
    // the stored values are encrypted
    const enc = JSON.stringify((await t.ctx.db.query("SELECT * FROM tailscale_settings")).rows);
    for (const s of all) expect(enc.includes(s.split("-").pop()!)).toBe(false);
  });
});
