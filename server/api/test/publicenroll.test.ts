/*
 * P5b end to end on a real database (harness.ts): public enrollment through Tailscale Funnel and the key a router
 * without Tailscale gets. The setting (Admin → Tailscale, admins only, audited, off by default) with tshelper
 * running in-process over the fake tailscaled: nothing is published while the tailnet policy does not allow Funnel,
 * then exactly one path on 8443, published again after the tailscale container restarted, and removed when turned
 * off. The public listener: only POST /api/v1/agent/enroll, 404 while off, the one refusal for any bad code, the body
 * limit, the per-address limit (only with tailscaled's Funnel mark) and the global one. The enroll answer with and
 * without needsTailnet and key minting, never a key for a phone, the key revoked at the router's first hello over
 * the tailnet (or at its hour by the sweep), and never in the logs, the audit log, the database or last_tel.
 * Synthetic values only: keys are made at run time, names are *.tail0000.ts.net, addresses are documentation ranges.
 */
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EnrollResponse, TsFunnelStatus } from "@segap/shared";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { NO_SERVER_IPS, PUBLIC_NO_KEY } from "../src/agents/enroll.js";
import { sweepEnrollKeys } from "../src/enrollKeys.js";
import { buildPublicEnroll, PUBLIC_ENROLL_LIMITS, PublicEnrollGate, setPublicEnrollGate } from "../src/publicEnroll.js";
import { createHelperServer } from "../src/tailscale/helper.js";
import { TsHelper } from "../src/tailscale/helperclient.js";
import { LocalApi } from "../src/tailscale/localapi.js";
import { createTailscaleService, type TailscaleService } from "../src/tailscale/service.js";
import { TailscaleApi } from "../src/tailscale/tsapi.js";
import { containerbootServe, FAKE_SELF, startFakeTailscaled, testSocketPath, type FakeTailscaled } from "./fakes/tailscaled.js";
import { startFakeTsApi, type FakeTsApi } from "./fakes/tsapi.js";
import { migrate } from "../src/migrate.js";
import { createTestDb, MIGRATIONS, sleep, startServer, waitFor, type TestServer } from "./harness.js";

const NAME = "segap-mgmt.tail0000.ts.net";
const PATH = "/api/v1/agent/enroll";
const URL_8443 = `https://${NAME}:8443${PATH}`;
const ON = {
  TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
  Web: {
    [`${NAME}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } },
    [`${NAME}:8443`]: { Handlers: { [PATH]: { Proxy: `http://127.0.0.1:8082${PATH}` } } },
  },
  AllowFunnel: { [`${NAME}:8443`]: true },
};
const FUNNEL_CAPS = { https: null, funnel: null, "https://tailscale.com/cap/funnel-ports?ports=443,8443,10000": null };
const BAD_CODE = { error: { code: "forbidden", message: "unknown, used or expired enrollment code" } };

let t: TestServer;
let ts: FakeTailscaled;
let fake: FakeTsApi;
let svc: TailscaleService;
let pub: FastifyInstance;
let pubBase = "";
let closeHelper: () => Promise<void> = async () => {};
const logs: string[] = [];
/** Every key an enroll answer carried (the leak checks look for them). */
const keys: string[] = [];
const sims: SimAgent[] = [];

let ipSeq = 0;
/** Each admin request from an address of its own (198.18.0.0/15): the per-route rate limits never interfere. */
const call = (method: string, path: string, body?: unknown, who: string | null = "admin") =>
  t.api(method, path, body, who, { "x-forwarded-for": `198.18.${(++ipSeq >> 8) & 255}.${ipSeq & 255}` });

/** Headers of a request that came through Funnel from [ip] (as tailscaled sets them). */
const viaFunnel = (ip: string) => ({ "tailscale-funnel-request": "?1", "x-forwarded-for": ip });

interface Res { status: number; json: any; headers: Headers }
async function pubCall(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  const raw = typeof body === "string";
  const res = await fetch(pubBase + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": raw ? "text/plain" : "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: raw ? (body as string) : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
}

/** POST /api/v1/agent/enroll on the public listener. */
const publicEnroll = (body: unknown, headers: Record<string, string> = {}) => pubCall("POST", PATH, body, headers);

const routerDevice = (name = "Depot router") => ({ name, model: "GL.iNet GL-AR300M", appVersion: "0.6.0", appCode: 0, platform: "openwrt",
  os: "OpenWrt 22.03.4", arch: "mips_24kc" });
const phoneDevice = { name: "Field phone", model: "SIM-1", android: "14", appVersion: "1.5", appCode: 99, root: true };

/** A new enrollment code: a router code by default (the only kind the public endpoint takes). */
async function newCode(name?: string, kind: "device" | "router" = "router"): Promise<string> {
  const e = await call("POST", "/api/v1/enrollments", { kind, ...(name ? { name } : {}) });
  expect(e.status, JSON.stringify(e.json)).toBe(200);
  return e.json.code as string;
}

const auditRows = async (action: string) =>
  (await t.ctx.db.query("SELECT * FROM audit_log WHERE action = $1 ORDER BY id", [action])).rows as { summary: string; details: any; ip: string | null }[];
const funnel = async (who = "admin") => (await call("GET", "/api/v1/tailscale/funnel", undefined, who));
const deviceRow = async (id: string) => (await t.ctx.db.query("SELECT * FROM devices WHERE id = $1", [id])).rows[0];
/** A gate with the default per-address limits and a global one high enough for a test file's requests. */
const freshGate = (over: Partial<typeof PUBLIC_ENROLL_LIMITS> = {}) =>
  setPublicEnrollGate(t.ctx, new PublicEnrollGate({ ...PUBLIC_ENROLL_LIMITS, globalPerMinute: 1000, ...over }));

beforeAll(async () => {
  t = await startServer("publicenroll");
  const capture = (level: string) => (o: unknown, msg?: string) => logs.push(`${level} ${JSON.stringify(o, (_k, v) => (v instanceof Error ? v.message : v))} ${msg ?? ""}`);
  const log = { info: capture("info"), warn: capture("warn"), error: capture("error"), debug: capture("debug") };
  t.ctx.log = log;
  const ok = await call("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  expect(ok.status).toBe(200);
  t.cookies["admin"] = ok.sid!;
  expect((await call("POST", "/api/v1/users", { username: "op", displayName: "op", role: "operator", password: "long-password-op" })).status).toBe(200);
  t.cookies["op"] = (await call("POST", "/api/v1/auth/login", { username: "op", password: "long-password-op" }, null)).sid!;

  // this server on the tailnet, tagged, with HTTPS but (for now) no funnel attribute in the policy
  ts = await startFakeTailscaled({ state: "Running", haveNodeKey: true, self: { Tags: ["tag:segap-mgmt"], CapMap: { https: null } } });
  const helper = createHelperServer({ local: new LocalApi({ socketPath: ts.path, timeoutMs: 3000 }), log: (l) => logs.push(`helper ${l}`) });
  const helperPath = testSocketPath("tshp");
  await new Promise<void>((resolve, reject) => {
    helper.once("error", reject);
    helper.listen(helperPath, () => resolve());
  });
  closeHelper = async () => {
    helper.closeAllConnections();
    await new Promise<void>((r) => helper.close(() => r()));
  };
  fake = await startFakeTsApi();
  fake.addDevice({ nodeId: FAKE_SELF.ID, hostname: "segap-mgmt", name: `${NAME}`, addresses: [...FAKE_SELF.TailscaleIPs!] });
  svc = createTailscaleService({
    db: t.ctx.db, ring: t.ctx.ring, publicUrl: t.ctx.cfg.publicUrl, log, helper: new TsHelper({ socketPath: helperPath, timeoutMs: 5000 }),
    api: new TailscaleApi({ baseUrl: fake.url }), ifaces: () => ({}), lockWaitMs: 500,
  });
  t.ctx.tailscale = svc;
  pub = await buildPublicEnroll(t.ctx, { enabledCacheMs: 0 });
  await pub.listen({ host: "127.0.0.1", port: 0 });
  pubBase = `http://127.0.0.1:${(pub.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const s of sims) s.close();
  await pub?.close();
  await closeHelper();
  await ts?.close();
  await fake?.close();
  await t?.close();
});

/* ---------------------------------------------------------------- the setting */

describe("the setting: Admin → Tailscale → Public enrollment (Tailscale Funnel)", () => {
  it("is automatic by default and closed (no router code open): nothing published; only admins see or change it", async () => {
    const f = await funnel();
    expect(f.status).toBe(200);
    expect(f.json).toMatchObject({ mode: "auto", enabled: false, auto: { open: false, until: null, code: null }, state: "off", publicUrl: null,
      error: null, port: 8443, path: PATH, stats: { requests: 0, enrolled: 0, failed: 0, rateLimited: 0 } });
    expect((await funnel("op")).status).toBe(403);
    expect((await call("PUT", "/api/v1/tailscale/funnel", { mode: "on" }, "op")).status).toBe(403);
    expect((await call("PUT", "/api/v1/tailscale/funnel", { mode: "yes" })).status).toBe(400);
    expect((await call("PUT", "/api/v1/tailscale/funnel", { enabled: true })).status).toBe(400);
    expect(ts.serveWrites).toEqual([]);
    expect(ts.serve).toEqual(containerbootServe(NAME));
    // a round of the monitor leaves an off server alone
    await svc.tick();
    expect(ts.serveWrites).toEqual([]);
    // and the public listener is not there
    expect((await publicEnroll({ code: "AAAA-BBBB-CC", device: routerDevice() }, viaFunnel("198.51.100.1"))).status).toBe(404);
  });

  it("turned on while the policy does not allow Funnel: saved and audited, nothing published, the status says what to add", async () => {
    const r = await call("PUT", "/api/v1/tailscale/funnel", { mode: "on" });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const f = r.json as TsFunnelStatus;
    expect(f).toMatchObject({ mode: "on", enabled: true, auto: null, state: "error", publicUrl: null, changedBy: "root" });
    expect(f.error).toMatch(/^The tailnet policy does not allow Funnel for this server: add nodeAttrs funnel for tag:segap-mgmt/);
    expect(ts.serveWrites).toEqual([]);
    const a = (await auditRows("tailscale.funnel")).at(-1)!;
    expect(a.summary).toMatch(/^set public enrollment \(Tailscale Funnel\) to on \(always\) \(The tailnet policy does not allow Funnel/);
    expect(a.details).toMatchObject({ mode: "on", from: "auto", enabled: true, state: "error", publicUrl: null });
    // no public URL in enrollment links meanwhile
    const e = await call("POST", "/api/v1/enrollments", {});
    expect(e.json.publicEnrollUrl).toBeNull();
    expect(e.json.link).not.toContain("&p=");
  });

  it("while the policy blocks ours, any other Funnel is removed all the same (443 allowed by the policy, set by hand)", async () => {
    ts.self = { ...ts.self, CapMap: { https: null, funnel: null, "https://tailscale.com/cap/funnel-ports?ports=443": null } };
    ts.serve = { ...containerbootServe(NAME), AllowFunnel: { [`${NAME}:443`]: true } };
    await svc.tick();
    expect(ts.serve).toEqual(containerbootServe(NAME));
    const f = (await svc.funnelStatus(true));
    expect(f).toMatchObject({ enabled: true, state: "error", publicUrl: null });
    expect(f.error).toBe("Funnel does not allow port 8443 for this server (allowed: 443)");
    expect(logs.some((l) => l.includes("removed a Funnel the tailnet policy does not allow ours beside"))).toBe(true);
    // nothing funneled: the next round leaves it alone
    const writes = ts.serveWrites.length;
    await svc.tick();
    expect(ts.serveWrites).toHaveLength(writes);
  });

  it("once the policy allows it, the monitor publishes exactly POST /api/v1/agent/enroll on 8443 and nothing else", async () => {
    ts.self = { ...ts.self, CapMap: FUNNEL_CAPS };
    const before = ts.serveWrites.length;
    await svc.tick();
    expect(ts.serve).toEqual(ON);
    expect(ts.serveWrites).toHaveLength(before + 1);
    const f = (await funnel()).json as TsFunnelStatus;
    expect(f).toMatchObject({ enabled: true, state: "on", publicUrl: URL_8443, error: null });
    expect(logs.some((l) => l.includes("Tailscale Funnel: public enrollment published"))).toBe(true);
    // the next round changes nothing
    await svc.tick();
    expect(ts.serveWrites).toHaveLength(before + 1);
  });

  it("publishes it again after the tailscale container restarted (containerboot applies serve.json), and drops a Funnel on 443", async () => {
    ts.serve = containerbootServe(NAME);
    expect((await svc.funnelStatus(true)).state).toBe("error");
    await svc.tick();
    expect(ts.serve).toEqual(ON);
    ts.serve = { ...ON, AllowFunnel: { ...ON.AllowFunnel, [`${NAME}:443`]: true } };
    await svc.tick();
    expect(ts.serve).toEqual(ON);
  });

  it("router codes carry the public URL while it is on (link p=); device codes never do", async () => {
    const e = await call("POST", "/api/v1/enrollments", { name: "Remote router", kind: "router" });
    expect(e.json.enrollment.kind).toBe("router");
    expect(e.json.publicEnrollUrl).toBe(URL_8443);
    expect(e.json.link).toBe(`segap://mgmt/enroll?u=${encodeURIComponent(t.ctx.cfg.publicUrl)}&c=${encodeURIComponent(e.json.code)}&p=${encodeURIComponent(URL_8443)}`);
    const d = await call("POST", "/api/v1/enrollments", { name: "Field phone" });
    expect(d.json.enrollment.kind).toBe("device");
    expect(d.json.publicEnrollUrl).toBeNull();
    expect(d.json.link).not.toContain("&p=");
  });

  it("router codes are valid 1 h by default and at most 24 h; device codes 24 h by default, as before", async () => {
    const hoursOf = (e: { enrollment: { createdAt: string; expiresAt: string } }) =>
      Math.round((Date.parse(e.enrollment.expiresAt) - Date.parse(e.enrollment.createdAt)) / 3_600_000);
    expect(hoursOf((await call("POST", "/api/v1/enrollments", { kind: "router" })).json)).toBe(1);
    expect(hoursOf((await call("POST", "/api/v1/enrollments", { kind: "router", hours: 24 })).json)).toBe(24);
    const tooLong = await call("POST", "/api/v1/enrollments", { kind: "router", hours: 25 });
    expect(tooLong.status).toBe(400);
    expect(tooLong.json.error.message).toMatch(/a router code is valid at most 24 h/);
    expect(hoursOf((await call("POST", "/api/v1/enrollments", {})).json)).toBe(24);
    expect(hoursOf((await call("POST", "/api/v1/enrollments", { hours: 168 })).json)).toBe(168);
    expect((await call("POST", "/api/v1/enrollments", { kind: "unit" })).status).toBe(400);
    const list = (await call("GET", "/api/v1/enrollments")).json.enrollments as { kind: string }[];
    expect(new Set(list.map((e) => e.kind))).toEqual(new Set(["device", "router"]));
  });

  it("turned off: removed, 443 left as it was, audited, and the public listener is gone; on again", async () => {
    const r = await call("PUT", "/api/v1/tailscale/funnel", { mode: "off" });
    expect(r.json).toMatchObject({ mode: "off", enabled: false, state: "off", publicUrl: null });
    expect(ts.serve).toEqual(containerbootServe(NAME));
    expect((await auditRows("tailscale.funnel")).at(-1)!.summary).toBe("set public enrollment (Tailscale Funnel) to off");
    expect((await publicEnroll({ code: "AAAA-BBBB-CC", device: routerDevice() }, viaFunnel("198.51.100.2"))).status).toBe(404);
    // a Funnel added by hand while it is off is removed at the next round
    ts.serve = { ...containerbootServe(NAME), AllowFunnel: { [`${NAME}:443`]: true } };
    await svc.tick();
    expect(ts.serve).toEqual(containerbootServe(NAME));
    const on = await call("PUT", "/api/v1/tailscale/funnel", { mode: "on" });
    expect(on.json).toMatchObject({ mode: "on", enabled: true, state: "on", publicUrl: URL_8443 });
    expect(ts.serve).toEqual(ON);
  });
});

/* ---------------------------------------------------------------- the modes: off, on, automatic */

describe("the modes: Automatic opens it while a router code is open; Off and On as before", () => {
  const autoAudits = async () => (await auditRows("tailscale.funnel.auto")).map((a) => a.details as { open: boolean; reason?: string; code: { id: string; kind: string; name: string | null; expiresAt: string } });
  const routerCode = async (name: string) => {
    const e = await call("POST", "/api/v1/enrollments", { kind: "router", name });
    expect(e.status, JSON.stringify(e.json)).toBe(200);
    return e.json as { enrollment: { id: string; expiresAt: string }; code: string; link: string; publicEnrollUrl: string | null;
      publicEnroll: { mode: string; state: string; error: string | null } | null };
  };
  const closed = () => waitFor(() => JSON.stringify(ts.serve) === JSON.stringify(containerbootServe(NAME)), "public enrollment closed");

  it("migrates the earlier setting: on stays On, off becomes Automatic; a new install is Automatic", async () => {
    const dir = await mkdtemp(join(tmpdir(), "segap-mig-"));
    try {
      for (const f of (await readdir(MIGRATIONS)).filter((f) => f < "012")) await copyFile(join(MIGRATIONS, f), join(dir, f));
      for (const [was, now] of [[true, "on"], [false, "auto"]] as const) {
        const tdb = await createTestDb(`funnelmig${was ? 1 : 0}`, dir);
        try {
          await tdb.db.query("UPDATE tailscale_settings SET funnel_enabled = $1", [was]);
          await copyFile(join(MIGRATIONS, "012_funnel_mode.sql"), join(dir, "012_funnel_mode.sql"));
          await migrate(tdb.db, dir);
          const row = (await tdb.db.query("SELECT * FROM tailscale_settings")).rows[0];
          expect(row.funnel_mode, String(was)).toBe(now);
          expect("funnel_enabled" in row).toBe(false);
        } finally {
          await rm(join(dir, "012_funnel_mode.sql"), { force: true });
          await tdb.drop();
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect((await t.ctx.db.query("SELECT column_default FROM information_schema.columns WHERE table_name = 'tailscale_settings' AND column_name = 'funnel_mode'")).rows[0].column_default)
      .toMatch(/'auto'/);
  });

  it("Automatic with no open router code: closed; a device code never opens it", async () => {
    // the router codes the tests above left open
    await t.ctx.db.query("UPDATE enrollments SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL");
    const r = await call("PUT", "/api/v1/tailscale/funnel", { mode: "auto" });
    expect(r.json).toMatchObject({ mode: "auto", enabled: false, auto: { open: false }, state: "off", publicUrl: null });
    expect(ts.serve).toEqual(containerbootServe(NAME));
    expect((await auditRows("tailscale.funnel")).at(-1)!.summary).toBe("set public enrollment (Tailscale Funnel) to automatic (published while a router code is open)");
    const d = await call("POST", "/api/v1/enrollments", { name: "A phone" });
    expect(d.json.publicEnroll).toBeNull();
    await svc.tick();
    expect(ts.serve).toEqual(containerbootServe(NAME));
    expect((await publicEnroll({ code: d.json.code, device: phoneDevice }, viaFunnel("198.51.100.120"))).status).toBe(404);
    expect(await autoAudits()).toEqual([]);
  });

  let first = "";
  let firstCode = "";

  it("creating a router code opens it at once, naming the code; a second one keeps it open until the later expiry", async () => {
    const a = await routerCode("North router");
    expect(a.publicEnroll).toEqual({ mode: "auto", state: "on", error: null });
    expect(a.publicEnrollUrl).toBe(URL_8443);
    expect(a.link).toContain(`&p=${encodeURIComponent(URL_8443)}`);
    expect(ts.serve).toEqual(ON);
    first = a.enrollment.id;
    firstCode = a.code;
    expect(await autoAudits()).toEqual([{ open: true, code: { id: first, kind: "router", name: "North router", expiresAt: a.enrollment.expiresAt } }]);
    expect((await auditRows("tailscale.funnel.auto")).at(-1)!.summary).toBe(
      `opened public enrollment (Tailscale Funnel) automatically: router code for North router, until ${a.enrollment.expiresAt}`);
    expect(logs.some((l) => l.includes("public enrollment opened automatically"))).toBe(true);
    const f = (await funnel()).json as TsFunnelStatus;
    expect(f).toMatchObject({ mode: "auto", enabled: true, state: "on", publicUrl: URL_8443,
      auto: { open: true, until: a.enrollment.expiresAt, code: { id: first, name: "North router" } } });
    // a second code, valid longer: still open, now until its expiry; no second "opened"
    const b = await call("POST", "/api/v1/enrollments", { kind: "router", name: "South router", hours: 2 });
    expect(b.json.publicEnroll).toMatchObject({ mode: "auto", state: "on" });
    expect(((await funnel()).json as TsFunnelStatus).auto).toMatchObject({ open: true, until: b.json.enrollment.expiresAt, code: { name: "South router" } });
    expect(await autoAudits()).toHaveLength(1);
    // used: still open for the other one
    expect((await publicEnroll({ code: b.json.code, device: routerDevice("South router") }, viaFunnel("198.51.100.121"))).status).toBe(200);
    await sleep(2_500);
    await svc.tick();
    expect(ts.serve).toEqual(ON);
    expect(await autoAudits()).toHaveLength(1);
  });

  it("closes right after the last open router code is used, saying so", async () => {
    expect((await publicEnroll({ code: firstCode, device: routerDevice("North router") }, viaFunnel("198.51.100.122"))).status).toBe(200);
    // the server's kick, a moment after the answer (no monitor timer runs in these tests)
    await closed();
    const last = (await autoAudits()).at(-1)!;
    expect(last).toMatchObject({ open: false, reason: "used", code: { id: first, kind: "router", name: "North router" } });
    expect((await auditRows("tailscale.funnel.auto")).at(-1)!.summary).toBe(
      "closed public enrollment (Tailscale Funnel) automatically: the last open router code for North router was used");
    expect(((await funnel()).json as TsFunnelStatus)).toMatchObject({ enabled: false, state: "off", auto: { open: false } });
    expect((await publicEnroll({ code: "AAAA-BBBB-CC", device: routerDevice() }, viaFunnel("198.51.100.123"))).status).toBe(404);
  });

  it("closes when the last open router code expires (the next monitor round) or is deleted (at once)", async () => {
    const x = await routerCode("East router");
    expect(ts.serve).toEqual(ON);
    await t.ctx.db.query("UPDATE enrollments SET expires_at = now() - interval '1 second' WHERE id = $1", [x.enrollment.id]);
    await svc.tick();
    expect(ts.serve).toEqual(containerbootServe(NAME));
    expect((await autoAudits()).at(-1)).toMatchObject({ open: false, reason: "expired", code: { id: x.enrollment.id, name: "East router" } });
    const y = await routerCode("West router");
    expect(ts.serve).toEqual(ON);
    expect((await call("DELETE", `/api/v1/enrollments/${y.enrollment.id}`)).status).toBe(200);
    await closed();
    expect((await autoAudits()).at(-1)).toMatchObject({ open: false, reason: "deleted", code: { id: y.enrollment.id, name: "West router" } });
    // deleting a device code changes nothing
    const n = (await autoAudits()).length;
    const d = await call("POST", "/api/v1/enrollments", {});
    expect((await call("DELETE", `/api/v1/enrollments/${d.json.enrollment.id}`)).status).toBe(200);
    await svc.tick();
    expect(await autoAudits()).toHaveLength(n);
  });

  it("Off: a router code does not open it (the answer says so); On: published whatever the codes", async () => {
    expect((await call("PUT", "/api/v1/tailscale/funnel", { mode: "off" })).json).toMatchObject({ mode: "off", auto: null, state: "off" });
    const n = (await autoAudits()).length;
    const c = await routerCode("Off router");
    expect(c.publicEnroll).toEqual({ mode: "off", state: "off", error: null });
    expect(c.publicEnrollUrl).toBeNull();
    expect(c.link).not.toContain("&p=");
    await svc.tick();
    expect(ts.serve).toEqual(containerbootServe(NAME));
    expect(await autoAudits()).toHaveLength(n);
    // On (the tests below need it): published at once, router code or not
    await t.ctx.db.query("UPDATE enrollments SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL");
    expect((await call("PUT", "/api/v1/tailscale/funnel", { mode: "on" })).json).toMatchObject({ mode: "on", enabled: true, auto: null, state: "on" });
    expect(ts.serve).toEqual(ON);
    const o = await routerCode("On router");
    expect(o.publicEnroll).toEqual({ mode: "on", state: "on", error: null });
    expect(await autoAudits()).toHaveLength(n);
  });
});

/* ---------------------------------------------------------------- the public listener */

describe("the public endpoint", () => {
  it("serves only POST /api/v1/agent/enroll: every other path and method is a 404", async () => {
    freshGate();
    const before = (await t.ctx.db.query("SELECT count(*)::int AS n FROM devices")).rows[0].n;
    const code = await newCode();
    const body = { code, device: routerDevice() };
    const others: [string, string][] = [
      ["GET", PATH], ["PUT", PATH], ["DELETE", PATH], ["POST", `${PATH}/x`], ["POST", `${PATH}/`], ["POST", "/agent/v1/enroll"],
      ["GET", "/agent/v1/ws"], ["POST", "/api/v1/enrollments"], ["GET", "/api/v1/devices"], ["POST", "/api/v1/auth/login"],
      ["GET", "/api/v1/tailscale/status"], ["POST", "/api/v1/setup"], ["GET", "/healthz"], ["GET", "/"], ["GET", "/index.html"],
    ];
    for (const [m, p] of others) {
      const r = await pubCall(m, p, m === "GET" ? undefined : body, viaFunnel("198.51.100.3"));
      expect(r.status, `${m} ${p}`).toBe(404);
      expect(r.json, `${m} ${p}`).toEqual({ error: { code: "not_found", message: "not found" } });
    }
    expect((await t.ctx.db.query("SELECT count(*)::int AS n FROM devices")).rows[0].n).toBe(before);
    // the code still works where it should
    expect((await publicEnroll(body, viaFunnel("198.51.100.3"))).status).toBe(200);
  });

  it("gives the one refusal for an unknown, a used and an expired code, counts and logs it without the code", async () => {
    freshGate();
    const used = await newCode();
    expect((await publicEnroll({ code: used, device: routerDevice() }, viaFunnel("198.51.100.10"))).status).toBe(200);
    const expired = await newCode();
    await t.ctx.db.query("UPDATE enrollments SET expires_at = now() - interval '1 hour' WHERE used_at IS NULL");
    const deviceCode = await newCode("Not for the internet", "device");
    const failedBefore = (await funnel()).json.stats.failed as number;
    const answers: unknown[] = [];
    for (const [i, code] of [used, expired, "ZZZZ-ZZZZ-ZZ", deviceCode].entries()) {
      const r = await publicEnroll({ code, device: routerDevice(), needsTailnet: true }, viaFunnel(`198.51.100.${11 + i}`));
      expect(r.status).toBe(403);
      answers.push(r.json);
    }
    expect(answers).toEqual([BAD_CODE, BAD_CODE, BAD_CODE, BAD_CODE]);
    // a device code refused there stays usable on the tailnet
    const onTailnet = await fetch(`${t.base}/agent/v1/enroll`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: deviceCode, device: phoneDevice }) });
    expect(onTailnet.status).toBe(200);
    // the same on the tailnet endpoint
    const tailnet = await fetch(`${t.base}/agent/v1/enroll`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "100.64.9.9" },
      body: JSON.stringify({ code: expired, device: phoneDevice }) });
    expect(tailnet.status).toBe(403);
    expect(await tailnet.json()).toEqual(BAD_CODE);
    const st = (await funnel()).json.stats;
    expect(st.failed).toBe(failedBefore + 4);
    expect(st.lastFailureAt).not.toBeNull();
    const refused = logs.filter((l) => l.includes("public enrollment: attempt refused"));
    expect(refused.some((l) => l.includes("198.51.100.13") && l.includes("refused code"))).toBe(true);
    for (const code of [used, expired]) expect(logs.join("\n")).not.toContain(code);
  });

  it("finds the right code among many open ones (every one compared)", async () => {
    freshGate();
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push(await newCode(`Router ${i}`));
    const r = await publicEnroll({ code: codes[3]!.toLowerCase().replace(/-/g, " "), device: routerDevice() }, viaFunnel("198.51.100.20"));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await deviceRow(r.json.deviceId)).name).toBe("Router 3");
  });

  it("caps the body at 4 KB and takes JSON only", async () => {
    freshGate();
    const big = await publicEnroll({ code: "AAAA-BBBB-CC", device: { ...routerDevice(), pad: "x".repeat(5000) } }, viaFunnel("198.51.100.30"));
    expect(big.status).toBe(413);
    expect(big.json.error.code).toBe("too_large");
    expect((await publicEnroll("code=AAAA-BBBB-CC", viaFunnel("198.51.100.31"))).status).toBe(415);
    const bad = await fetch(pubBase + PATH, { method: "POST", headers: { "content-type": "application/json", ...viaFunnel("198.51.100.32") }, body: "{nope" });
    expect(bad.status).toBe(400);
    expect((await publicEnroll({ code: "AA", device: {} }, viaFunnel("198.51.100.33"))).status).toBe(400);
    expect((await publicEnroll({ code: "AAAA-BBBB-CC", device: { platform: "ios" } }, viaFunnel("198.51.100.34"))).status).toBe(400);
  });

  it("limits each address (believed only with tailscaled's Funnel mark), an IPv6 address by its /56, with Retry-After", async () => {
    freshGate();
    const attempt = (headers: Record<string, string>) => publicEnroll({ code: "AAAA-BBBB-CC", device: routerDevice() }, headers);
    for (let i = 0; i < 5; i++) expect((await attempt(viaFunnel("203.0.113.5"))).status).toBe(403);
    const limited = await attempt(viaFunnel("203.0.113.5"));
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe("rate_limited");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // another address is not affected
    expect((await attempt(viaFunnel("203.0.113.6"))).status).toBe(403);
    // without the mark, X-Forwarded-For is not believed: all count as the local peer
    for (let i = 0; i < 5; i++) expect((await attempt({ "x-forwarded-for": `203.0.113.${100 + i}` })).status).toBe(403);
    expect((await attempt({ "x-forwarded-for": "203.0.113.200" })).status).toBe(429);
    // one /56 is one address: other /64s inside it too
    for (let i = 1; i <= 5; i++) expect((await attempt(viaFunnel(`2001:db8:1:${i}::1`))).status).toBe(403);
    expect((await attempt(viaFunnel("2001:db8:1:ff:ffff::9"))).status).toBe(429);
    expect((await attempt(viaFunnel("2001:db8:1:100::1"))).status).toBe(403);
    // a limited request is logged (once a minute per address), and counted
    expect(logs.some((l) => l.includes("rate limited") && l.includes("203.0.113.5"))).toBe(true);
    expect((await funnel()).json.stats.rateLimited).toBeGreaterThanOrEqual(3);
    // a valid code from a limited address waits too: nothing is done
    const code = await newCode();
    expect((await publicEnroll({ code, device: routerDevice() }, viaFunnel("203.0.113.5"))).status).toBe(429);
    expect((await publicEnroll({ code, device: routerDevice() }, viaFunnel("203.0.113.7"))).status).toBe(200);
  });

  it("has a global limit over all addresses, and the defaults are strict", async () => {
    // about 10 a second in all: one client cannot shut it for everyone
    expect(PUBLIC_ENROLL_LIMITS).toEqual({ perAddressPerMinute: 5, perAddressPerHour: 20, globalPerMinute: 600 });
    setPublicEnrollGate(t.ctx, new PublicEnrollGate({ ...PUBLIC_ENROLL_LIMITS, globalPerMinute: 3 }));
    for (let i = 0; i < 3; i++) expect((await publicEnroll({ code: "AAAA-BBBB-CC", device: routerDevice() }, viaFunnel(`192.0.2.${i + 1}`))).status).toBe(403);
    expect((await publicEnroll({ code: "AAAA-BBBB-CC", device: routerDevice() }, viaFunnel("192.0.2.50"))).status).toBe(429);
    freshGate();
  });
});

/* ---------------------------------------------------------------- the enroll answer */

/** POST /agent/v1/enroll on the tailnet endpoint. */
async function tailnetEnroll(body: unknown): Promise<{ status: number; json: any; headers: Headers }> {
  const r = await fetch(`${t.base}/agent/v1/enroll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json(), headers: r.headers };
}

let routerSeq = 0;
/** A router that enrolled through the public endpoint (from an address of its own) with needsTailnet and got a key. */
async function routerWithKey(name: string): Promise<{ res: EnrollResponse; keyId: string }> {
  const r = await publicEnroll({ code: await newCode(), device: routerDevice(name), needsTailnet: true }, viaFunnel(`198.51.100.${60 + ++routerSeq}`));
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  expect(r.json.tailscale, JSON.stringify(r.json)).not.toBeNull();
  keys.push(r.json.tailscale.authKey);
  return { res: r.json as EnrollResponse, keyId: (await deviceRow(r.json.deviceId)).ts_enroll_key_id as string };
}

/**
 * The router [res] connected, its hello from the address [ip] (tailscale serve puts it in X-Forwarded-For). Its reports
 * name the Tailscale nodes [ts] (none by default): never a network waiting for a login, so the server's automatic login
 * (tsnodes.ts) creates and revokes no keys in the background meanwhile.
 */
async function connectRouter(res: EnrollResponse, name: string, ip: string, ts: Record<string, unknown>[] = []): Promise<SimAgent> {
  const sim = new SimAgent({ server: t.base, token: res.token, deviceId: res.deviceId, platform: "openwrt", name, intervalS: 3600,
    headers: { "x-forwarded-for": ip } });
  sims.push(sim);
  sim.telHook = (snap) => ({ ...snap, ts });
  await sim.connect();
  return sim;
}

const revokes = async (keyId: string) => (await auditRows("device.enroll.tailscale.revoke")).filter((a) => a.details.keyId === keyId);

/**
 * Sweeps as of [at] until [keyId] has [n] revocation audit rows. The sweep skips a row another transaction holds (a
 * connected router's report updating its device), which the next sweep takes: as the server's minutely sweep would.
 */
async function sweepUntil(keyId: string, at: Date, n = 1): Promise<void> {
  await waitFor(async () => {
    await sweepEnrollKeys(t.ctx, at);
    return (await revokes(keyId)).length >= n;
  }, `the sweep to take ${keyId}`, 10_000);
}

describe("the enroll answer", () => {
  it("without needsTailnet: as before, on both endpoints, never cached", async () => {
    freshGate();
    const r = await publicEnroll({ code: await newCode(), device: routerDevice() }, viaFunnel("198.51.100.40"));
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(["deviceId", "serverName", "token"]);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const a = (await auditRows("device.enroll")).at(-1)!;
    expect(a.summary).toMatch(/through the public enrollment endpoint/);
    expect(a.details).toMatchObject({ platform: "openwrt", via: "public", code: "router" });
    expect(a.ip).toBe("198.51.100.40");
    const tn = await tailnetEnroll({ code: await newCode(undefined, "device"), device: routerDevice() });
    expect(Object.keys(tn.json).sort()).toEqual(["deviceId", "serverName", "token"]);
    expect(tn.headers.get("cache-control")).toBe("no-store");
  });

  it("needsTailnet without key minting: enrolled all the same; the internet is told only to ask the administrator", async () => {
    const r = await publicEnroll({ code: await newCode(), device: routerDevice(), needsTailnet: true }, viaFunnel("198.51.100.41"));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ tailscale: null, tailscaleReason: PUBLIC_NO_KEY });
    expect(PUBLIC_NO_KEY).toBe("the server could not create a Tailscale key; ask the administrator");
    expect(await deviceRow(r.json.deviceId)).toMatchObject({ platform: "openwrt", ts_enroll_key_id: null });
    // the detail is in the server's log, and given in full on the tailnet
    expect(logs.some((l) => l.includes("no Tailscale key for the router") && l.includes("Needs Tailscale API access"))).toBe(true);
    const tn = await tailnetEnroll({ code: await newCode(), device: routerDevice(), needsTailnet: true });
    expect(tn.json.tailscale).toBeNull();
    expect(tn.json.tailscaleReason).toMatch(/^Needs Tailscale API access/);
    expect(fake.calls("POST /tailnet/-/keys")).toEqual([]);
  });

  it("no key for a phone, nor for a router with a device code, even when the server can create them", async () => {
    const c = fake.addOAuthClient({ scope: "all", tags: ["tag:segap-mgmt", "tag:segap-node"] });
    const saved = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", secret: c.secret, tags: c.tags });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.credentials.nodeKeys).toMatchObject({ canMint: true, tag: "tag:segap-node" });
    for (const body of [{ needsTailnet: true, device: phoneDevice }, { device: { ...phoneDevice, needsTailnet: true } }]) {
      const r = await publicEnroll({ code: await newCode(), ...body }, viaFunnel("198.51.100.42"));
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ tailscale: null, tailscaleReason: "only routers (platform openwrt) get a Tailscale key at enrollment" });
    }
    // a device code works for a router on the tailnet, but never gives a key
    const d = await tailnetEnroll({ code: await newCode("Tailnet router", "device"), device: routerDevice(), needsTailnet: true });
    expect(d.status).toBe(200);
    expect(d.json).toMatchObject({ tailscale: null, tailscaleReason: expect.stringMatching(/^only a router enrollment code gives a Tailscale key/) });
    expect(fake.calls("POST /tailnet/-/keys")).toEqual([]);
  });

  it("no key while the server cannot read its own tailnet addresses (the router could not reach it)", async () => {
    const ips = ts.self.TailscaleIPs;
    ts.self = { ...ts.self, TailscaleIPs: [] };
    await svc.status(true);
    try {
      for (const [r, label] of [
        [await publicEnroll({ code: await newCode(), device: routerDevice(), needsTailnet: true }, viaFunnel("198.51.100.46")), "public"],
        [await tailnetEnroll({ code: await newCode(), device: routerDevice(), needsTailnet: true }), "tailnet"],
      ] as const) {
        expect(r.status, label).toBe(200);
        expect(r.json, label).toMatchObject({ tailscale: null, tailscaleReason: NO_SERVER_IPS });
      }
      expect(fake.calls("POST /tailnet/-/keys")).toEqual([]);
    } finally {
      ts.self = { ...ts.self, TailscaleIPs: ips };
      await svc.status(true);
    }
  });

  let keyId = "";
  let shedKeyId = "";
  let routerToken = "";
  let routerId = "";

  it("a router with a router code and needsTailnet: a single-use, pre-approved key for 1 h with the node tag, its name and the server's addresses", async () => {
    const t0 = Date.now();
    const r = await publicEnroll({ code: await newCode(), device: routerDevice("Depot router #2"), needsTailnet: true }, viaFunnel("198.51.100.43"));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const res = r.json as EnrollResponse;
    keys.push(res.tailscale!.authKey);
    expect(res.tailscale).toEqual({
      authKey: expect.stringMatching(/^tskey-auth-/), tags: ["tag:segap-node"], expiresAt: expect.any(String), hostname: expect.stringMatching(/^segap-depot-router-2-[0-9a-f]{4}$/),
      server: { name: NAME, ips: FAKE_SELF.TailscaleIPs },
    });
    expect(res.tailscaleReason).toBeUndefined();
    const exp = Date.parse(res.tailscale!.expiresAt);
    expect(exp).toBeGreaterThan(t0 + 3_500_000);
    expect(exp).toBeLessThanOrEqual(Date.now() + 3_600_000);
    const made = fake.calls("POST /tailnet/-/keys");
    expect(made).toHaveLength(1);
    expect(made[0]!.body).toMatchObject({ expirySeconds: 3600,
      capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: ["tag:segap-node"] } } } });
    const d = await deviceRow(res.deviceId);
    keyId = d.ts_enroll_key_id;
    expect(fake.keys.has(keyId)).toBe(true);
    expect(new Date(d.ts_enroll_key_until).toISOString()).toBe(res.tailscale!.expiresAt);
    const a = (await auditRows("device.enroll.tailscale")).at(-1)!;
    expect(a.details).toMatchObject({ ok: true, keyId, tags: ["tag:segap-node"], hostname: expect.stringMatching(/^segap-depot-router-2-[0-9a-f]{4}$/), via: "public" });
    expect(a.ip).toBe("198.51.100.43");
    routerToken = res.token;
    routerId = res.deviceId;
    // device.needsTailnet with a router code on the tailnet endpoint is the same request
    const tj = (await tailnetEnroll({ code: await newCode(), device: { ...routerDevice("Shed router"), needsTailnet: true } })).json as EnrollResponse;
    expect(tj.tailscale?.hostname).toMatch(/^segap-shed-router-[0-9a-f]{4}$/);
    keys.push(tj.tailscale!.authKey);
    // never connects: its key is revoked after its hour (below)
    shedKeyId = (await deviceRow(tj.deviceId)).ts_enroll_key_id as string;
  });

  it("revokes the key at the router's first hello over the tailnet; says router in the log and the audit log", async () => {
    const router = await connectRouter({ token: routerToken, deviceId: routerId } as EnrollResponse, "Depot router #2", "100.64.7.7",
      [{ group: "router", state: "Running", hostname: "depot-router-2", ip: "100.64.7.7" }]);
    await waitFor(() => !fake.keys.has(keyId), "the key revoked");
    await waitFor(async () => (await deviceRow(routerId)).ts_enroll_key_id === null, "the key's ID cleared");
    const a = (await revokes(keyId)).at(-1)!;
    expect(a.details).toEqual({ ok: true, keyId, reason: "tailnet" });
    expect(a.summary).toMatch(/revoked its enrollment key to the tailnet \(it connected over the tailnet\)/);
    expect(logs.some((l) => l.includes('"platform":"openwrt"') && l.endsWith(" router connected"))).toBe(true);
    // its telemetry, router node included, goes to last_tel
    await waitFor(async () => (await deviceRow(routerId)).last_tel?.ts?.[0]?.group === "router", "the router node in last_tel");
    // a configuration changed on the router is audited as such
    router.send({ t: "evt", kind: "config.changed", data: { rev: "f".repeat(64), config: { ...router.config, ssid: "Changed on the router" } } });
    await waitFor(async () => (await auditRows("device.config.local")).length > 0, "the config.local audit");
    expect((await auditRows("device.config.local")).at(-1)!.summary).toBe("configuration changed on the router");
    // a second connection revokes nothing more
    const n = (await revokes(keyId)).length;
    router.close();
    await waitFor(async () => !(await deviceRow(routerId)).online, "the router offline");
    await router.connect();
    await sleep(300);
    expect((await revokes(keyId)).length).toBe(n);
  });

  it("a revocation Tailscale refuses is audited as a failure, kept, and tried again by the sweep after its backoff", async () => {
    const { res, keyId: k } = await routerWithKey("Silo router");
    fake.fail("DELETE /tailnet/-/keys/:id", 500, { times: 1, message: "upstream down", id: k });
    await connectRouter(res, "Silo router", "100.64.8.8");
    await waitFor(async () => (await revokes(k)).length === 1, "the failed revocation audited");
    const failed = (await revokes(k))[0]!;
    expect(failed.details).toMatchObject({ ok: false, keyId: k, reason: "tailnet", failures: 1 });
    expect(failed.summary).toMatch(/could not revoke its enrollment key/);
    const row = await deviceRow(res.deviceId);
    expect(row.ts_enroll_key_id).toBe(k);
    expect(fake.keys.has(k)).toBe(true);
    const next = new Date(row.ts_enroll_key_next_at).getTime();
    expect(next).toBeGreaterThan(Date.now() + 50_000);
    // not before its backoff (1 min); then once
    await sweepEnrollKeys(t.ctx);
    expect(fake.keys.has(k)).toBe(true);
    expect(await revokes(k)).toHaveLength(1);
    await sweepUntil(k, new Date(next + 1000), 2);
    expect(fake.keys.has(k)).toBe(false);
    expect((await deviceRow(res.deviceId)).ts_enroll_key_id).toBeNull();
    expect((await revokes(k)).map((a) => a.details.ok)).toEqual([false, true]);
    expect((await revokes(k)).at(-1)!.details).toEqual({ ok: true, keyId: k, reason: "retry" });
  });

  it("revokes at 1 h even when the API made the key for 24 h; a hello not over the tailnet revokes nothing", async () => {
    fake.refuse3600 = true;
    let made: { res: EnrollResponse; keyId: string };
    try {
      made = await routerWithKey("Barn router");
    } finally {
      fake.refuse3600 = false;
    }
    const { res, keyId: k } = made;
    expect(fake.calls("POST /tailnet/-/keys").at(-1)!.body).toMatchObject({ expirySeconds: 86_400 });
    const row = await deviceRow(res.deviceId);
    expect(new Date(row.ts_enroll_key_expires).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(Date.parse(res.tailscale!.expiresAt)).toBeLessThanOrEqual(Date.now() + 3_600_000);
    await connectRouter(res, "Barn router", "198.51.100.44");
    await sleep(300);
    expect(fake.keys.has(k)).toBe(true);
    await sweepEnrollKeys(t.ctx);
    expect(fake.keys.has(k)).toBe(true);
    expect(await revokes(k)).toEqual([]);
    // an hour later: this one, and the shed router's, which never connected
    const later = new Date(Date.now() + 61 * 60_000);
    await sweepUntil(k, later);
    await sweepUntil(shedKeyId, later);
    for (const id of [k, shedKeyId]) {
      expect(fake.keys.has(id)).toBe(false);
      expect(await revokes(id)).toEqual([expect.objectContaining({ details: { ok: true, keyId: id, reason: "expired" } })]);
    }
    expect((await deviceRow(res.deviceId)).ts_enroll_key_id).toBeNull();
  });

  it("gives up (audited as a failure) once a key it cannot revoke has expired by itself", async () => {
    const { res, keyId: k } = await routerWithKey("Mill router");
    fake.fail("DELETE /tailnet/-/keys/:id", 500, { times: 1, message: "upstream down", id: k });
    // two hours later: the key's own expiry (1 h) has passed
    await sweepUntil(k, new Date(Date.now() + 2 * 3_600_000));
    expect((await deviceRow(res.deviceId)).ts_enroll_key_id).toBeNull();
    expect(await revokes(k)).toEqual([expect.objectContaining({ details: { ok: false, keyId: k, reason: "expired", failures: 1, expired: true } })]);
    // the fake does not expire keys by itself
    expect(fake.keys.has(k)).toBe(true);
    fake.keys.delete(k);
  });

  it("removing a router revokes its key at once and, on request, removes its Tailscale machines (never this server's)", async () => {
    // a router that never connected: removing it revokes its key
    const lost = await routerWithKey("Lost router");
    const del = await call("DELETE", `/api/v1/devices/${lost.res.deviceId}`);
    expect(del.status).toBe(200);
    expect(del.json).toEqual({ logins: [], networks: expect.any(Array) });
    expect(fake.keys.has(lost.keyId)).toBe(false);
    expect((await revokes(lost.keyId)).at(-1)!.details).toEqual({ ok: true, keyId: lost.keyId, reason: "removed" });
    // a connected router with its router node and network nodes on the tailnet
    const kept = await routerWithKey("Pier router");
    fake.addDevice({ nodeId: "nPIERROUTER1", hostname: "pier-router", name: "pier-router.tail0000.ts.net", addresses: ["100.64.20.1"] });
    fake.addDevice({ nodeId: "nPIERGUESTS1", hostname: "segap-guests", name: "segap-guests.tail0000.ts.net", addresses: ["100.64.20.2"] });
    await connectRouter(kept.res, "Pier router", "100.64.20.1", [
      { group: "router", state: "Running", nodeId: "nPIERROUTER1", ip: "100.64.20.1" },
      { group: "g2", state: "Running", hostname: "segap-guests", ip: "100.64.20.2" },
      // a node that claims this server's machine is never removed
      { group: "g3", state: "Running", nodeId: FAKE_SELF.ID },
      { group: "g4", state: "Running", ip: "100.64.20.99" },
    ]);
    await waitFor(async () => ((await deviceRow(kept.res.deviceId)).last_tel?.ts?.length ?? 0) === 4, "its nodes in last_tel");
    expect((await deviceRow(kept.res.deviceId)).last_tel.ts[0].nodeId).toBe("nPIERROUTER1");
    expect((await call("DELETE", `/api/v1/devices/${kept.res.deviceId}?removeTailnet=1`, undefined, "op")).status).toBe(403);
    const r = await call("DELETE", `/api/v1/devices/${kept.res.deviceId}?removeTailnet=1`);
    expect(r.status).toBe(200);
    expect(r.json.tailnet.removed).toEqual([
      { group: "router", nodeId: "nPIERROUTER1", name: "pier-router" }, { group: "g2", nodeId: "nPIERGUESTS1", name: "segap-guests" },
    ]);
    expect(r.json.tailnet.failed).toEqual([
      { group: "g3", message: "this server's own machine: not removed" },
      { group: "g4", message: expect.stringMatching(/^not found in the tailnet \(100\.64\.20\.99\)/) },
    ]);
    expect(r.json.tailnet.skipped).toBeNull();
    expect(fake.devices.has("nPIERROUTER1")).toBe(false);
    expect(fake.devices.has("nPIERGUESTS1")).toBe(false);
    expect(fake.devices.has(FAKE_SELF.ID)).toBe(true);
    const a = (await auditRows("device.tailnet.remove")).at(-1)!;
    expect(a.summary).toMatch(/^Pier router: its Tailscale machines: removed pier-router, segap-guests; not removed: g3/);
    // a phone that reported no nodes: nothing to remove, said so
    const phone = await tailnetEnroll({ code: await newCode(undefined, "device"), device: phoneDevice });
    const p = await call("DELETE", `/api/v1/devices/${phone.json.deviceId}?removeTailnet=1`);
    expect(p.json.tailnet).toEqual({ removed: [], failed: [], skipped: "it reported no Tailscale nodes" });
  });

  it("when the API refuses the key: enrolled, tailscale null; the internet gets the generic reason, the tailnet the detail", async () => {
    fake.fail("POST /tailnet/-/keys", 500, { times: 2, message: "upstream down" });
    const r = await publicEnroll({ code: await newCode(), device: routerDevice("Cellar router"), needsTailnet: true }, viaFunnel("198.51.100.45"));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ tailscale: null, tailscaleReason: PUBLIC_NO_KEY });
    expect(JSON.stringify(r.json)).not.toContain("upstream down");
    expect((await deviceRow(r.json.deviceId)).ts_enroll_key_id).toBeNull();
    expect((await auditRows("device.enroll.tailscale")).at(-1)!.details).toMatchObject({ ok: false });
    expect(logs.some((l) => l.includes("no Tailscale key for the router") && l.includes("upstream down"))).toBe(true);
    const tn = await tailnetEnroll({ code: await newCode(), device: routerDevice("Cellar router 2"), needsTailnet: true });
    expect(tn.json.tailscale).toBeNull();
    expect(tn.json.tailscaleReason).toMatch(/^the server could not create a Tailscale key: The Tailscale API failed \(HTTP 500\): upstream down/);
  });

  it("the key was never in the logs, the audit log, the database (last_tel included) or an error", async () => {
    expect(keys.length).toBe(7);
    const tables = ["devices", "audit_log", "enrollments", "tailscale_settings", "device_configs"];
    let db = "";
    for (const tb of tables) db += JSON.stringify((await t.ctx.db.query(`SELECT * FROM ${tb}`)).rows);
    const all = logs.join("\n");
    for (const k of keys) {
      const tail = k.split("-").pop()!;
      expect(tail.length).toBeGreaterThanOrEqual(16);
      expect(db.includes(tail), "database").toBe(false);
      expect(all.includes(tail), "logs").toBe(false);
    }
    expect(db).not.toContain("tskey-auth-");
    expect(all).not.toContain("tskey-auth-");
  });
});
