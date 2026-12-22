/*
 * Live socket, sessions, auth, app hooks and robustness, end to end (harness.ts: real database, HTTP and
 * WebSockets, the simulated phone).
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { createSession } from "../src/auth.js";
import { openSocket, sleep, startServer, waitFor, type OpenSocket, type TestServer } from "./harness.js";

let t: TestServer;
const sims: SimAgent[] = [];

beforeAll(async () => {
  t = await startServer("sec");
});

afterAll(async () => {
  for (const s of sims) s.close();
  await t?.close();
});

const liveUrl = () => t.base.replace("http", "ws") + "/api/v1/live";
const agentUrl = () => t.base.replace("http", "ws") + "/agent/v1/ws";
const openLive = (who: string, origin: string | null = t.ctx.cfg.publicUrl) =>
  openSocket(liveUrl(), { cookie: `segap_sid=${t.cookies[who]}`, ...(origin ? { origin } : {}) });

/** A new session of [username] as cookie [name] (as a login makes; the login route allows 10 a minute). */
async function login(name: string, username: string) {
  const u = await t.ctx.db.query("SELECT id FROM users WHERE username = $1", [username]);
  t.cookies[name] = await createSession(t.ctx.db, u.rows[0].id, 1, "127.0.0.1", "test");
}

async function createUser(username: string, role: "admin" | "operator" | "viewer", by = "admin") {
  const r = await t.api("POST", "/api/v1/users", { username, displayName: username, role, password: `long-password-${username}` }, by);
  expect(r.status).toBe(200);
  await login(username, username);
  return r.json.user.id as string;
}

async function enrollSim(name: string): Promise<SimAgent> {
  const e = await t.api("POST", "/api/v1/enrollments", { name });
  expect(e.status).toBe(200);
  const sim = new SimAgent({ server: t.base, intervalS: 1 });
  sims.push(sim);
  await sim.enroll(e.json.code);
  return sim;
}

/** Still served: the process did not die. */
async function alive() {
  expect((await fetch(`${t.base}/healthz`)).status).toBe(200);
}

const ids: Record<string, string> = {};

describe("live socket, sessions and auth", () => {
  it("sets up users", async () => {
    const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
    expect(ok.status).toBe(200);
    t.cookies["admin"] = ok.sid!;
    ids["root"] = ok.json.user.id;
    for (const [u, role] of [["adm2", "admin"], ["adm3", "admin"], ["view", "viewer"], ["op", "operator"]] as const) ids[u] = await createUser(u, role);
  });

  it("opens the live socket only from the server's own origin, with permessage-deflate", async () => {
    await expect(openLive("view", null)).rejects.toThrow("403");
    await expect(openLive("view", "https://evil.example.ts.net")).rejects.toThrow("403");
    await expect(openLive("view", "null")).rejects.toThrow("403");
    const own = await openLive("view");
    expect(own.ws.extensions).toContain("permessage-deflate");
    own.ws.close();
    // development (MGMT_ALLOW_SOURCES=any): the Vite dev server's origin
    const dev = await openLive("view", "http://localhost:5173");
    dev.ws.close();
    // the origin is checked before the session
    await expect(openSocket(liveUrl(), { origin: "https://evil.example.ts.net" })).rejects.toThrow("403");
    await expect(openSocket(liveUrl(), { origin: t.ctx.cfg.publicUrl })).rejects.toThrow("401");
  });

  it("refuses a browser origin on the agent socket and offers permessage-deflate to phones", async () => {
    const sim = await enrollSim("Phone A");
    await expect(openSocket(agentUrl(), { authorization: `Bearer ${sim.opts.token}`, origin: "https://evil.example.ts.net" })).rejects.toThrow("403");
    await sim.connect();
    expect(sim.ws!.extensions).toContain("permessage-deflate");
    ids["phoneA"] = sim.opts.deviceId!;
  });

  it("ignores bad live frames instead of crashing, and keeps watching what was asked last", async () => {
    const l = await openLive("view");
    for (const f of ["null", "1", '"x"', "[]", "{bad json", '{"watch":{"nodeId":"------------------------------------"}}',
      '{"watch":{"nodeId":"000000000000000000000000000000000000"}}', '{"watch":{"deviceId":"zzz"}}', '{"watch":[1]}']) {
      l.ws.send(f);
    }
    await sleep(300);
    await alive();
    expect(l.ws.readyState).toBe(WebSocket.OPEN);
    // a node lookup then a device: the device wins, and closing releases it
    l.ws.send(JSON.stringify({ watch: { nodeId: randomUUID() } }));
    l.ws.send(JSON.stringify({ watch: { deviceId: ids["phoneA"] } }));
    await waitFor(() => t.ctx.agents.isWatched(ids["phoneA"]!), "watched");
    // an unknown device is not watched
    l.ws.send(JSON.stringify({ watch: { deviceId: randomUUID() } }));
    await waitFor(() => !t.ctx.agents.isWatched(ids["phoneA"]!), "released");
    l.ws.send(JSON.stringify({ watch: { deviceId: ids["phoneA"] } }));
    await waitFor(() => t.ctx.agents.isWatched(ids["phoneA"]!), "watched again");
    l.ws.close();
    await waitFor(() => !t.ctx.agents.isWatched(ids["phoneA"]!), "released on close");
  });

  it("survives a phone config that breaks the device summary while a UI is connected", async () => {
    const l = await openLive("view");
    const sim = sims[0]!;
    const id = sim.opts.deviceId!;
    const before = (await t.ctx.db.query("SELECT count(*)::int AS n FROM device_configs WHERE device_id = $1", [id])).rows[0].n;
    sim.send({ t: "evt", kind: "config.changed", data: { rev: "broken-rev", config: { profiles: {} } } });
    sim.send({ t: "evt", kind: "config.changed", data: { rev: "broken-rev-2", config: { groups: "x", profiles: [1] } } });
    await sleep(500);
    await alive();
    // not stored, so every user still gets the phone's summary
    expect((await t.ctx.db.query("SELECT count(*)::int AS n FROM device_configs WHERE device_id = $1", [id])).rows[0].n).toBe(before);
    expect((await t.api("GET", "/api/v1/devices", undefined, "view")).status).toBe(200);
    expect((await t.api("GET", `/api/v1/devices/${id}`, undefined, "view")).status).toBe(200);
    // a bad row stored before this check (an older server) does not break them either
    await t.ctx.db.query("INSERT INTO device_configs (device_id, rev, rev_id, config, source) VALUES ($1, 'old-bad', 'old-bad', $2, 'device')",
      [id, JSON.stringify({ profiles: { p1: { name: "x" } }, groups: "nope" })]);
    expect((await t.api("GET", "/api/v1/devices", undefined, "view")).status).toBe(200);
    const detail = await t.api("GET", `/api/v1/devices/${id}`, undefined, "view");
    expect(detail.status).toBe(200);
    expect(detail.json.telemetry.phone.groupNames).toEqual({});
    const good = { groups: [{ id: "g1", name: "Home" }, 7], profiles: [{ id: "p1", name: "Default" }, "junk"] };
    await t.ctx.db.query("INSERT INTO device_configs (device_id, rev, rev_id, config, source) VALUES ($1, 'old-mixed', 'old-mixed', $2, 'device')",
      [id, JSON.stringify(good)]);
    expect((await t.api("GET", `/api/v1/devices/${id}`, undefined, "view")).json.telemetry.phone.groupNames).toEqual({ g1: "Home" });
    await t.ctx.db.query("DELETE FROM device_configs WHERE device_id = $1 AND rev IN ('old-bad', 'old-mixed')", [id]);
    l.ws.close();
  });

  it("closes the live sockets of a session that logs out, and only those", async () => {
    await login("v1", "view");
    await login("v2", "view");
    const a = await openLive("v1");
    const b = await openLive("v2");
    expect((await t.api("POST", "/api/v1/auth/logout", undefined, "v1")).status).toBe(200);
    expect(await a.closed).toBe(4401);
    await sleep(200);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
    b.ws.close();
  });

  it("a password change closes the user's other sessions' sockets but not the current one", async () => {
    await login("v3", "view");
    await login("v4", "view");
    const other = await openLive("v3");
    const mine = await openLive("v4");
    const r = await t.api("POST", "/api/v1/auth/password", { current: "long-password-view", password: "long-password-view2" }, "v4");
    expect(r.status).toBe(200);
    expect(await other.closed).toBe(4401);
    await sleep(200);
    expect(mine.ws.readyState).toBe(WebSocket.OPEN);
    mine.ws.close();
    t.cookies["view"] = t.cookies["v4"]!;
  });

  it("disabling, an admin password reset and deleting a user close their live sockets", async () => {
    const s1 = await openLive("view");
    expect((await t.api("PATCH", `/api/v1/users/${ids["view"]}`, { password: "long-password-view3" })).status).toBe(200);
    expect(await s1.closed).toBe(4401);
    await login("view", "view");
    const s2 = await openLive("view");
    expect((await t.api("PATCH", `/api/v1/users/${ids["view"]}`, { disabled: true })).status).toBe(200);
    expect(await s2.closed).toBe(4401);
    expect((await t.api("PATCH", `/api/v1/users/${ids["view"]}`, { disabled: false })).status).toBe(200);
    await login("view", "view");

    const tmp = await createUser("tmp", "viewer");
    const s3 = await openLive("tmp");
    expect((await t.api("DELETE", `/api/v1/users/${tmp}`)).status).toBe(200);
    expect(await s3.closed).toBe(4401);
  });

  it("re-checks sessions: periodically and before handling a message", async () => {
    const p = await openLive("op");
    await t.ctx.db.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1", [ids["op"]]);
    await t.ctx.live.recheckAll();
    expect(await p.closed).toBe(4401);

    await login("op", "op");
    const q = await openLive("op");
    await t.ctx.db.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1", [ids["op"]]);
    q.ws.send(JSON.stringify({ watch: { deviceId: ids["phoneA"] } }));
    expect(await q.closed).toBe(4401);
    expect(t.ctx.agents.isWatched(ids["phoneA"]!)).toBe(false);
    await login("op", "op");
  });

  it("stops the audit feed at once for an admin who is demoted", async () => {
    const demoted = await openLive("adm3");
    const admin = await openLive("admin");
    expect((await t.api("PATCH", `/api/v1/users/${ids["adm3"]}`, { role: "viewer" })).status).toBe(200);
    expect((await t.api("POST", "/api/v1/sites", { name: "Audit probe" })).status).toBe(200);
    await waitFor(() => admin.msgs.some((m) => m.type === "audit" && m.entry.action === "site.create"), "admin gets audit");
    await sleep(200);
    expect(demoted.msgs.some((m) => m.type === "audit" && m.entry.action === "site.create")).toBe(false);
    // the periodic check also reads the role from the database
    await t.ctx.db.query("UPDATE users SET role = 'admin' WHERE id = $1", [ids["adm3"]]);
    await t.ctx.live.recheckAll();
    expect((await t.api("POST", "/api/v1/sites", { name: "Audit probe 2" })).status).toBe(200);
    await waitFor(() => demoted.msgs.some((m) => m.type === "audit" && m.entry.summary.includes("Audit probe 2")), "promoted gets audit");
    await t.ctx.db.query("UPDATE users SET role = 'viewer' WHERE id = $1", [ids["adm3"]]);
    demoted.ws.close();
    admin.ws.close();
  });

  it("applies session and CSRF checks by the matched route, also for percent-encoded paths", async () => {
    await login("csrf", "op");
    // the encoded path reaches the route, with the session loaded
    const me = await t.api("GET", "/%61pi/v1/auth/me", undefined, "csrf");
    expect(me.status).toBe(200);
    expect(me.json.user.username).toBe("op");
    const out = await t.api("POST", "/%61pi/v1/auth/logout", undefined, "csrf", { "x-requested-with": "nope" });
    expect(out.status).toBe(403);
    expect((await t.api("GET", "/api/v1/auth/me", undefined, "csrf")).status).toBe(200);
    expect((await t.api("POST", "/%61pi/v1/sites", { name: "x" }, "admin", { "x-requested-with": "nope" })).status).toBe(403);
  });

  it("maps database refusals to 400 and 409 instead of 500", async () => {
    const e = await t.api("POST", "/api/v1/enrollments", { name: "x", siteId: randomUUID() });
    expect(e.status).toBe(400);
    expect(e.json.error).toMatchObject({ code: "invalid", message: "unknown referenced item" });
    const d = await t.api("PATCH", `/api/v1/devices/${ids["phoneA"]}`, { siteId: randomUUID() });
    expect(d.status).toBe(400);
    // the same new username at once: one wins, the others get 409 (from the check or the unique index)
    const body = { username: "dup", displayName: "dup", role: "viewer", password: "long-password-dup" };
    const rs = await Promise.all([1, 2, 3].map(() => t.api("POST", "/api/v1/users", body)));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  });

  it("asks connected phones to reconnect (4004) when the telemetry settings change", async () => {
    const sim = sims[0]!;
    const s = (await t.api("GET", "/api/v1/settings")).json;
    let code = 0;
    sim.ws!.on("close", (c) => { code = c; });
    // a retention change alone does not concern the phones
    expect((await t.api("PUT", "/api/v1/settings", { ...s, retention: { ...s.retention, hourDays: s.retention.hourDays + 1 } })).status).toBe(200);
    await sleep(500);
    expect(code).toBe(0);
    const next = { ...s, retention: { ...s.retention, hourDays: s.retention.hourDays + 1 }, telemetry: { ...s.telemetry, intervalS: 45 } };
    expect((await t.api("PUT", "/api/v1/settings", next)).status).toBe(200);
    await waitFor(() => code === 4004, "4004 close");
    await waitFor(async () => !t.ctx.agents.isOnline(ids["phoneA"]!), "offline");
    const w = await sim.connect();
    expect(w.telemetry.intervalS).toBe(45);
  });

  it("revocation reaches a socket that has not sent hello yet", async () => {
    const sim = await enrollSim("Phone B");
    await sim.connect();
    const id = sim.opts.deviceId!;
    const registered = new Promise<number>((r) => sim.ws!.on("close", (c) => r(c)));
    const pending: OpenSocket = await openSocket(agentUrl(), { authorization: `Bearer ${sim.opts.token}` });
    await waitFor(() => t.ctx.agents.pendingCount(id) === 1, "pending socket");
    expect((await t.api("DELETE", `/api/v1/devices/${id}`)).status).toBe(200);
    expect(await pending.closed).toBe(4001);
    expect(await registered).toBe(4001);
    expect(t.ctx.agents.pendingCount(id)).toBe(0);
  });

  it("hello checks the token again: a device revoked after the upgrade is not registered", async () => {
    const sim = await enrollSim("Phone C");
    const id = sim.opts.deviceId!;
    const s = await openSocket(agentUrl(), { authorization: `Bearer ${sim.opts.token}` });
    // revoked in the database without the hub seeing it (the window between upgrade and hello)
    await t.ctx.db.query("UPDATE devices SET deleted_at = now(), token_hash = NULL WHERE id = $1", [id]);
    s.ws.send(JSON.stringify({ t: "hello", proto: 1, time: Date.now(), app: { version: "1.5-sim", code: 99 },
      device: { model: "SIM-1" }, caps: ["config"], configRev: null }));
    expect(await s.closed).toBe(4001);
    expect(t.ctx.agents.isOnline(id)).toBe(false);
    const row = await t.ctx.db.query("SELECT online FROM devices WHERE id = $1", [id]);
    expect(row.rows[0].online).toBe(false);
  });

  it("a socket that closes while its hello is stored is not registered and the device stays offline", async () => {
    const sim = await enrollSim("Phone D");
    const id = sim.opts.deviceId!;
    const s = await openSocket(agentUrl(), { authorization: `Bearer ${sim.opts.token}` });
    // hold the device row so the hello UPDATE waits
    const lock = new pg.Client({ connectionString: (t.ctx.db as unknown as { options: { connectionString: string } }).options.connectionString });
    await lock.connect();
    await lock.query("BEGIN");
    await lock.query("SELECT 1 FROM devices WHERE id = $1 FOR UPDATE", [id]);
    s.ws.send(JSON.stringify({ t: "hello", proto: 1, time: Date.now(), app: { version: "1.5-sim", code: 99 },
      device: { model: "SIM-1" }, caps: [], configRev: null }));
    // asked outside the lock's transaction: inside it, pg_stat_activity keeps the snapshot of its first read
    await waitFor(async () => (await t.ctx.db.query(
      "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE devices SET online = true%'")).rowCount,
      "hello waiting");
    s.ws.terminate();
    await waitFor(() => t.ctx.agents.pendingCount(id) === 0, "server saw the close");
    await lock.query("COMMIT");
    await lock.end();
    await waitFor(async () => (await t.ctx.db.query("SELECT 1 FROM devices WHERE id = $1 AND connected_at IS NOT NULL AND NOT online", [id])).rowCount,
      "hello stored, then offline again");
    await sleep(200);
    expect(t.ctx.agents.isOnline(id)).toBe(false);
    expect((await t.ctx.db.query("SELECT online FROM devices WHERE id = $1", [id])).rows[0].online).toBe(false);
  });

  it("user changes of one user at once do not deadlock (the table lock comes before the row lock)", async () => {
    const lockWaiters = async () => (await t.ctx.db.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%users%'`)).rows[0].n as number;
    const connectionString = (t.ctx.db as unknown as { options: { connectionString: string } }).options.connectionString;
    for (const second of [{ method: "DELETE", body: undefined }, { method: "PATCH", body: { disabled: true } }] as const) {
      const target = await createUser(`dl-${second.method.toLowerCase()}`, "viewer");
      // someone holds the user's row: the plain PATCH below queues for it first, the change that needs the
      // table lock second (before the fix the PATCH took the row, then waited for the table lock the other held)
      const holder = new pg.Client({ connectionString });
      await holder.connect();
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [target]);
      const plain = t.api("PATCH", `/api/v1/users/${target}`, { displayName: "Renamed" });
      await waitFor(async () => (await lockWaiters()) >= 1, "the plain PATCH waiting");
      const other = t.api(second.method, `/api/v1/users/${target}`, second.body);
      await waitFor(async () => (await lockWaiters()) >= 2, "the second change waiting");
      await holder.query("COMMIT");
      await holder.end();
      const [a, b] = await Promise.all([plain, other]);
      expect([a.status, b.status]).toEqual([200, 200]);
    }
    expect((await t.ctx.db.query("SELECT 1 FROM users WHERE username = 'dl-delete'")).rowCount).toBe(0);
    expect((await t.ctx.db.query("SELECT display_name, disabled FROM users WHERE username = 'dl-patch'")).rows[0])
      .toEqual({ display_name: "Renamed", disabled: true });
  });

  it("two admins disabling (or deleting) each other at once leave one active admin", async () => {
    // root and adm2 are the only active admins now
    const n = async () => (await t.ctx.db.query("SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND NOT disabled")).rows[0].n as number;
    expect(await n()).toBe(2);
    // the loser gets 400 when its own check runs second; 401 when the winner had already ended its session
    // (disabled or deleted) before the loser's request was even checked
    const [a, b] = await Promise.all([
      t.api("PATCH", `/api/v1/users/${ids["adm2"]}`, { disabled: true }, "admin"),
      t.api("PATCH", `/api/v1/users/${ids["root"]}`, { disabled: true }, "adm2"),
    ]);
    expect([a.status, b.status]).toContain(200);
    expect([[200, 400], [200, 401]]).toContainEqual([a.status, b.status].sort());
    expect(await n()).toBe(1);
    const left = a.status === 200 ? "admin" : "adm2";
    const other = await createUser("adm4", "admin", left);
    const leftId = left === "admin" ? ids["root"]! : ids["adm2"]!;
    const [c, d] = await Promise.all([
      t.api("DELETE", `/api/v1/users/${other}`, undefined, left),
      t.api("DELETE", `/api/v1/users/${leftId}`, undefined, "adm4"),
    ]);
    expect([[200, 400], [200, 401]]).toContainEqual([c.status, d.status].sort());
    expect(await n()).toBe(1);
  });
});
