/* Live hub, agent hub, error mapping and process backstops, without a database (fakes). */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { AgentConnection, AgentHub, type AgentSocket } from "../src/agents/hub.js";
import { isApiRoute } from "../src/app.js";
import { originAllowed, type UserRow } from "../src/auth.js";
import { background, installProcessHandlers, isFatal } from "../src/background.js";
import { createPool, type Db } from "../src/db.js";
import { dbErrorToHttp } from "../src/http.js";
import { LIVE_SESSION_ENDED, LiveHub, MAX_WATCHED_PHONES, parseLiveFrame } from "../src/live.js";
import { loadConfig, loadToolConfig } from "../src/config.js";
import { DbWatchdog } from "../src/watchdog.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  closedWith: number | null = null;
  send(d: string) {
    this.sent.push(d);
  }
  close(code?: number) {
    if (this.closedWith !== null) return;
    this.closedWith = code ?? 1000;
    this.readyState = 3;
    this.emit("close");
  }
  frame(v: unknown) {
    this.emit("message", typeof v === "string" ? v : JSON.stringify(v));
  }
}

const user = (role: UserRow["role"] = "viewer", id = randomUUID()): UserRow => ({
  id, username: "u", display_name: "u", password_hash: "", role, disabled: false, created_at: new Date(), last_login_at: null,
});

/** A database fake: [sessions] maps a session hash (hex) to its user; node lookups wait [nodeDelay] ms. */
function fakeDb(o: { sessions: Map<string, UserRow>; nodes?: Map<string, string>; devices?: Set<string>; nodeDelay?: number; fail?: boolean }) {
  const calls: string[] = [];
  const db = {
    async query(text: string, params: unknown[]) {
      calls.push(text);
      if (o.fail) throw new Error("database down");
      if (text.includes("FROM sessions")) {
        if (text.includes("ANY(")) {
          const rows = (params[0] as Buffer[]).flatMap((h) => {
            const u = o.sessions.get(h.toString("hex"));
            return u ? [{ id_hash: h, ...u }] : [];
          });
          return { rows, rowCount: rows.length };
        }
        const u = o.sessions.get((params[0] as Buffer).toString("hex"));
        return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
      }
      if (text.includes("FROM nodes n JOIN devices")) {
        await sleep(o.nodeDelay ?? 0);
        const d = o.nodes?.get(params[0] as string);
        return { rows: d ? [{ id: d }] : [], rowCount: d ? 1 : 0 };
      }
      if (text.includes("FROM devices") && Array.isArray(params[0])) {
        const ids = (params[0] as string[]).filter((id) => o.devices?.has(id));
        return { rows: ids.map((id) => ({ id })), rowCount: ids.length };
      }
      if (text.includes("FROM devices")) {
        const ok = o.devices?.has(params[0] as string);
        return { rows: ok ? [{ id: params[0] }] : [], rowCount: ok ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { db: db as unknown as Db, calls };
}

function setup(nodeDelay = 0) {
  const sessions = new Map<string, UserRow>();
  const nodes = new Map<string, string>();
  const devices = new Set<string>();
  const { db, calls } = fakeDb({ sessions, nodes, devices, nodeDelay });
  const agents = new AgentHub();
  const warn = vi.fn();
  const live = new LiveHub(db, agents, { warn });
  const connect = (u: UserRow = user()) => {
    const hash = Buffer.from(randomUUID());
    sessions.set(hash.toString("hex"), u);
    const s = new FakeSocket();
    live.attach(s, u, hash);
    return { s, hash, u };
  };
  return { live, agents, sessions, nodes, devices, calls, warn, connect };
}

describe("live frames", () => {
  it("accepts only watch messages with real UUIDs", () => {
    const id = randomUUID();
    expect(parseLiveFrame(JSON.stringify({ watch: { deviceId: id } }))).toEqual({ deviceId: id });
    expect(parseLiveFrame(JSON.stringify({ watch: { nodeId: id } }))).toEqual({ nodeId: id });
    expect(parseLiveFrame('{"watch":null}')).toBeNull();
    const ids = [randomUUID(), randomUUID()];
    expect(parseLiveFrame(JSON.stringify({ watch: { deviceIds: ids } }))).toEqual({ deviceIds: ids });
    const tooMany = JSON.stringify({ watch: { deviceIds: Array.from({ length: MAX_WATCHED_PHONES + 1 }, () => randomUUID()) } });
    for (const bad of ["null", "1", '"x"', "[]", "{", "{}", '{"watch":[1]}', '{"watch":{"nodeId":"------------------------------------"}}',
      '{"watch":{"nodeId":"000000000000000000000000000000000000"}}', '{"watch":{"deviceId":"zzz"}}', '{"watch":{"deviceIds":[]}}',
      '{"watch":{"deviceIds":["zzz"]}}', tooMany]) {
      expect(parseLiveFrame(bad)).toBeUndefined();
    }
  });
});

describe("live hub", () => {
  it("ignores bad frames without touching the database", async () => {
    const h = setup();
    const { s } = h.connect();
    for (const f of ["null", "1", '"x"', "[]", "not json", '{"watch":{"nodeId":"------------------------------------"}}']) s.frame(f);
    await sleep(10);
    expect(h.calls).toEqual([]);
    expect(s.closedWith).toBeNull();
  });

  it("a slow node lookup overtaken by a newer watch is dropped; close releases the newer one", async () => {
    const h = setup(50);
    const phone1 = randomUUID();
    const phone2 = randomUUID();
    const node = randomUUID();
    h.nodes.set(node, phone1);
    h.devices.add(phone2);
    const { s } = h.connect();
    s.frame({ watch: { nodeId: node } });
    await sleep(5);
    s.frame({ watch: { deviceId: phone2 } });
    await sleep(120);
    expect(h.agents.isWatched(phone1)).toBe(false);
    expect(h.agents.isWatched(phone2)).toBe(true);
    s.close();
    expect(h.agents.isWatched(phone2)).toBe(false);
  });

  it("{watch:null} during a slow lookup leaves nothing watched; a repeated node watch counts once", async () => {
    const h = setup(30);
    const phone = randomUUID();
    const node = randomUUID();
    h.nodes.set(node, phone);
    const { s } = h.connect();
    s.frame({ watch: { nodeId: node } });
    await sleep(5);
    s.frame({ watch: null });
    await sleep(80);
    expect(h.agents.isWatched(phone)).toBe(false);
    // the StrictMode sequence: watch A, null, watch A, quickly
    s.frame({ watch: { nodeId: node } });
    s.frame({ watch: null });
    s.frame({ watch: { nodeId: node } });
    await sleep(120);
    expect(h.agents.isWatched(phone)).toBe(true);
    s.frame({ watch: null });
    await sleep(20);
    expect(h.agents.isWatched(phone)).toBe(false);
  });

  it("a socket closed during the lookup does not start a watch", async () => {
    const h = setup(30);
    const phone = randomUUID();
    const node = randomUUID();
    h.nodes.set(node, phone);
    const { s } = h.connect();
    s.frame({ watch: { nodeId: node } });
    await sleep(5);
    s.close();
    await sleep(60);
    expect(h.agents.isWatched(phone)).toBe(false);
  });

  it("watches every phone of a list (unknown ones skipped), and releases them all", async () => {
    const h = setup();
    const a = randomUUID();
    const b = randomUUID();
    const ghost = randomUUID();
    h.devices.add(a);
    h.devices.add(b);
    const { s } = h.connect();
    s.frame({ watch: { deviceIds: [a, b, ghost, a] } });
    await sleep(20);
    expect([h.agents.isWatched(a), h.agents.isWatched(b), h.agents.isWatched(ghost)]).toEqual([true, true, false]);
    // a single watch replaces the list
    s.frame({ watch: { deviceId: b } });
    await sleep(20);
    expect([h.agents.isWatched(a), h.agents.isWatched(b)]).toEqual([false, true]);
    s.frame({ watch: { deviceIds: [a, b] } });
    await sleep(20);
    s.close();
    expect([h.agents.isWatched(a), h.agents.isWatched(b)]).toEqual([false, false]);
  });

  it("does not watch unknown devices", async () => {
    const h = setup();
    const { s } = h.connect();
    const ghost = randomUUID();
    s.frame({ watch: { deviceId: ghost } });
    await sleep(10);
    expect(h.agents.isWatched(ghost)).toBe(false);
  });

  it("closes (4401) a socket whose session ended: before a message and in the periodic check", async () => {
    const h = setup();
    const phone = randomUUID();
    h.devices.add(phone);
    const a = h.connect();
    h.sessions.delete(a.hash.toString("hex"));
    a.s.frame({ watch: { deviceId: phone } });
    await sleep(10);
    expect(a.s.closedWith).toBe(LIVE_SESSION_ENDED);
    expect(h.agents.isWatched(phone)).toBe(false);

    const b = h.connect();
    const c = h.connect();
    h.sessions.delete(b.hash.toString("hex"));
    await h.live.recheckAll();
    expect(b.s.closedWith).toBe(LIVE_SESSION_ENDED);
    expect(c.s.closedWith).toBeNull();
    expect(h.live.size).toBe(1);
  });

  it("sends audit entries only to current admins (role read again)", async () => {
    const h = setup();
    const id = randomUUID();
    const a = h.connect(user("admin", id));
    const entry = { type: "audit" as const, entry: { id: "1", at: new Date().toISOString(), user: null, action: "x", targetType: null, targetId: null, summary: "", details: null } };
    h.live.broadcast(entry as never);
    expect(a.s.sent.length).toBe(1);
    // demoted in the database: the periodic check picks it up
    h.sessions.set(a.hash.toString("hex"), user("viewer", id));
    await h.live.recheckAll();
    h.live.broadcast(entry as never);
    expect(a.s.sent.length).toBe(1);
    // promoted by the API: at once
    h.live.updateUser(user("admin", id));
    h.live.broadcast(entry as never);
    expect(a.s.sent.length).toBe(2);
  });

  it("closeUser and closeSession close the right sockets", () => {
    const h = setup();
    const u = user();
    const a = h.connect(u);
    const b = h.connect(u);
    const c = h.connect(u);
    const other = h.connect();
    h.live.closeSession(a.hash);
    expect([a.s.closedWith, b.s.closedWith, c.s.closedWith, other.s.closedWith]).toEqual([LIVE_SESSION_ENDED, null, null, null]);
    h.live.closeUser(u.id, c.hash);
    expect([b.s.closedWith, c.s.closedWith, other.s.closedWith]).toEqual([LIVE_SESSION_ENDED, null, null]);
    h.live.closeUser(u.id);
    expect(c.s.closedWith).toBe(LIVE_SESSION_ENDED);
    expect(other.s.closedWith).toBeNull();
  });

  it("pushDevice and pushNodes never reject (they are fired and forgotten)", async () => {
    const { db } = fakeDb({ sessions: new Map(), fail: true });
    const warn = vi.fn();
    const live = new LiveHub(db, new AgentHub(), { warn });
    live.attach(new FakeSocket(), user(), Buffer.from("x"));
    await expect(live.pushDevice(randomUUID())).resolves.toBeUndefined();
    await expect(live.pushNodes([randomUUID()])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("agent hub", () => {
  const sock = () => {
    const s = { closes: [] as number[], send() {}, close(code?: number) { s.closes.push(code ?? 1000); } };
    return s as AgentSocket & { closes: number[] };
  };

  it("kick closes a connection that has not sent hello yet", () => {
    const hub = new AgentHub();
    const id = randomUUID();
    const pending = new AgentConnection(id, sock());
    const registered = new AgentConnection(id, sock());
    hub.addPending(pending);
    hub.add(registered);
    expect(hub.pendingCount(id)).toBe(1);
    hub.kick(id);
    expect((pending.socket as unknown as { closes: number[] }).closes).toEqual([4001]);
    expect((registered.socket as unknown as { closes: number[] }).closes).toEqual([4001]);
    expect(hub.pendingCount(id)).toBe(0);
    expect(hub.isOnline(id)).toBe(false);
  });

  it("asks for a start again on the new connection when the start itself dropped the old one", async () => {
    const hub = new AgentHub();
    const id = randomUUID();
    const conn = () => {
      const sent: { id: string; op: string }[] = [];
      const c = new AgentConnection(id, { send: (d: string) => void sent.push(JSON.parse(d)), close() {} });
      return { c, sent };
    };
    const first = conn();
    hub.add(first.c);
    const start = hub.request(id, "hotspot.start", {}, 5_000);
    const ping = hub.request(id, "diag.ping", {}, 5_000);
    ping.catch(() => {});
    hub.remove(first.c);
    await expect(ping).rejects.toThrow("the phone disconnected"); // only what is safe to repeat
    const second = conn();
    hub.add(second.c);
    await vi.waitFor(() => expect(second.sent.map((x) => x.op)).toEqual(["hotspot.start"]));
    second.c.settle(second.sent[0]!.id, true, { state: "RUNNING" });
    expect(await start).toEqual({ state: "RUNNING" });

    // gone for good, or revoked: the caller hears it
    const stop = hub.request(id, "hotspot.stop", {}, 300);
    hub.remove(second.c);
    await expect(stop).rejects.toThrow("the phone disconnected");
    const third = conn();
    hub.add(third.c);
    const revoked = hub.request(id, "hotspot.stop", {}, 60_000);
    hub.kick(id);
    await expect(revoked).rejects.toThrow("the phone disconnected");
  });

  it("reconnectAll asks every phone to reconnect with 4004", () => {
    const hub = new AgentHub();
    const a = new AgentConnection(randomUUID(), sock());
    const b = new AgentConnection(randomUUID(), sock());
    hub.add(a);
    hub.addPending(b);
    hub.reconnectAll();
    expect((a.socket as unknown as { closes: number[] }).closes).toEqual([4004]);
    expect((b.socket as unknown as { closes: number[] }).closes).toEqual([4004]);
  });
});

describe("origin, routes and errors", () => {
  const cfg = { publicUrl: "https://segap-mgmt.example.ts.net", allowSources: "loopback" };
  it("allows WebSocket upgrades only from the server's own origin", () => {
    expect(originAllowed("https://segap-mgmt.example.ts.net", cfg, true)).toBe(true);
    expect(originAllowed("https://SEGAP-MGMT.example.ts.net", cfg, true)).toBe(true);
    expect(originAllowed("https://other.example.ts.net", cfg, true)).toBe(false);
    expect(originAllowed("http://segap-mgmt.example.ts.net", cfg, true)).toBe(false);
    expect(originAllowed("null", cfg, true)).toBe(false);
    expect(originAllowed("garbage", cfg, true)).toBe(false);
    expect(originAllowed(undefined, cfg, true)).toBe(false);
    expect(originAllowed(undefined, cfg, false)).toBe(true);
    expect(originAllowed("https://other.example.ts.net", cfg, false)).toBe(false);
    expect(originAllowed("http://localhost:5173", cfg, true)).toBe(false);
    const dev = { ...cfg, allowSources: "any" };
    expect(originAllowed("http://localhost:5173", dev, true)).toBe(true);
    expect(originAllowed("http://127.0.0.1:8080", dev, true)).toBe(true);
    expect(originAllowed("http://evil.localhost.example:80", dev, true)).toBe(false);
  });

  it("also allows this server's HTTPS address as Tailscale reports it (extraOrigins), and nothing else", () => {
    const own = ["https://segap-mgmt.tail0000.ts.net"];
    expect(originAllowed("https://segap-mgmt.tail0000.ts.net", cfg, true, own)).toBe(true);
    expect(originAllowed("https://SEGAP-MGMT.tail0000.ts.net:443", cfg, true, own)).toBe(true);
    expect(originAllowed("https://segap-mgmt.example.ts.net", cfg, true, own)).toBe(true);
    expect(originAllowed("http://segap-mgmt.tail0000.ts.net", cfg, true, own)).toBe(false);
    expect(originAllowed("https://segap-mgmt.tail0000.ts.net:8443", cfg, true, own)).toBe(false);
    expect(originAllowed("https://other.tail0000.ts.net", cfg, true, own)).toBe(false);
    expect(originAllowed("https://segap-mgmt.tail0000.ts.net", cfg, true)).toBe(false);
    // a value that is not a URL matches nothing
    expect(originAllowed("https://segap-mgmt.tail0000.ts.net", cfg, true, ["", "not a url"])).toBe(false);
    expect(originAllowed("null", cfg, true, ["null"])).toBe(false);
  });

  it("decides on the API by the matched route", () => {
    expect(isApiRoute("/api/v1/auth/logout")).toBe(true);
    expect(isApiRoute("/agent/v1/ws")).toBe(false);
    expect(isApiRoute("/healthz")).toBe(false);
    expect(isApiRoute(undefined)).toBe(false);
  });

  it("maps PostgreSQL refusals to API errors", () => {
    const err = (code: string) => Object.assign(new pg.DatabaseError("x", 0, "error"), { code });
    expect(dbErrorToHttp(err("23503"))).toMatchObject({ status: 400, code: "invalid", message: "unknown referenced item" });
    expect(dbErrorToHttp(err("23505"))).toMatchObject({ status: 409, code: "conflict" });
    expect(dbErrorToHttp(err("22P02"))).toMatchObject({ status: 400, code: "invalid" });
    expect(dbErrorToHttp(err("42P01"))).toBeNull();
    expect(dbErrorToHttp(Object.assign(new Error("x"), { code: "23505" }))).toBeNull();
  });
});

describe("process robustness", () => {
  it("the pool logs a lost idle connection instead of throwing", async () => {
    const onError = vi.fn();
    const pool = createPool("postgres://nobody@127.0.0.1:1/none", onError);
    expect(() => pool.emit("error", new Error("terminating connection due to administrator command"))).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    await pool.end();
  });

  it("background() logs a rejection instead of leaving it unhandled", async () => {
    const warn = vi.fn();
    background({ warn }, "push failed", Promise.reject(new Error("boom")), { deviceId: "d" });
    await sleep(0);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "d" }), "push failed");
  });

  it("tells fatal exceptions from lost connections", () => {
    expect(isFatal(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(false);
    expect(isFatal(Object.assign(new Error("x"), { code: "57P01" }))).toBe(false);
    expect(isFatal(Object.assign(new Error("x"), { code: "08006" }))).toBe(false);
    expect(isFatal(new Error("Connection terminated unexpectedly"))).toBe(false);
    expect(isFatal(new TypeError("Cannot read properties of undefined"))).toBe(true);
    expect(isFatal(Object.assign(new Error("x"), { code: "ERR_ASSERTION" }))).toBe(true);
    expect(isFatal("a string")).toBe(true);
  });

  it("logs unhandled rejections, and exits only on fatal exceptions", () => {
    const proc = new EventEmitter();
    const log = { warn: vi.fn(), error: vi.fn() };
    const exit = vi.fn();
    installProcessHandlers(() => log, exit, proc);
    proc.emit("unhandledRejection", new Error("db down"));
    expect(log.error).toHaveBeenCalledTimes(1);
    proc.emit("uncaughtException", Object.assign(new Error("reset"), { code: "ECONNRESET" }), "uncaughtException");
    expect(exit).not.toHaveBeenCalled();
    proc.emit("uncaughtException", new TypeError("bug"), "uncaughtException");
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("database watchdog", () => {
  const setup = (maxDownMs = 180_000) => {
    let now = 0;
    let answer: "ok" | "fail" | "hang" = "ok";
    const onDead = vi.fn();
    const log = { warn: vi.fn(), info: vi.fn() };
    const wd = new DbWatchdog({
      check: () => (answer === "ok" ? Promise.resolve(1) : answer === "fail" ? Promise.reject(new Error("getaddrinfo EAI_AGAIN db")) : new Promise(() => {})),
      everyMs: 30_000, timeoutMs: 20, maxDownMs, onDead, log, now: () => now,
    });
    return { wd, onDead, log, set: (a: typeof answer) => (answer = a), at: (t: number) => (now = t) };
  };

  it("exits only after the database has been unreachable for the whole window", async () => {
    const w = setup();
    expect(await w.wd.tick()).toBe(true);
    w.set("fail");
    w.at(1_000);
    expect(await w.wd.tick()).toBe(false);
    w.at(100_000);
    expect(await w.wd.tick()).toBe(false);
    expect(w.onDead).not.toHaveBeenCalled();
    // an answer in between starts the window over
    w.set("ok");
    w.at(150_000);
    expect(await w.wd.tick()).toBe(true);
    expect(w.log.info).toHaveBeenCalledTimes(1);
    w.set("fail");
    w.at(200_000);
    await w.wd.tick();
    w.at(379_000);
    await w.wd.tick();
    expect(w.onDead).not.toHaveBeenCalled();
    w.at(380_000);
    await w.wd.tick();
    expect(w.onDead).toHaveBeenCalledTimes(1);
    expect(w.onDead.mock.calls[0]![0]).toBe(180_000);
    // once: it has given up
    w.at(400_000);
    expect(await w.wd.tick()).toBeNull();
    expect(w.onDead).toHaveBeenCalledTimes(1);
  });

  it("counts a check that hangs (a dead connection) as unreachable", async () => {
    const w = setup(60_000);
    w.set("hang");
    w.at(0);
    expect(await w.wd.tick()).toBe(false);
    w.at(60_000);
    expect(await w.wd.tick()).toBe(false);
    expect(w.onDead).toHaveBeenCalledTimes(1);
    expect(String(w.onDead.mock.calls[0]![1])).toMatch(/no answer from the database within 20 ms/);
  });

  it("is on by default (MGMT_DB_WATCHDOG_S, 0 turns it off)", () => {
    const env = { DATABASE_URL: "postgres://x@db/x", MGMT_SECRET_KEY: Buffer.alloc(32, 1).toString("base64") };
    expect(loadConfig(env).dbWatchdogS).toBe(180);
    expect(loadConfig({ ...env, MGMT_DB_WATCHDOG_S: "0" }).dbWatchdogS).toBe(0);
  });
});

describe("Tailscale and local console settings", () => {
  const env = { DATABASE_URL: "postgres://x@db/x", MGMT_SECRET_KEY: Buffer.alloc(32, 1).toString("base64") };

  it("defaults: no helper, the real Tailscale API, the local console off (eth0, http://127.0.0.1:8081)", () => {
    const c = loadConfig(env);
    expect(c.tsHelper).toBe("");
    expect(c.tsApiUrl).toBe("https://api.tailscale.com");
    expect(c.localPort).toBe(0);
    expect(c.localHost).toBe("auto");
    expect(c.localUrl).toBe("http://127.0.0.1:8081");
    // the settings that were there before are unchanged
    expect(c.publicUrl).toBe("http://127.0.0.1:8080");
    expect(c.host).toBe("127.0.0.1");
    expect(c.port).toBe(8080);
    expect(c.allowSources).toBe("loopback");
    expect(c.secureCookies).toBe(true);
  });

  it("parses what docker-compose.yml sets", () => {
    const c = loadConfig({
      ...env, MGMT_TS_HELPER: "/run/segap-tshelper/helper.sock", MGMT_LOCAL_PORT: "8081", MGMT_LOCAL_URL: "http://127.0.0.1:18093/",
      MGMT_LOCAL_HOST: "172.18.0.2", MGMT_TS_API_URL: "http://127.0.0.1:9/", MGMT_PUBLIC_URL: "https://segap-mgmt.example.ts.net/",
    });
    expect(c.tsHelper).toBe("/run/segap-tshelper/helper.sock");
    expect(c.localPort).toBe(8081);
    expect(c.localUrl).toBe("http://127.0.0.1:18093");
    expect(c.localHost).toBe("172.18.0.2");
    expect(c.tsApiUrl).toBe("http://127.0.0.1:9");
    expect(c.publicUrl).toBe("https://segap-mgmt.example.ts.net");
  });

  it("takes an empty value as not set, and refuses bad ones", () => {
    const c = loadConfig({ ...env, MGMT_TS_HELPER: "", MGMT_LOCAL_PORT: "", MGMT_LOCAL_HOST: "", MGMT_LOCAL_URL: "", MGMT_TS_API_URL: "" });
    expect([c.tsHelper, c.localPort, c.localHost, c.localUrl, c.tsApiUrl]).toEqual(["", 0, "auto", "http://127.0.0.1:8081", "https://api.tailscale.com"]);
    expect(() => loadConfig({ ...env, MGMT_LOCAL_PORT: "70000" })).toThrow();
    expect(() => loadConfig({ ...env, MGMT_LOCAL_PORT: "-1" })).toThrow();
    expect(() => loadConfig({ ...env, MGMT_LOCAL_PORT: "80.5" })).toThrow();
    expect(() => loadConfig({ ...env, MGMT_LOCAL_URL: "127.0.0.1:8081" })).toThrow();
    expect(() => loadConfig({ ...env, MGMT_TS_API_URL: "api.tailscale.com" })).toThrow();
  });

  it("the tools read their settings without a database or a secret key", () => {
    expect(() => loadConfig({})).toThrow();
    expect(loadToolConfig({ MGMT_TS_HELPER: "/run/segap-tshelper/helper.sock", MGMT_LOCAL_PORT: "8081" })).toEqual({
      install: "docker", consoleCodeFile: "/tmp/segap-console-code",
      publicUrl: "http://127.0.0.1:8080", tsHelper: "/run/segap-tshelper/helper.sock", tsApiUrl: "https://api.tailscale.com",
      localPort: 8081, localHost: "auto", localUrl: "http://127.0.0.1:8081",
    });
  });
});
