/*
 * The local console (localConsole.ts) on the test server's context: the console code, Host names, admin-only
 * logins with sessions of their own, the narrow route set; the live socket's origin from Tailscale; tscheck and
 * the console forwarder (tools/). tshelper runs in-process over the fake tailscaled. Synthetic values only.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONSOLE_CODE_HEADER } from "@segap/shared";
import { createSession, sessionUser } from "../src/auth.js";
import type { ToolConfig } from "../src/config.js";
import { buildLocalConsole, CONSOLE_CODE_MESSAGE, localConsoleAddress, readConsoleCode, writeConsoleCode } from "../src/localConsole.js";
import { createHelperServer } from "../src/tailscale/helper.js";
import { TsHelper } from "../src/tailscale/helperclient.js";
import { LocalApi } from "../src/tailscale/localapi.js";
import { createTailscaleService } from "../src/tailscale/service.js";
import { TailscaleApi } from "../src/tailscale/tsapi.js";
import { runTsCheck } from "../src/tools/tscheck.js";
import { FAKE_SELF, startFakeTailscaled, testSocketPath, type FakeTailscaled } from "./fakes/tailscaled.js";
import { openSocket, startServer, type TestServer } from "./harness.js";

const CODE = "c0de";
const PAGE = "<!doctype html><title>SegAP</title>";
const API_DIR = fileURLToPath(new URL("..", import.meta.url));
/** The address Tailscale reports for this server; MGMT_PUBLIC_URL (the harness's) names another. */
const TS_ORIGIN = "https://segap-mgmt.tail0000.ts.net";
const LINK = "https://login.tailscale.com/a/" + "f4k3l1nkc0ns";

let t: TestServer;
let ts: FakeTailscaled;
let helper: http.Server;
let helperPath = "";
let web = "";
let lc: FastifyInstance;
let port = 0;
const cleanup: (() => Promise<unknown> | unknown)[] = [];

function listenOn(server: http.Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
}

beforeAll(async () => {
  web = mkdtempSync(join(tmpdir(), "segap-lc-web-"));
  mkdirSync(join(web, "assets"));
  writeFileSync(join(web, "index.html"), PAGE);
  ts = await startFakeTailscaled({ state: "Running", haveNodeKey: true });
  helper = createHelperServer({ local: new LocalApi({ socketPath: ts.path, timeoutMs: 3000 }), log: () => {} });
  helperPath = testSocketPath("lc");
  await listenOn(helper, helperPath);
  t = await startServer("lconsole", { webDir: web, localUrl: "http://127.0.0.1:18093" }, {
    tailscale: (ctx) => createTailscaleService({
      db: ctx.db, ring: ctx.ring, log: ctx.log, publicUrl: ctx.cfg.publicUrl,
      helper: new TsHelper({ socketPath: helperPath, timeoutMs: 3000 }),
      // no credentials are stored: the API is never called
      api: new TailscaleApi({ baseUrl: "http://127.0.0.1:9" }), ifaces: () => ({}),
    }),
  });
  lc = await buildLocalConsole(t.ctx, { code: CODE, logger: false });
  await lc.listen({ host: "127.0.0.1", port: 0 });
  port = (lc.server.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const f of cleanup.reverse()) await f();
  await lc?.close();
  await t?.close();
  helper?.closeAllConnections();
  await new Promise<void>((r) => (helper ? helper.close(() => r()) : r()));
  await ts?.close();
  if (web) rmSync(web, { recursive: true, force: true });
});

/* ---------------------------------------------------------------- requests */

interface Res {
  status: number;
  json: any;
  text: string;
  headers: http.IncomingHttpHeaders;
}

/** A request to a console on [at] with full control of the headers (fetch would not send another Host). */
function raw(at: number, method: string, path: string, o: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  const data = o.body === undefined ? undefined : JSON.stringify(o.body);
  const headers: Record<string, string> = { host: `127.0.0.1:${at}` };
  if (data !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && method !== "HEAD") headers["x-requested-with"] = "segap-ui";
  Object.assign(headers, o.headers);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: at, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: any = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, json, text, headers: res.headers });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

const con = (method: string, path: string, o: { body?: unknown; headers?: Record<string, string>; sid?: string } = {}) =>
  raw(port, method, path, { body: o.body, headers: { ...(o.sid ? { cookie: `segap_local_sid=${o.sid}` } : {}), ...o.headers } });
/** This process's environment without any MGMT_ setting. */
const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("MGMT_")));
const withCode = (code = CODE) => ({ [CONSOLE_CODE_HEADER]: code });
const localSid = (r: Res) => /segap_local_sid=([^;]+)/.exec(String(r.headers["set-cookie"] ?? ""))?.[1];

const ADMIN = { username: "root", password: "long-password-root" };
const sids: Record<string, string> = {};

/* ---------------------------------------------------------------- tests */

describe("localConsoleAddress", () => {
  const nic = (address: string, family: "IPv4" | "IPv6", internal = false) =>
    ({ address, family, internal, netmask: "", mac: "00:00:00:00:00:00", cidr: null, scopeid: 0 }) as os.NetworkInterfaceInfo;
  const ifaces = {
    lo: [nic("127.0.0.1", "IPv4", true)],
    eth0: [nic("fe80::42:acff:fe12:2", "IPv6"), nic("172.18.0.2", "IPv4")],
    tailscale0: [nic("100.101.0.1", "IPv4"), nic("fd7a:115c:a1e0::1", "IPv6")],
  };

  it("is eth0's IPv4 address: never loopback or tailscale0", () => {
    expect(localConsoleAddress({ localHost: "auto" }, ifaces)).toEqual({ host: "172.18.0.2" });
    expect(localConsoleAddress({}, ifaces)).toEqual({ host: "172.18.0.2" });
  });

  it("is an error without an IPv4 address on eth0", () => {
    expect(localConsoleAddress({ localHost: "auto" }, { lo: ifaces.lo, tailscale0: ifaces.tailscale0 })).toEqual({
      error: "no IPv4 address on eth0 (set MGMT_LOCAL_HOST)",
    });
    expect(localConsoleAddress({ localHost: "auto" }, { eth0: [nic("fe80::1", "IPv6")] })).toHaveProperty("error");
  });

  it("MGMT_LOCAL_HOST overrides it, but never with a wildcard or a tailnet address", () => {
    expect(localConsoleAddress({ localHost: "127.0.0.1" }, ifaces)).toEqual({ host: "127.0.0.1" });
    expect(localConsoleAddress({ localHost: " 10.0.0.5 " }, {})).toEqual({ host: "10.0.0.5" });
    for (const bad of ["0.0.0.0", "::", "[::]", "100.101.0.1", "fd7a:115c:a1e0::1", "[fd7a:115c:a1e0::1]"]) {
      expect(localConsoleAddress({ localHost: bad }, ifaces), bad).toHaveProperty("error");
    }
  });
});

describe("console code file", () => {
  it("round trip; a new code replaces the old one; none gives null; mode 0600", async () => {
    const dir = mkdtempSync(join(tmpdir(), "segap-lc-code-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "segap-console-code");
    expect(await readConsoleCode(file)).toBeNull();
    await writeConsoleCode("first-code", file);
    expect(await readConsoleCode(file)).toBe("first-code");
    await writeConsoleCode("second-code", file);
    expect(await readConsoleCode(file)).toBe("second-code");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, "\n");
    expect(await readConsoleCode(file)).toBeNull();
  });
});

describe("first run on the local console", () => {
  it("setup/status says it is the console, without the code", async () => {
    const r = await con("GET", "/api/v1/setup/status");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ needsSetup: true, console: "local" });
    // the main listener's answer is unchanged
    expect((await t.api("GET", "/api/v1/setup/status", undefined, null)).json).toEqual({ needsSetup: true });
  });

  it("setup needs the console code, then the setup token", async () => {
    const body = { token: "setup-token-123", username: ADMIN.username, password: ADMIN.password, displayName: "Root" };
    for (const headers of [{}, withCode("wrong"), withCode("")]) {
      const r = await con("POST", "/api/v1/setup", { body, headers });
      expect(r.status).toBe(403);
      expect(r.json.error).toEqual({ code: "console_code", message: CONSOLE_CODE_MESSAGE });
    }
    const wrongToken = await con("POST", "/api/v1/setup", { body: { ...body, token: "not-the-token" }, headers: withCode() });
    expect(wrongToken.status).toBe(403);
    expect(wrongToken.json.error.code).toBe("forbidden");
    const ok = await con("POST", "/api/v1/setup", { body, headers: withCode() });
    expect(ok.status).toBe(200);
    expect(ok.json.user.role).toBe("admin");
    sids["setup"] = localSid(ok)!;
    expect(sids["setup"]).toBeTruthy();
    expect((await con("GET", "/api/v1/auth/me", { sid: sids["setup"] })).json.user.username).toBe(ADMIN.username);
    expect((await con("GET", "/api/v1/setup/status")).json).toEqual({ needsSetup: false, console: "local" });
    const a = await t.ctx.db.query("SELECT details FROM audit_log WHERE action = 'setup'");
    expect(a.rows).toEqual([{ details: { console: "local" } }]);
  });

  it("users for the rest of the file (on the main listener)", async () => {
    const login = await t.api("POST", "/api/v1/auth/login", ADMIN, null);
    expect(login.status).toBe(200);
    t.cookies["admin"] = login.sid!;
    for (const [u, role] of [["op", "operator"], ["view", "viewer"], ["admin2", "admin"]] as const) {
      expect((await t.api("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` })).status).toBe(200);
    }
  });
});

describe("the live socket's origin", () => {
  const liveUrl = () => t.base.replace("http", "ws") + "/api/v1/live";
  const open = (origin: string) => openSocket(liveUrl(), { cookie: `segap_sid=${t.cookies["admin"]}`, origin });

  it("accepts this server's HTTPS address once Tailscale has reported it, besides MGMT_PUBLIC_URL", async () => {
    // nothing read from Tailscale yet
    await expect(open(TS_ORIGIN)).rejects.toThrow("403");
    expect(t.ctx.tailscale!.httpsOrigin()).toBeNull();
    const st = await t.api("GET", "/api/v1/tailscale/status");
    expect(st.status).toBe(200);
    expect(st.json.state).toBe("Running");
    expect(t.ctx.tailscale!.httpsOrigin()).toBe(TS_ORIGIN);
    const s = await open(TS_ORIGIN);
    s.ws.close();
    const p = await open(t.ctx.cfg.publicUrl);
    p.ws.close();
    await expect(open("https://other.tail0000.ts.net")).rejects.toThrow("403");
    await expect(open("http://segap-mgmt.tail0000.ts.net")).rejects.toThrow("403");
  });

  it("does not open with a local console session", async () => {
    await expect(openSocket(liveUrl(), { cookie: `segap_sid=${sids["setup"]}`, origin: TS_ORIGIN })).rejects.toThrow("401");
  });
});

describe("local console: logins", () => {
  it("an admin login needs the console code: none or a wrong one is 403 console_code", async () => {
    for (const headers of [{}, withCode("c0dE"), withCode("c0de0")]) {
      const r = await con("POST", "/api/v1/auth/login", { body: ADMIN, headers });
      expect(r.status).toBe(403);
      expect(r.json.error).toEqual({ code: "console_code", message: CONSOLE_CODE_MESSAGE });
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
    // also on a percent-encoded path to the same route
    const enc = await con("POST", "/%61pi/v1/auth/login", { body: ADMIN });
    expect(enc.status).toBe(403);
    expect(enc.json.error.code).toBe("console_code");
  });

  it("with the code: 200, cookie segap_local_sid (HttpOnly, SameSite=Strict, 2 h, not Secure), audited as the console", async () => {
    // X-Forwarded-For means nothing here: everyone comes through the forwarder (and shares its rate limit)
    const r = await con("POST", "/api/v1/auth/login", { body: ADMIN, headers: { ...withCode(), "x-forwarded-for": "100.64.1.2" } });
    expect(r.status).toBe(200);
    expect(r.json.user.username).toBe(ADMIN.username);
    const cookie = String(r.headers["set-cookie"]);
    expect(cookie).toMatch(/^segap_local_sid=[^;]+;/);
    expect(cookie).toMatch(/Max-Age=7200/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).not.toMatch(/Secure/);
    expect(cookie).not.toMatch(/segap_sid=/);
    sids["admin"] = localSid(r)!;
    const s = await t.ctx.db.query(
      "SELECT scope, round(extract(epoch FROM expires_at - created_at))::int AS secs FROM sessions ORDER BY created_at DESC LIMIT 1");
    expect(s.rows[0]).toEqual({ scope: "local", secs: 7200 });
    const a = await t.ctx.db.query("SELECT summary, details, ip FROM audit_log WHERE action = 'auth.login' ORDER BY id DESC LIMIT 1");
    expect(a.rows[0]).toEqual({ summary: "root logged in on the local console", details: { console: "local" }, ip: "127.0.0.1" });
  });

  it("15 refused logins without the code leave the rate limit untouched", async () => {
    for (let i = 0; i < 15; i++) expect((await con("POST", "/api/v1/auth/login", { body: ADMIN })).status).toBe(403);
    const r = await con("POST", "/api/v1/auth/login", { body: ADMIN, headers: withCode() });
    expect(r.status).toBe(200);
  });

  it("admins only: an operator with the right password gets the same 401 as a wrong password or an unknown user", async () => {
    const op = await con("POST", "/api/v1/auth/login", { body: { username: "op", password: "long-password-op" }, headers: withCode() });
    const wrong = await con("POST", "/api/v1/auth/login", { body: { ...ADMIN, password: "not-the-password" }, headers: withCode() });
    const nobody = await con("POST", "/api/v1/auth/login", { body: { username: "nobody", password: "long-password-x" }, headers: withCode() });
    for (const r of [op, wrong, nobody]) {
      expect(r.status).toBe(401);
      expect(r.text).toBe(wrong.text);
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
    expect(wrong.json.error).toEqual({ code: "unauthenticated", message: "wrong username or password (the local console is for admins only)" });
    const f = await t.ctx.db.query(
      "SELECT details FROM audit_log WHERE action = 'auth.login.failed' AND summary = 'failed login for op' ORDER BY id DESC LIMIT 1");
    expect(f.rows[0].details).toEqual({ console: "local" });
    // on the main listener the operator logs in, with the usual wording for a wrong password
    expect((await t.api("POST", "/api/v1/auth/login", { username: "op", password: "long-password-op" }, null)).status).toBe(200);
    const mainWrong = await t.api("POST", "/api/v1/auth/login", { ...ADMIN, password: "not-the-password" }, null);
    expect(mainWrong.json.error.message).toBe("wrong username or password");
  });

  it("changes need the CSRF header, as on the main listener", async () => {
    const r = await con("POST", "/api/v1/auth/logout", { sid: sids["admin"], headers: { "x-requested-with": "nope" } });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("forbidden");
    expect((await con("GET", "/api/v1/auth/me", { sid: sids["admin"] })).status).toBe(200);
  });
});

describe("local console: Host names, routes and sessions", () => {
  it("answers only loopback Host names, any port", async () => {
    for (const host of ["evil.example", "evil.example:8081", "127.0.0.1.evil.example", "segap-mgmt.tail0000.ts.net", "172.18.0.2:8081",
      "localhost@evil.example"]) {
      const r = await con("GET", "/api/v1/setup/status", { headers: { host } });
      expect(r.status, host).toBe(403);
      expect(r.json.error).toEqual({ code: "forbidden", message: "open the local console as http://127.0.0.1:18093" });
    }
    // checked before the console code
    const login = await con("POST", "/api/v1/auth/login", { body: ADMIN, headers: { host: "evil.example", ...withCode() } });
    expect(login.status).toBe(403);
    expect(login.json.error.code).toBe("forbidden");
    expect((await con("GET", "/", { headers: { host: "evil.example" } })).status).toBe(403);
    for (const host of ["127.0.0.1:8081", "localhost:8081", "LOCALHOST", "[::1]:18093", "127.0.0.1"]) {
      expect((await con("GET", "/api/v1/setup/status", { headers: { host } })).status, host).toBe(200);
    }
  });

  it("only setup, login, logout, me, Tailscale and the UI: the rest is 404", async () => {
    const sid = sids["admin"];
    for (const [method, path] of [["GET", "/api/v1/devices"], ["GET", "/api/v1/users"], ["GET", "/api/v1/overview"], ["POST", "/api/v1/auth/password"],
      ["GET", "/agent/v1/ws"], ["GET", "/api/v1/live"], ["GET", "/api/v1/nope"]] as const) {
      const r = await con(method, path, { sid, body: method === "POST" ? { current: ADMIN.password, password: "long-password-new" } : undefined });
      expect(r.status, `${method} ${path}`).toBe(404);
      expect(r.json.error.code).toBe("not_found");
    }
    // the password did not change
    expect((await t.api("POST", "/api/v1/auth/login", ADMIN, null)).status).toBe(200);
    // no health route either: only the UI's page
    expect((await con("GET", "/healthz")).text).toBe(PAGE);
  });

  it("serves the UI, with client-side routes", async () => {
    for (const path of ["/", "/login", "/admin/tailscale"]) {
      const r = await con("GET", path);
      expect(r.status, path).toBe(200);
      expect(r.text).toBe(PAGE);
    }
    expect((await con("GET", "/assets/missing-1234.js")).status).toBe(404);
  });

  it("Admin -> Tailscale with the console session", async () => {
    const st = await con("GET", "/api/v1/tailscale/status", { sid: sids["admin"] });
    expect(st.status).toBe(200);
    expect(st.json.state).toBe("Running");
    expect((await con("GET", "/api/v1/tailscale/credentials", { sid: sids["admin"] })).status).toBe(200);
    expect((await con("GET", "/api/v1/tailscale/status")).status).toBe(401);
  });

  it("a session works only on the listener that made it", async () => {
    // the console's session on the main listener, and a main session on the console
    t.cookies["localOnMain"] = sids["admin"]!;
    expect((await t.api("GET", "/api/v1/auth/me", undefined, "localOnMain")).status).toBe(401);
    expect((await t.api("GET", "/api/v1/tailscale/status", undefined, "localOnMain")).status).toBe(401);
    expect((await con("GET", "/api/v1/auth/me", { sid: t.cookies["admin"] })).status).toBe(401);
    expect((await con("GET", "/api/v1/tailscale/status", { sid: t.cookies["admin"] })).status).toBe(401);
    // the main cookie name means nothing on the console, even with a console session in it
    expect((await con("GET", "/api/v1/auth/me", { headers: { cookie: `segap_sid=${t.cookies["admin"]}` } })).status).toBe(401);
    expect((await con("GET", "/api/v1/auth/me", { headers: { cookie: `segap_sid=${sids["admin"]}` } })).status).toBe(401);
    expect((await t.api("GET", "/api/v1/auth/me")).status).toBe(200);
  });

  it("sessionUser checks the scope", async () => {
    const id = (await t.ctx.db.query("SELECT id FROM users WHERE username = 'admin2'")).rows[0].id as string;
    const main = await createSession(t.ctx.db, id, 1, "127.0.0.1", "test");
    const local = await createSession(t.ctx.db, id, 1, "127.0.0.1", "test", "local");
    expect((await sessionUser(t.ctx.db, main))?.username).toBe("admin2");
    expect((await sessionUser(t.ctx.db, main, "main"))?.username).toBe("admin2");
    expect(await sessionUser(t.ctx.db, main, "local")).toBeNull();
    expect((await sessionUser(t.ctx.db, local, "local"))?.username).toBe("admin2");
    expect(await sessionUser(t.ctx.db, local)).toBeNull();
    // the column refuses other scopes
    await expect(t.ctx.db.query("UPDATE sessions SET scope = 'other' WHERE user_id = $1", [id])).rejects.toThrow(/check constraint/);
  });

  it("logout ends the console session and clears its cookie", async () => {
    const r = await con("POST", "/api/v1/auth/login", { body: ADMIN, headers: withCode() });
    const sid = localSid(r)!;
    const out = await con("POST", "/api/v1/auth/logout", { sid });
    expect(out.status).toBe(200);
    expect(String(out.headers["set-cookie"])).toMatch(/^segap_local_sid=;/);
    expect((await con("GET", "/api/v1/auth/me", { sid })).status).toBe(401);
    // the other console session and the main one stay
    expect((await con("GET", "/api/v1/auth/me", { sid: sids["admin"] })).status).toBe(200);
    expect((await t.api("GET", "/api/v1/auth/me")).status).toBe(200);
  });
});

describe("local console: rate limit and logging", () => {
  it("logins with the code are rate limited; failed codes are logged at most once a minute", async () => {
    const lines: string[] = [];
    const stream = { write: (l: string) => void lines.push(l) };
    const own = await buildLocalConsole(t.ctx, { code: "other-c0de", logger: { level: "warn", stream } });
    await own.listen({ host: "127.0.0.1", port: 0 });
    cleanup.push(() => own.close());
    const at = (own.server.address() as AddressInfo).port;
    const login = (headers: Record<string, string>) =>
      raw(at, "POST", "/api/v1/auth/login", { body: { ...ADMIN, password: "not-the-password" }, headers });
    for (let i = 0; i < 5; i++) expect((await login({})).status).toBe(403);
    expect((await login(withCode(CODE))).status).toBe(403);
    expect(lines.filter((l) => l.includes("without the current console code"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("other-c0de");
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await login(withCode("other-c0de"))).status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401));
    const limited = await login(withCode("other-c0de"));
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe("rate_limited");
  });
});

/* ---------------------------------------------------------------- tools */

describe("tscheck", () => {
  const cfg = (over: Partial<ToolConfig> = {}): ToolConfig => ({
    publicUrl: TS_ORIGIN, tsHelper: helperPath, tsApiUrl: "https://api.tailscale.com", localPort: 8081, localHost: "auto",
    localUrl: "http://127.0.0.1:8081", ...over,
  });
  const nics = { eth0: [{ address: "172.18.0.2", family: "IPv4", internal: false } as os.NetworkInterfaceInfo] };
  async function check(o: Partial<Parameters<typeof runTsCheck>[0]> = {}) {
    const lines: string[] = [];
    const code = await runTsCheck({ cfg: cfg(), ifaces: nics, probe: async () => true, codeFile: join(tmpdir(), "segap-lc-none"),
      ...o, out: (l) => lines.push(l) });
    return { code, lines };
  }

  it("all good: helper, tailscaled, Running, no settings changed by hand, the URL, the console link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "segap-lc-tscheck-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    await writeConsoleCode("abc123", join(dir, "code"));
    const r = await check({ codeFile: join(dir, "code") });
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([
      `helper ${helperPath}: ok`,
      "tailscaled: ok (Tailscale 1.104.7-tfake)",
      `state: Running (segap-mgmt.tail0000.ts.net, ${FAKE_SELF.TailscaleIPs!.join(", ")})`,
      "settings changed by hand (reset at the next login): none",
      "MGMT_PUBLIC_URL matches the HTTPS address: yes",
      "local console listener: 172.18.0.2:8081 (publish it with: docker compose --profile console up -d console)",
      "local console: http://127.0.0.1:8081/#code=abc123",
    ]);
  });

  it("names settings changed by hand, another public URL, a listener that does not answer, no code", async () => {
    const before = { ...ts.prefs };
    ts.prefs = { ...ts.prefs, ShieldsUp: true, AdvertiseRoutes: ["192.0.2.0/24"], Hostname: "renamed" };
    try {
      const r = await check({ cfg: cfg({ publicUrl: "https://segap-mgmt.example.ts.net" }), probe: async () => false, hostname: "segap-mgmt" });
      expect(r.code).toBe(0);
      expect(r.lines).toContain("settings changed by hand (reset at the next login): ShieldsUp, AdvertiseRoutes, Hostname");
      expect(r.lines).toContain(
        `MGMT_PUBLIC_URL matches the HTTPS address: no: MGMT_PUBLIC_URL is https://segap-mgmt.example.ts.net, but this server's address is ${TS_ORIGIN}`);
      expect(r.lines).toContain("local console listener: 172.18.0.2:8081, not answering: see docker compose logs server");
      expect(r.lines).toContain("local console: no console code (the server writes one when it starts the console)");
    } finally {
      ts.prefs = before;
    }
  });

  it("logged out: prints the login link; the console off or without eth0", async () => {
    const was = { state: ts.state, authUrl: ts.authUrl };
    ts.state = "NeedsLogin";
    ts.authUrl = LINK;
    try {
      const r = await check({ cfg: cfg({ localPort: 0 }) });
      expect(r.code).toBe(0);
      expect(r.lines).toContain(`state: NeedsLogin: log in at ${LINK}`);
      expect(r.lines).toContain("MGMT_PUBLIC_URL matches the HTTPS address: unknown (no HTTPS address while not logged in)");
      expect(r.lines.at(-1)).toBe("local console listener: off (MGMT_LOCAL_PORT is 0)");
      const noEth = await check({ ifaces: {} });
      expect(noEth.lines.at(-1)).toBe("local console listener: none (no IPv4 address on eth0 (set MGMT_LOCAL_HOST))");
    } finally {
      Object.assign(ts, was);
    }
  });

  it("exits 1 when the helper or tailscaled is not answering, or there is no helper", async () => {
    const gone = testSocketPath("lc-gone");
    const h = await check({ cfg: cfg({ tsHelper: gone }) });
    expect(h.code).toBe(1);
    expect(h.lines[0]).toMatch(new RegExp(`^helper ${gone.replace(/\\/g, "\\\\")}: not answering \\((ENOENT|ECONNREFUSED)\\): run docker compose up -d`));
    expect(h.lines.some((l) => l.startsWith("state:"))).toBe(false);
    expect(h.lines.at(-1)).toMatch(/^local console/);
    const none = await check({ cfg: cfg({ tsHelper: "" }) });
    expect(none.code).toBe(1);
    expect(none.lines[0]).toMatch(/^helper: not configured \(MGMT_TS_HELPER is empty/);
    ts.hang.add("status");
    try {
      // the helper answers 503 when tailscaled does not answer within its timeout
      const d = await check();
      expect(d.code).toBe(1);
      expect(d.lines[0]).toBe(`helper ${helperPath}: ok`);
      expect(d.lines[1]).toMatch(/^tailscaled: not answering \(.+\): it is starting or restarting; see docker compose logs tailscale$/);
    } finally {
      ts.hang.delete("status");
    }
  });

  it("a tailscaled that does not answer is reported as tailscaled, not the helper, with the production timeouts", async () => {
    // tshelper as tools/tshelper.ts makes it (LocalAPI timeout 10 s, the default answer limits), and tscheck's own client
    const own = createHelperServer({ local: new LocalApi({ socketPath: ts.path }), log: () => {} });
    const path = testSocketPath("lc-prod");
    await listenOn(own, path);
    ts.hang.add("status");
    try {
      const d = await check({ cfg: cfg({ tsHelper: path }) });
      expect(d.code).toBe(1);
      expect(d.lines[0]).toBe(`helper ${path}: ok`);
      expect(d.lines[1]).toBe("tailscaled: not answering (timeout): it is starting or restarting; see docker compose logs tailscale");
    } finally {
      ts.hang.delete("status");
      own.closeAllConnections();
      await new Promise<void>((r) => own.close(() => r()));
    }
  });

  it("the program: exits 1 with \"helper … not answering\" when there is no helper", async () => {
    const gone = testSocketPath("lc-tool");
    const child = spawn(process.execPath, ["--import", "tsx", "src/tools/tscheck.ts"], {
      cwd: API_DIR, stdio: ["ignore", "pipe", "pipe"],
      env: { ...env(), MGMT_TS_HELPER: gone, MGMT_LOCAL_PORT: "0" },
    });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const code = await new Promise<number | null>((r) => child.on("exit", (c) => r(c)));
    expect(out).toContain(`helper ${gone}: not answering (`);
    expect(out).toContain("local console listener: off (MGMT_LOCAL_PORT is 0)");
    expect(code).toBe(1);
  });
});

describe("tools/consoleproxy.ts", () => {
  it("forwards each connection to <host> <port>, and stops on a signal", async () => {
    const target = http.createServer((req, res) => res.end(`via proxy: ${req.method} ${req.url} host=${req.headers.host}`));
    await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
    cleanup.push(() => new Promise((r) => target.close(r)));
    const tport = (target.address() as AddressInfo).port;
    const child = spawn(process.execPath, ["--import", "tsx", "src/tools/consoleproxy.ts", "127.0.0.1", String(tport), "0"], {
      cwd: API_DIR, stdio: ["ignore", "pipe", "pipe"],
    });
    cleanup.push(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const exited = new Promise<number | null>((r) => child.on("exit", (c) => r(c)));
    await expect.poll(() => out, { timeout: 30_000 }).toMatch(/listening on 0\.0\.0\.0:\d+, forwarding to 127\.0\.0\.1:\d+/);
    expect(out).toContain(`forwarding to 127.0.0.1:${tport}`);
    const pport = Number(/listening on 0\.0\.0\.0:(\d+)/.exec(out)![1]);
    // the Host header passes unchanged (the console checks it)
    const r = await raw(pport, "GET", "/x?y=1", { headers: { host: "127.0.0.1:8081" } });
    expect(r.text).toBe("via proxy: GET /x?y=1 host=127.0.0.1:8081");
    // several at once
    const many = await Promise.all([1, 2, 3].map((i) => raw(pport, "GET", `/n${i}`)));
    expect(many.map((m) => m.text.split(" ")[3])).toEqual(["/n1", "/n2", "/n3"]);
    // a target that does not answer: the client's connection is closed, the proxy stays up and forwards again
    target.closeAllConnections();
    await new Promise((res) => target.close(res));
    await expect(raw(pport, "GET", "/down")).rejects.toThrow();
    await expect.poll(() => out).toMatch(/127\.0\.0\.1:\d+ not answering \(ECONNREFUSED\)/);
    const again = http.createServer((_req, res) => res.end("back"));
    await new Promise<void>((r) => again.listen(tport, "127.0.0.1", () => r()));
    cleanup.push(() => new Promise((r) => again.close(r)));
    expect((await raw(pport, "GET", "/up")).text).toBe("back");
    expect(child.exitCode).toBeNull();
    if (process.platform !== "win32") {
      child.kill("SIGTERM");
      expect(await exited).toBe(0);
      expect(out).toContain("console proxy stopping (SIGTERM)");
    } else {
      child.kill();
      await exited;
    }
  });

  it("refuses a bad command line", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/tools/consoleproxy.ts", "netns"], { cwd: API_DIR, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stderr.on("data", (c: Buffer) => (out += c.toString("utf8")));
    expect(await new Promise<number | null>((r) => child.on("exit", (c) => r(c)))).toBe(2);
    expect(out).toContain("usage: node api/dist/tools/consoleproxy.js <host> <port> [listen port]");
  });
});
