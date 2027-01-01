/*
 * SegAP's accounts on Linux boards and their passwords (services/linuxusers.ts, routes/linuxusers.ts, agents/enroll.ts), end
 * to end on a real database with simulated boards (tools/agent-sim --platform linux): sent at once, or when an offline
 * board connects; cancelled, expired, overtaken by a change on the board, a lost answer, refusals; chosen with an
 * enrollment code; an old SegAP, routers and phones never asked; admins only; and at the end no password or hash in the
 * audit log, the server's log, the database or any answer but the one that made it.
 * Made-up passwords only.
 */
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LinuxBoardView, LinuxPasswordsResult, LinuxUser, LinuxUserView } from "@segap/shared";
import { SimAgent, type SimOptions } from "../../tools/agent-sim/src/sim.js";
import { decrypt, encrypt } from "../src/crypto.js";
import { migrate } from "../src/migrate.js";
import { sweepLinuxUsers } from "../src/services/linuxusers.js";
import { sha512crypt } from "../src/shacrypt.js";
import { createTestDb, MIGRATIONS, sleep, startServer, waitFor, type TestServer } from "./harness.js";

let t: TestServer;
const sims: SimAgent[] = [];
const logs: string[] = [];
/** Every answer of the API and every password and hash seen, for the leak check at the end. */
const answers: { what: string; text: string }[] = [];
const secrets = new Set<string>();
const TYPED = "Made-up typed password 1";
const API = "/api/v1/linux-passwords";

let ipSeq = 0;
/** Each request from an address of its own (198.18.0.0/15): the per-route rate limits never interfere. */
const nextIp = () => ({ "x-forwarded-for": `198.18.${(++ipSeq >> 8) & 255}.${ipSeq & 255}` });
async function call(method: string, path: string, body?: unknown, who: string | null = "admin") {
  const r = await t.api(method, path, body, who, nextIp());
  answers.push({ what: `${method} ${path}`, text: JSON.stringify(r.json) });
  return r;
}

async function board(name: string, opts: Partial<SimOptions> = {}, code?: string): Promise<{ sim: SimAgent; id: string }> {
  const sim = new SimAgent({ server: t.base, name, platform: "openwrt", linux: "server", intervalS: 3600, headers: nextIp(), log: (m) => logs.push(m), ...opts });
  sims.push(sim);
  const id = (await sim.enroll(code ?? (await call("POST", "/api/v1/enrollments", { name, kind: "router" })).json.code)).deviceId;
  return { sim, id };
}
/** A connected board whose accounts the server knows. */
async function connected(name: string, opts: Partial<SimOptions> = {}) {
  const b = await board(name, opts);
  await b.sim.connect();
  await until(b.id, (v) => v.support === "yes", "its report");
  return b;
}
async function gone(b: { sim: SimAgent; id: string }) {
  b.sim.dropConnection();
  await waitFor(async () => !(await view(b.id))!.online, "the board offline");
}

const view = async (id: string): Promise<LinuxBoardView | null> => (await call("GET", `/api/v1/devices/${id}/linux-passwords`)).json.board;
const until = (id: string, ok: (v: LinuxBoardView) => boolean, what: string) =>
  waitFor(async () => {
    const v = await view(id);
    return v && ok(v) ? v : null;
  }, what);
const settled = (id: string, user: LinuxUser = "segapduser") =>
  until(id, (v) => !v.users[user].request || v.users[user].request!.state === "failed", "the request settled").then((v) => v.users[user]);

/** POST /linux-passwords for one board: the generated password, or the refusal. */
async function set(id: string, user: LinuxUser = "segapduser", choice: unknown = { mode: "generate" }) {
  const r = await call("POST", API, { deviceIds: [id], users: { [user]: choice } });
  expect(r.status).toBe(200);
  const item = (r.json as LinuxPasswordsResult).results[0]!.users[user]!;
  if (item.ok && item.password) secrets.add(item.password);
  return item;
}
/** The board's hash of [user] is [password]'s. */
function expectPassword(sim: SimAgent, user: LinuxUser, password: string) {
  const hash = sim.accounts!.hashes[user]!;
  secrets.add(hash);
  const [, , rounds, salt] = hash.split("$");
  expect(sha512crypt(password, salt!, Number(rounds!.slice(7)))).toBe(hash);
}
const row = async (id: string, user: LinuxUser = "segapduser") =>
  (await t.ctx.db.query("SELECT * FROM device_linux_users WHERE device_id = $1 AND user_name = $2", [id, user])).rows[0];
const sets = (sim: SimAgent) => sim.received.filter((m) => m["op"] === "linux.passwd.set");
const auditOf = async (id: string) =>
  (await t.ctx.db.query("SELECT action, summary, details, user_id FROM audit_log WHERE target_id = $1 AND action LIKE 'device.linux%' ORDER BY id", [id])).rows as
    { action: string; summary: string; details: any; user_id: string | null }[];

beforeAll(async () => {
  t = await startServer("linuxusers");
  const capture = (level: string) => (o: unknown, msg?: string) => logs.push(`${level} ${JSON.stringify(o, (_k, v) => (v instanceof Error ? `${v.message} ${JSON.stringify(v)}` : v))} ${msg ?? ""}`);
  t.ctx.log = { info: capture("info"), warn: capture("warn"), error: capture("error"), debug: capture("debug") };
  t.cookies["admin"] = (await call("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null)).sid!;
  for (const [u, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    expect((await call("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` })).status).toBe(200);
    t.cookies[u] = (await call("POST", "/api/v1/auth/login", { username: u, password: `long-password-${u}` }, null)).sid!;
  }
});

afterAll(async () => {
  for (const s of sims) s.close();
  await t?.close();
});

describe("a connected Linux board", () => {
  let b: { sim: SimAgent; id: string };

  it("shows its accounts to every user", async () => {
    b = await connected("Pi A");
    for (const who of ["admin", "op", "view"]) {
      const v = (await call("GET", `/api/v1/devices/${b.id}/linux-passwords`, undefined, who)).json.board as LinuxBoardView;
      expect(v).toMatchObject({ deviceName: "Pi A", online: true, support: "yes",
        users: { segapduser: { state: "none", refused: null, request: null }, segapmanaguser: { state: "none" } } });
      expect((await call("GET", API, undefined, who)).json.boards.map((x: LinuxBoardView) => x.deviceId)).toEqual([b.id]);
    }
  });

  it("gets a generated password at once, as a hash of 5,000 rounds", async () => {
    const r = await set(b.id);
    expect(r).toMatchObject({ ok: true, password: expect.stringMatching(/^[0-9a-hjkmnp-tv-z]{4}(-[0-9a-hjkmnp-tv-z]{4}){3}$/) });
    expect(await settled(b.id)).toMatchObject({ state: "set", by: "server", byThisServer: true, request: null });
    expectPassword(b.sim, "segapduser", (r as { password: string }).password);
    expect(b.sim.accounts!.hashes.segapduser).toMatch(/^\$6\$rounds=5000\$/);
    expect(await row(b.id)).toMatchObject({ req_hash: null, req_state: null, req_op: null });
    expect((await auditOf(b.id)).map((a) => [a.action, a.details])).toEqual([
      ["device.linux.password.request", { user: "segapduser", kind: "generated" }],
      ["device.linux.password.set", { user: "segapduser", kind: "generated", ok: true }]]);
    expect((await auditOf(b.id)).every((a) => a.user_id !== null)).toBe(true);
  });

  it("gets a typed password, never answered back, as a hash of 25,000 rounds", async () => {
    expect(await set(b.id, "segapmanaguser", { mode: "typed", password: TYPED })).toEqual({ ok: true, password: null });
    secrets.add(TYPED);
    await settled(b.id, "segapmanaguser");
    expectPassword(b.sim, "segapmanaguser", TYPED);
    expect(b.sim.accounts!.hashes.segapmanaguser).toMatch(/^\$6\$rounds=25000\$/);
  });

  it("refuses what isn't printable ASCII of 10 to 128 characters, without quoting it", async () => {
    for (const password of ["short", "naïve-password", "x".repeat(129)]) {
      const r = await call("POST", API, { deviceIds: [b.id], users: { segapduser: { mode: "typed", password } } });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.json)).not.toContain(password);
    }
    expect((await call("POST", API, { deviceIds: [b.id], users: {} })).status).toBe(400);
    expect((await call("POST", API, { deviceIds: Array.from({ length: 51 }, () => b.id), users: { segapduser: { mode: "generate" } } })).status).toBe(400);
  });

  it("lets only admins set or cancel", async () => {
    for (const who of ["op", "view", null]) {
      const want = who ? 403 : 401;
      expect((await call("POST", API, { deviceIds: [b.id], users: { segapduser: { mode: "generate" } } }, who)).status).toBe(want);
      expect((await call("DELETE", `/api/v1/devices/${b.id}/linux-passwords/segapduser`, undefined, who)).status).toBe(want);
    }
    expect((await call("DELETE", `/api/v1/devices/${b.id}/linux-passwords/segapduser`)).status).toBe(404);
    expect((await call("DELETE", `/api/v1/devices/${b.id}/linux-passwords/root`)).status).toBe(404);
  });

  it("shows a change made on the board, and doesn't undo it", async () => {
    const before = sets(b.sim).length;
    b.sim.changeLinuxPassword("segapduser", "web");
    const v = await until(b.id, (x) => x.users.segapduser.by === "web", "the change");
    expect(v.users.segapduser).toMatchObject({ state: "set", byThisServer: false, request: null });
    await sweepLinuxUsers(t.ctx);
    await sleep(200);
    expect(sets(b.sim)).toHaveLength(before);
    expect((await auditOf(b.id)).at(-1)).toMatchObject({ action: "device.linux.password.local", user_id: null, details: { user: "segapduser", by: "web" } });
  });

  it("is asked nothing while its owner's switch is off, and again once it is on", async () => {
    b.sim.accounts!.refused = "off";
    b.sim.sendLinuxUsers();
    await until(b.id, (v) => v.users.segapduser.refused === "off", "the switch");
    expect(await set(b.id)).toEqual({ ok: false, code: "refused_off", message: "Switched off on the board." });
    expect((await t.ctx.db.query("SELECT caps FROM devices WHERE id = $1", [b.id])).rows[0].caps).not.toContain("linux.passwd");
    b.sim.accounts!.refused = null;
    b.sim.sendLinuxUsers();
    await until(b.id, (v) => v.users.segapduser.refused === null, "the switch back on");
    expect((await set(b.id)).ok).toBe(true);
    expect(await settled(b.id)).toMatchObject({ by: "server", request: null });
  });

  it("says why when it reaches the server without HTTPS or its helper is down, keeping what it said before", async () => {
    for (const [refused, message] of [["http", /without HTTPS/], ["helper", /helper isn't running/]] as const) {
      b.sim.accounts!.refused = refused;
      b.sim.sendLinuxUsers();
      expect((await until(b.id, (v) => v.users.segapduser.refused === refused, refused)).users.segapduser).toMatchObject({ state: "set", by: "server" });
      expect(await set(b.id)).toMatchObject({ ok: false, code: `refused_${refused}`, message: expect.stringMatching(message) });
    }
    b.sim.accounts!.refused = null;
    b.sim.sendLinuxUsers();
    await until(b.id, (v) => v.users.segapduser.refused === null, "back");
  });
});

describe("a board that is offline", () => {
  let b: { sim: SimAgent; id: string };
  beforeAll(async () => {
    b = await connected("Pi B");
  });

  it("gets the password when it connects; until then only its encrypted hash is kept, for 7 days", async () => {
    await gone(b);
    const r = await set(b.id);
    const v = await until(b.id, (x) => x.users.segapduser.request?.state === "waiting", "waiting");
    const q = v.users.segapduser.request!;
    expect(q).toMatchObject({ kind: "generated", by: "root", error: null });
    expect(Date.parse(q.expiresAt) - Date.parse(q.at)).toBe(7 * 86_400_000);
    const stored = (await row(b.id)).req_hash as string;
    expect(stored).toMatch(/^v1:/);
    secrets.add(decrypt(t.ctx.ring, stored));
    await b.sim.connect();
    expect(await settled(b.id)).toMatchObject({ byThisServer: true, request: null });
    expectPassword(b.sim, "segapduser", (r as { password: string }).password);
  });

  it("gets nothing that was cancelled", async () => {
    await gone(b);
    const before = sets(b.sim).length;
    await set(b.id);
    await until(b.id, (x) => x.users.segapduser.request?.state === "waiting", "waiting");
    expect((await call("DELETE", `/api/v1/devices/${b.id}/linux-passwords/segapduser`)).status).toBe(200);
    expect(await row(b.id)).toMatchObject({ req_state: null, req_hash: null });
    await b.sim.connect();
    await until(b.id, (v) => v.online, "online");
    await sweepLinuxUsers(t.ctx);
    await sleep(200);
    expect(sets(b.sim)).toHaveLength(before);
    expect((await auditOf(b.id)).at(-1)!.action).toBe("device.linux.password.cancel");
  });

  it("gets nothing that was overtaken by a change on the board, and the admin is told", async () => {
    await gone(b);
    await set(b.id);
    await until(b.id, (x) => x.users.segapduser.request?.state === "waiting", "waiting");
    b.sim.accounts!.change("segapduser", "board");
    const before = sets(b.sim).length;
    await b.sim.connect();
    expect(await settled(b.id)).toMatchObject({ by: "board", request: { state: "failed", error: "changed" } });
    expect(sets(b.sim)).toHaveLength(before);
    expect((await row(b.id)).req_hash).toBeNull();
    // set again, by an admin
    expect((await set(b.id)).ok).toBe(true);
    expect(await settled(b.id)).toMatchObject({ byThisServer: true, request: null });
  });

  it("gets nothing from before it was installed anew, though the change number matches again", async () => {
    const n = b.sim.accounts!.accounts.segapduser.n;
    await gone(b);
    await set(b.id);
    await until(b.id, (x) => x.users.segapduser.request?.state === "waiting", "waiting");
    b.sim.accounts!.record = "0".repeat(32);
    Object.assign(b.sim.accounts!.accounts.segapduser, { n, by: "board", op: null });
    await b.sim.connect();
    expect((await settled(b.id)).request).toMatchObject({ state: "failed", error: "changed" });
  });

  it("gets nothing after 7 days; the hash is erased", async () => {
    await gone(b);
    await set(b.id);
    await until(b.id, (x) => x.users.segapduser.request?.state === "waiting", "waiting");
    t.ctx.now = () => new Date(Date.now() + 7 * 86_400_000 + 1000);
    try {
      await sweepLinuxUsers(t.ctx);
    } finally {
      t.ctx.now = undefined;
    }
    expect(await row(b.id)).toMatchObject({ req_state: "failed", req_error: "expired", req_hash: null });
    expect((await auditOf(b.id)).at(-1)).toMatchObject({ action: "device.linux.password.failed", details: { error: "expired", ok: false } });
    // dismissed
    expect((await call("DELETE", `/api/v1/devices/${b.id}/linux-passwords/segapduser`)).status).toBe(200);
    expect((await view(b.id))!.users.segapduser.request).toBeNull();
  });

  it("tells a request whose hash a restart lost, and one the secret key no longer opens", async () => {
    await t.ctx.db.query("UPDATE device_linux_users SET req_state = 'preparing', req_op = gen_random_uuid(), req_error = NULL WHERE device_id = $1 AND user_name = 'segapduser'", [b.id]);
    await sweepLinuxUsers(t.ctx);
    expect((await view(b.id))!.users.segapduser.request).toMatchObject({ state: "failed", error: "restart" });
    await set(b.id);
    await until(b.id, (x) => x.users.segapduser.request?.state === "waiting", "waiting");
    const other = { current: { id: "other", key: Buffer.alloc(32, 7) }, old: [] };
    await t.ctx.db.query("UPDATE device_linux_users SET req_hash = $2 WHERE device_id = $1 AND user_name = 'segapduser'", [b.id, encrypt(other, "x")]);
    await b.sim.connect();
    expect((await settled(b.id)).request).toMatchObject({ state: "failed", error: "key" });
  });
});

describe("answers that get lost, and refusals", () => {
  let b: { sim: SimAgent; id: string };
  beforeAll(async () => {
    b = await connected("Pi C");
  });

  it("knows after a lost answer that the board has the password, and doesn't send it twice", async () => {
    b.sim.loseLinuxAnswer = true;
    const r = await set(b.id);
    await waitFor(() => b.sim.accounts!.hashes.segapduser, "the board set it");
    await waitFor(async () => !(await view(b.id))!.online, "the board offline");
    expect((await view(b.id))!.users.segapduser.request).toMatchObject({ state: "waiting" });
    b.sim.loseLinuxAnswer = false;
    const before = sets(b.sim).length;
    await b.sim.connect();
    expect(await settled(b.id)).toMatchObject({ byThisServer: true, request: null });
    expect(sets(b.sim)).toHaveLength(before);
    expectPassword(b.sim, "segapduser", (r as { password: string }).password);
  });

  it("replaces a request whose answer was lost by a newer one, though the board had the first", async () => {
    b.sim.loseLinuxAnswer = true;
    await set(b.id);
    await waitFor(async () => !(await view(b.id))!.online, "the board offline");
    b.sim.loseLinuxAnswer = false;
    const r = await set(b.id);
    await until(b.id, (x) => x.users.segapduser.request?.state === "waiting", "waiting");
    await b.sim.connect();
    expect(await settled(b.id)).toMatchObject({ byThisServer: true, request: null });
    expectPassword(b.sim, "segapduser", (r as { password: string }).password);
  });

  it("replaces a request that timed out by a newer one, though the board carried out the first later", async () => {
    let first = true;
    b.sim.opHook = (op, args) => {
      if (op !== "linux.passwd.set" || !first) return null;
      first = false;
      b.sim.accounts!.set(args as never);
      return { err: { code: "timeout", message: "No result within 30000 ms" } };
    };
    await set(b.id);
    await waitFor(() => !first, "the first carried out");
    // its answer is dealt with: only then is a new request taken
    const r = await waitFor(async () => {
      const x = await set(b.id);
      return x.ok ? x : null;
    }, "the second taken");
    await waitFor(async () => (await row(b.id)).req_n === b.sim.accounts!.report().segapduser.n, "the second moved to the new number");
    expect((await view(b.id))!.users.segapduser.request).toMatchObject({ state: "waiting" });
    b.sim.opHook = null;
    await sweepLinuxUsers(t.ctx);
    expect(await settled(b.id)).toMatchObject({ byThisServer: true, request: null });
    expectPassword(b.sim, "segapduser", (r as { password: string }).password);
  });

  it("sends again after an answer that said nothing for good, and ends one the board refuses", async () => {
    b.sim.opHook = (op) => (op === "linux.passwd.set" ? { err: { code: "unavailable", message: "busy" } } : null);
    await set(b.id);
    await waitFor(async () => (await row(b.id)).req_sent_at, "sent");
    await sleep(200);
    expect((await view(b.id))!.users.segapduser.request).toMatchObject({ state: "waiting" });
    b.sim.opHook = null;
    await sweepLinuxUsers(t.ctx);
    expect(await settled(b.id)).toMatchObject({ byThisServer: true, request: null });
    // a board that quotes the hash in its refusal: the message is kept nowhere
    b.sim.opHook = (op, args) => (op === "linux.passwd.set" ? { err: { code: "failed", message: `chpasswd: ${String(args["hash"])}` } } : null);
    await set(b.id);
    expect((await settled(b.id)).request).toMatchObject({ state: "failed", error: "board" });
    secrets.add(String((sets(b.sim).at(-1)!["args"] as { hash: string }).hash));
    b.sim.opHook = null;
  });

  it("takes the next request at the moment one is settled, but none while one is being sent", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await set(b.id)).ok).toBe(true);
      await waitFor(async () => (await row(b.id)).req_state === null, "settled");
    }
    b.sim.deaf = true;
    expect((await set(b.id)).ok).toBe(true);
    await waitFor(async () => (await row(b.id)).req_sent_at, "being sent");
    expect(await set(b.id)).toMatchObject({ ok: false, code: "busy" });
    expect((await call("DELETE", `/api/v1/devices/${b.id}/linux-passwords/segapduser`)).status).toBe(409);
    b.sim.deaf = false;
    await gone(b);
    await b.sim.connect();
    expect(await settled(b.id)).toMatchObject({ byThisServer: true, request: null });
  });

  it("takes the board's word when its password changed in the same moment", async () => {
    b.sim.opHook = (op) => {
      if (op === "linux.passwd.set") b.sim.accounts!.change("segapduser", "console");
      return null;
    };
    await set(b.id);
    expect(await settled(b.id)).toMatchObject({ by: "console", request: { state: "failed", error: "changed" } });
    b.sim.opHook = null;
  });
});

describe("reports out of order", () => {
  it("an event sent before the answer to a request doesn't undo what the answer said", async () => {
    const b = await connected("Pi order");
    const a = b.sim.accounts!;
    // while the server waits for the answer, the board reports a change of the other account, as it stood before the request
    b.sim.opHook = (op) => {
      if (op !== "linux.passwd.set") return null;
      a.change("segapmanaguser", "board");
      b.sim.sendLinuxUsers();
      return null;
    };
    await set(b.id);
    await until(b.id, (v) => v.users.segapmanaguser.by === "board", "the other account's change");
    b.sim.opHook = null;
    await sleep(300);
    expect((await view(b.id))!.users.segapduser).toMatchObject({ state: "set", by: "server", byThisServer: true, byUser: "root", request: null });
    expect((await auditOf(b.id)).filter((x) => x.action === "device.linux.password.local").map((x) => x.details.user)).toEqual(["segapmanaguser"]);
    // the server knows the board's state: the next one is taken
    expect((await set(b.id)).ok).toBe(true);
    expect(await settled(b.id)).toMatchObject({ byThisServer: true, request: null });
  });

  it("a lower change number at hello is the truth: the board was written back from an image", async () => {
    const b = await connected("Pi image");
    const image = { ...b.sim.accounts!.accounts.segapduser };
    await set(b.id);
    await settled(b.id);
    await gone(b);
    b.sim.accounts!.accounts.segapduser = image;
    await b.sim.connect();
    await until(b.id, (v) => v.users.segapduser.state === "none", "the image's state");
    expect((await set(b.id)).ok).toBe(true);
    expect(await settled(b.id)).toMatchObject({ byThisServer: true, request: null });
  });
});

describe("a board whose helper is down when it first connects", () => {
  it("says so, not that it needs a newer SegAP; one that stops reporting keeps no old reason", async () => {
    const b = await board("Pi helper");
    b.sim.accounts!.refused = "helper";
    await b.sim.connect();
    const v = await until(b.id, (x) => x.users.segapduser.refused === "helper", "the reason");
    expect(v).toMatchObject({ support: "yes", users: { segapduser: { state: null } } });
    expect(await set(b.id)).toEqual({ ok: false, code: "refused_helper", message: "SegAP's helper isn't running on the board." });
    // an older SegAP installed
    await gone(b);
    b.sim.accounts = null;
    await b.sim.connect();
    expect(await until(b.id, (x) => x.support === "old", "old")).toMatchObject({ users: { segapduser: { state: null, refused: null } } });
    expect(await set(b.id)).toMatchObject({ ok: false, code: "old" });
  });
});

describe("two admins", () => {
  it("one request replaces the other's: the audit log and the board's page say whose password it is", async () => {
    expect((await call("POST", "/api/v1/users", { username: "anna", displayName: "Anna", role: "admin", password: "long-password-anna" })).status).toBe(200);
    t.cookies["anna"] = (await call("POST", "/api/v1/auth/login", { username: "anna", password: "long-password-anna" }, null)).sid!;
    const b = await connected("Pi two admins");
    await gone(b);
    await set(b.id);
    await until(b.id, (v) => v.users.segapduser.request?.state === "waiting", "waiting");
    const r = await call("POST", API, { deviceIds: [b.id], users: { segapduser: { mode: "generate" } } }, "anna");
    const pw = r.json.results[0].users.segapduser.password as string;
    secrets.add(pw);
    expect((await auditOf(b.id)).at(-1)).toMatchObject({ details: { user: "segapduser", kind: "generated", replaces: "root" },
      summary: "Pi two admins: a new password for segapduser (generated), instead of the one root asked for before" });
    await b.sim.connect();
    expect(await settled(b.id)).toMatchObject({ byThisServer: true, byUser: "anna" });
    expectPassword(b.sim, "segapduser", pw);
    b.sim.changeLinuxPassword("segapduser", "web");
    expect((await until(b.id, (v) => v.users.segapduser.by === "web", "the change")).users.segapduser.byUser).toBeNull();
  });
});

describe("several boards", () => {
  it("answers at once with a password per board and account, and refuses only the boards that can't", async () => {
    const boards = [await connected("Pi D"), await connected("Pi E", { linux: true })];
    const phone = await board("A phone", { platform: "android", linux: false }, (await call("POST", "/api/v1/enrollments", {})).json.code);
    const r = await call("POST", API, { deviceIds: [...boards.map((x) => x.id), phone.id], users: { segapduser: { mode: "generate" }, segapmanaguser: { mode: "generate" } } });
    const res = (r.json as LinuxPasswordsResult).results;
    const made = res.flatMap((x) => Object.values(x.users)).flatMap((x) => (x.ok && x.password ? [x.password] : []));
    made.forEach((p) => secrets.add(p));
    expect(new Set(made).size).toBe(3);
    expect(res[1]!.users.segapmanaguser).toEqual({ ok: false, code: "missing", message: "This board doesn't run the management server." });
    expect(res[2]!.users.segapduser).toMatchObject({ ok: false, code: "not_linux" });
    for (const [i, b] of boards.entries()) {
      await settled(b.id);
      expectPassword(b.sim, "segapduser", (res[i]!.users.segapduser as { password: string }).password);
    }
  });
});

describe("a request for several boards", () => {
  it("keeps the other boards' passwords in its answer when the database fails for one, and sends them", async () => {
    const [good, bad] = [await connected("Pi good"), await connected("Pi bad")];
    await t.ctx.db.query(`CREATE FUNCTION made_up_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'made-up failure'; END $$`);
    await t.ctx.db.query(`CREATE TRIGGER made_up BEFORE UPDATE ON device_linux_users FOR EACH ROW WHEN (NEW.req_state = 'preparing' AND NEW.device_id = '${bad.id}') EXECUTE FUNCTION made_up_failure()`);
    try {
      const r = await call("POST", API, { deviceIds: [good.id, bad.id], users: { segapduser: { mode: "generate" } } });
      expect(r.status).toBe(200);
      const [a, b] = (r.json as LinuxPasswordsResult).results;
      const pw = (a!.users.segapduser as { password: string }).password;
      secrets.add(pw);
      expect(b!.users.segapduser).toEqual({ ok: false, code: "server", message: "The server could not prepare it. Try again." });
      expect(await settled(good.id)).toMatchObject({ byThisServer: true, request: null });
      expectPassword(good.sim, "segapduser", pw);
      expect((await view(bad.id))!.users.segapduser.request).toBeNull();
    } finally {
      await t.ctx.db.query("DROP TRIGGER made_up ON device_linux_users");
      await t.ctx.db.query("DROP FUNCTION made_up_failure");
    }
    expect((await set(bad.id)).ok).toBe(true);
    expect(await settled(bad.id)).toMatchObject({ byThisServer: true });
  });

  it("takes an id in capitals as the same board, sends at once, and cancels by it", async () => {
    const b = await connected("Pi capitals");
    const r = await call("POST", API, { deviceIds: [b.id, b.id.toUpperCase()], users: { segapduser: { mode: "generate" } } });
    const res = (r.json as LinuxPasswordsResult).results;
    expect(res.map((x) => x.deviceId)).toEqual([b.id]);
    const pw = (res[0]!.users.segapduser as { password: string }).password;
    secrets.add(pw);
    expect(await settled(b.id)).toMatchObject({ byThisServer: true });
    expectPassword(b.sim, "segapduser", pw);
    await gone(b);
    await set(b.id.toUpperCase());
    await until(b.id, (v) => v.users.segapduser.request?.state === "waiting", "waiting");
    expect((await call("DELETE", `/api/v1/devices/${b.id.toUpperCase()}/linux-passwords/segapduser`)).status).toBe(200);
    expect((await view(b.id))!.users.segapduser.request).toBeNull();
  });
});

describe("passwords chosen with an enrollment code", () => {
  const code = (linuxUsers: unknown, kind = "router") => call("POST", "/api/v1/enrollments", { kind, name: "Pi new", linuxUsers });

  it("are generated or typed (14 characters at least), for a router or Linux board only, and never in the code or link", async () => {
    expect((await code({ segapduser: { mode: "typed", password: "thirteen-char" } })).json.error.message).toMatch(/At least 14 characters/);
    expect((await code({ segapduser: { mode: "generate" } }, "device")).status).toBe(400);
    const r = await code({ segapduser: { mode: "generate" }, segapmanaguser: { mode: "typed", password: TYPED } });
    const pw = r.json.linuxPasswords.segapduser as string;
    secrets.add(pw);
    expect(Object.keys(r.json.linuxPasswords)).toEqual(["segapduser"]);
    expect(r.json.link).not.toContain(pw);
    const e = (await t.ctx.db.query("SELECT linux_users FROM enrollments WHERE id = $1", [r.json.enrollment.id])).rows[0].linux_users;
    expect(e.segapduser).toEqual({ hash: expect.stringMatching(/^v1:/), kind: "generated" });
    secrets.add(decrypt(t.ctx.ring, e.segapduser.hash));

    // the installer had set one: the admin's choice replaces it
    const b = await board("", {}, r.json.code);
    b.sim.accounts!.change("segapduser", "board");
    expect((await t.ctx.db.query("SELECT linux_users FROM enrollments WHERE id = $1", [r.json.enrollment.id])).rows[0].linux_users).toBeNull();
    expect(await view(b.id)).toMatchObject({ support: "new", users: { segapduser: { state: null, request: { state: "waiting" } } } });
    await b.sim.connect();
    expect(await settled(b.id)).toMatchObject({ byThisServer: true });
    await settled(b.id, "segapmanaguser");
    expectPassword(b.sim, "segapduser", pw);
    expectPassword(b.sim, "segapmanaguser", TYPED);
  });

  it("after a restored backup from before the first connection, DESIGN.md's statements keep the board's newer password", async () => {
    const r = await code({ segapduser: { mode: "generate" } });
    secrets.add(r.json.linuxPasswords.segapduser);
    const b = await board("", {}, r.json.code);
    const backup = await row(b.id);
    await b.sim.connect();
    await settled(b.id);
    b.sim.changeLinuxPassword("segapduser", "board");
    await until(b.id, (v) => v.users.segapduser.by === "board", "the owner's change");
    await gone(b);
    const before = sets(b.sim).length;
    // the server's row as the backup had it
    await t.ctx.db.query("DELETE FROM device_linux_users WHERE device_id = $1", [b.id]);
    await t.ctx.db.query("INSERT INTO device_linux_users SELECT * FROM jsonb_populate_record(NULL::device_linux_users, $1)", [JSON.stringify(backup)]);
    const design = await readFile(new URL("../../DESIGN.md", import.meta.url), "utf8");
    const sql = /\*\*After restoring a backup[^]*?```sql\n([^]*?)```/.exec(design)![1]!;
    await t.ctx.db.query(sql);
    await b.sim.connect();
    expect((await until(b.id, (v) => v.support === "yes" && v.online, "its report")).users.segapduser).toMatchObject({ by: "board", request: null });
    await sleep(200);
    expect(sets(b.sim)).toHaveLength(before);
  });

  it("are not sent for an account the board doesn't have, nor to a router; a phone's are dropped", async () => {
    const both = { segapduser: { mode: "generate" }, segapmanaguser: { mode: "generate" } };
    const mint = async () => {
      const r = await code(both);
      Object.values(r.json.linuxPasswords as Record<string, string>).forEach((p) => secrets.add(p));
      return r.json.code as string;
    };
    const small = await board("Pi small", { linux: true }, await mint());
    await small.sim.connect();
    expect((await settled(small.id, "segapmanaguser")).request).toMatchObject({ state: "failed", error: "missing" });
    expect(await settled(small.id)).toMatchObject({ byThisServer: true });

    const router = await board("A router", { linux: false }, await mint());
    await router.sim.connect();
    expect((await settled(router.id)).request).toMatchObject({ state: "failed", error: "not_linux" });
    expect(sets(router.sim)).toHaveLength(0);
    for (const u of ["segapduser", "segapmanaguser"]) await call("DELETE", `/api/v1/devices/${router.id}/linux-passwords/${u}`);
    expect(await view(router.id)).toBeNull();

    const phone = await board("Another phone", { platform: "android", linux: false }, await mint());
    await phone.sim.connect();
    expect((await t.ctx.db.query("SELECT 1 FROM device_linux_users WHERE device_id = $1", [phone.id])).rows).toHaveLength(0);
    expect(sets(phone.sim)).toHaveLength(0);
  });

  it("wait for a board with an older SegAP, and are erased when the code expires unused", async () => {
    const r = await code({ segapduser: { mode: "generate" } });
    secrets.add(r.json.linuxPasswords.segapduser);
    const b = await board("Pi old", {}, r.json.code);
    const accounts = b.sim.accounts;
    b.sim.accounts = null;
    await b.sim.connect();
    expect(await until(b.id, (v) => v.support === "old", "old")).toMatchObject({ users: { segapduser: { request: { state: "waiting" } } } });
    expect(await set(b.id)).toMatchObject({ ok: false, code: "old", message: "Needs a newer SegAP on the board." });
    expect(sets(b.sim)).toHaveLength(0);
    await gone(b);
    b.sim.accounts = accounts;
    await b.sim.connect();
    expect(await settled(b.id)).toMatchObject({ byThisServer: true });

    const unused = await code({ segapduser: { mode: "generate" } });
    secrets.add(unused.json.linuxPasswords.segapduser);
    await t.ctx.db.query("UPDATE enrollments SET expires_at = now() - interval '1 minute' WHERE id = $1", [unused.json.enrollment.id]);
    await sweepLinuxUsers(t.ctx);
    expect((await t.ctx.db.query("SELECT 1 FROM enrollments WHERE linux_users IS NOT NULL")).rows).toHaveLength(0);
  });
});

describe("everything else", () => {
  it("leaves nothing of a removed board", async () => {
    const b = await connected("Pi gone");
    await gone(b);
    await set(b.id);
    expect((await call("DELETE", `/api/v1/devices/${b.id}`)).status).toBe(200);
    expect(await row(b.id)).toBeUndefined();
    expect((await call("GET", `/api/v1/devices/${b.id}/linux-passwords`)).status).toBe(404);
    expect((await call("GET", API)).json.boards.map((x: LinuxBoardView) => x.deviceName)).not.toContain("Pi gone");
  });

  it("migrates a database in use without changing its rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "segap-mig-"));
    for (const f of (await readdir(MIGRATIONS)).filter((n) => n < "021")) await copyFile(join(MIGRATIONS, f), join(dir, f));
    const tdb = await createTestDb("linuxmig", dir);
    try {
      await tdb.db.query("INSERT INTO devices (name, platform, caps) VALUES ('A phone', 'android', '{config}'), ('A router', 'openwrt', '{config,openwrt}')");
      await tdb.db.query("INSERT INTO enrollments (code_hash, name, expires_at, kind) VALUES ('\\x01', 'open', now() + interval '1 hour', 'router')");
      const rows = async (table: string) => (await tdb.db.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
      const before = { devices: await rows("devices"), enrollments: await rows("enrollments") };
      await copyFile(join(MIGRATIONS, "021_linux_users.sql"), join(dir, "021_linux_users.sql"));
      expect(await migrate(tdb.db, dir)).toEqual(["021_linux_users.sql"]);
      expect(await rows("devices")).toEqual(before.devices);
      expect(await rows("enrollments")).toEqual(before.enrollments.map((e) => ({ ...e, linux_users: null })));
      // a hash can't be stored for a request that doesn't wait for its board
      await expect(tdb.db.query("INSERT INTO device_linux_users (device_id, user_name, req_hash) SELECT id, 'segapduser', 'v1:x' FROM devices LIMIT 1")).rejects.toThrow(/check constraint/);
    } finally {
      await tdb.drop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gives a database that has the ESP32 devices' migrations (022, 023) already the same schema as a new one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "segap-mig-"));
    for (const f of (await readdir(MIGRATIONS)).filter((n) => n < "024" && !n.startsWith("021"))) await copyFile(join(MIGRATIONS, f), join(dir, f));
    const live = await createTestDb("live", dir);
    const fresh = await createTestDb("fresh");
    try {
      await live.db.query("INSERT INTO devices (name, platform, caps, board_logins) VALUES ('A phone', 'android', '{config}', false), ('A P4', 'openwrt', '{config,esp32}', true)");
      await live.db.query("INSERT INTO enrollments (code_hash, name, expires_at, kind) VALUES ('\\x01', 'open', now() + interval '1 hour', 'router')");
      const devices = async () => (await live.db.query("SELECT * FROM devices ORDER BY id")).rows;
      const before = await devices();
      expect(await migrate(live.db, MIGRATIONS)).toContain("021_linux_users.sql");
      expect(await devices()).toEqual(before);
      expect((await live.db.query("SELECT linux_users FROM enrollments")).rows).toEqual([{ linux_users: null }]);
      expect(await migrate(live.db, MIGRATIONS)).toEqual([]);
      // everything of ours: columns (whatever their order), constraints, indexes, views, functions, triggers, migrations
      const schema = async (db: typeof live.db) => (await db.query(`
        SELECT format('column %s.%s %s %s %s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)) AS x
          FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm') AND a.attnum > 0 AND NOT a.attisdropped
        UNION ALL SELECT format('constraint %s.%s %s', conrelid::regclass, conname, pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conrelid <> 0
        UNION ALL SELECT format('index %s', indexdef) FROM pg_indexes WHERE schemaname = 'public'
        UNION ALL SELECT format('view %s %s', viewname, definition) FROM pg_views WHERE schemaname = 'public'
        UNION ALL SELECT format('trigger %s %s', tgrelid::regclass, tgname) FROM pg_trigger JOIN pg_class c ON c.oid = tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT tgisinternal
        UNION ALL SELECT format('function %s %s', p.oid::regprocedure, md5(p.prosrc)) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
        UNION ALL SELECT format('migration %s', name) FROM schema_migrations
        ORDER BY 1`)).rows.map((r) => r.x as string);
      const want = await schema(fresh.db);
      expect(want).toContain("column device_linux_users.req_hash text f ");
      expect(await schema(live.db)).toEqual(want);
    } finally {
      await live.drop();
      await fresh.drop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("connects a board whose report can't be read", async () => {
    const b = await board("Pi odd");
    b.sim.helloHook = (h) => ({ ...h, linuxUsers: { record: 7, segapduser: "?" } });
    await b.sim.connect();
    expect(await until(b.id, (v) => v.online, "online")).toMatchObject({ support: "old" });
  });

  it("never let a password or hash out, except each generated one in the answer that made it", async () => {
    await sleep(300);
    expect(secrets.size).toBeGreaterThan(15);
    const dump: string[] = [];
    for (const table of ["audit_log", "device_linux_users", "enrollments", "devices"]) {
      dump.push(JSON.stringify((await t.ctx.db.query(`SELECT * FROM ${table}`)).rows));
    }
    const makes = (what: string) => what === `POST ${API}` || what === "POST /api/v1/enrollments";
    for (const s of secrets) {
      const needle = JSON.stringify(s).slice(1, -1);
      expect(dump.some((x) => x.includes(needle))).toBe(false);
      expect(logs.some((x) => x.includes(needle))).toBe(false);
      const seen = answers.filter((a) => a.text.includes(needle));
      expect(seen.length).toBeLessThanOrEqual(1);
      expect(seen.every((a) => makes(a.what))).toBe(true);
      if (s === TYPED || s.startsWith("$6$")) expect(seen).toHaveLength(0);
    }
    // nor any hash the test didn't know of
    for (const x of [...dump, ...logs, ...answers.map((a) => a.text)]) expect(x).not.toContain("$6$");
  });

  it("answers that hold a password are never cached", async () => {
    const res = await fetch(`${t.base}${API}`, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "segap-ui", cookie: `segap_sid=${t.cookies["admin"]}` },
      body: JSON.stringify({ deviceIds: ["00000000-0000-4000-8000-000000000000"], users: { segapduser: { mode: "generate" } } }) });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
