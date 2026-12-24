/*
 * tshelper: the LocalAPI client's allow-list, the helper's preconditions and request bodies, the auth-key
 * login sequence, that no key or login link leaks into its log lines or errors, the server's TsHelper client,
 * and the tools/tshelper.ts entry point. The helper runs in-process (createHelperServer) on a named pipe
 * (Windows) or a socket file (elsewhere), against the fake tailscaled. No database.
 */
import { spawn } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AUTH_KEY_PATTERN, createHelperServer, HELPER_BODY_LIMIT, runnablePrefs } from "../src/tailscale/helper.js";
import { HELPER_WAIT_MS, TsHelper, TsHelperError, TsStateError, TsUnavailable } from "../src/tailscale/helperclient.js";
import { LOCALAPI_PATHS, LOCALAPI_REQUESTS, LocalApi, LocalApiError, TailscaledDown, unmapAddress } from "../src/tailscale/localapi.js";
import { HELPER_ANSWER_MS, redactSecrets, type HelperLimits, type WhoIs } from "../src/tailscale/types.js";
import { FAKE_PREFS, startFakeTailscaled, testSocketPath, type FakeTailscaled, type FakeTailscaledOptions } from "./fakes/tailscaled.js";

// synthetic, built at run time so secret scanners leave this file alone
const KEY = ["tskey", "auth", "kFAKE1CNTRL", "s3cr3tPartNotReal0"].join("-");
const KEY_SECRET = "s3cr3tPartNotReal0";
const LOGIN_URL = "https://login.tailscale.com/a/" + "f4k3l1nk0123";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Raw {
  status: number;
  text: string;
  json: any;
}

/** One request to a socket, as the server or anything else on it would send it. */
function raw(socketPath: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Raw> {
  const data = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath, method, path, agent: false,
        headers: { ...(data !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

interface Rig {
  ts: FakeTailscaled;
  local: LocalApi;
  /** The helper's socket. */
  path: string;
  logs: string[];
  client: TsHelper;
  /** Every helper answer's text, for the leak checks. */
  answers: string[];
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Raw>;
  clock: { t: number };
}

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

function listenOn(server: http.Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
}

async function rig(o: FakeTailscaledOptions = {}, h: {
  keyLoginTimeoutMs?: number; localTimeoutMs?: number; clientTimeoutMs?: number; answerMs?: HelperLimits;
} = {}): Promise<Rig> {
  const ts = await startFakeTailscaled(o);
  const local = new LocalApi({ socketPath: ts.path, timeoutMs: h.localTimeoutMs ?? 2000 });
  const logs: string[] = [];
  const clock = { t: 1_000_000 };
  const server = createHelperServer({
    local, log: (l) => logs.push(l), keyLoginTimeoutMs: h.keyLoginTimeoutMs ?? 3000, answerMs: h.answerMs, now: () => clock.t,
  });
  const path = testSocketPath("tsh");
  await listenOn(server, path);
  open.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await ts.close();
  });
  const answers: string[] = [];
  return {
    ts, local, path, logs, clock, answers,
    client: new TsHelper({ socketPath: path, timeoutMs: h.clientTimeoutMs ?? 5000 }),
    call: async (method, p, body, headers) => {
      const r = await raw(path, method, p, body, headers);
      answers.push(r.text);
      return r;
    },
  };
}

const RUNNING: FakeTailscaledOptions = { state: "Running", haveNodeKey: true };

/* ---------------------------------------------------------------- LocalApi */

describe("LocalApi (tailscaled's socket, helper only)", () => {
  it("sends Host: local-tailscaled.sock and no Origin or Referer (the fake refuses them as tailscaled does)", async () => {
    const r = await rig();
    const st = await r.local.status(false);
    expect(st.BackendState).toBe("NeedsLogin");
    const req = r.ts.requests[0]!;
    expect(req.path).toBe("status?peers=false");
    expect(req.headers.host).toBe("local-tailscaled.sock");
    expect(req.headers.origin).toBeUndefined();
    expect(req.headers.referer).toBeUndefined();
    // what LocalAPI does with other requests
    expect((await raw(r.ts.path, "GET", "/localapi/v0/status", undefined, { Host: "localhost" })).status).toBe(403);
    expect((await raw(r.ts.path, "GET", "/localapi/v0/status", undefined, { Host: "local-tailscaled.sock", Origin: "http://evil.example" })).status).toBe(403);
    expect((await raw(r.ts.path, "GET", "/localapi/v0/status", undefined, { Host: "local-tailscaled.sock", Referer: "http://evil.example/" })).status).toBe(403);
  });

  it("allows only the requests the helper needs, each with its methods (serve-config: read and written for the Funnel)", async () => {
    const r = await rig();
    expect([...LOCALAPI_PATHS].sort()).toEqual(["login-interactive", "logout", "prefs", "serve-config", "start", "status", "watch-ipn-bus", "whois"]);
    expect(Object.keys(LOCALAPI_REQUESTS).sort()).toEqual([...LOCALAPI_PATHS].sort());
    expect(LOCALAPI_REQUESTS["serve-config"]).toEqual(["GET", "POST"]);
    for (const p of LOCALAPI_PATHS) if (p !== "serve-config") expect(LOCALAPI_REQUESTS[p], p).toHaveLength(1);
    const refused: [string, string][] = [
      ["GET", "cert/segap-mgmt.tail0000.ts.net?type=pair"], // the TLS private key
      ["PATCH", "serve-config"],
      ["DELETE", "serve-config"],
      ["POST", "serve-config/../prefs"],
      ["POST", "prefs"], // a settings change (PATCH is not even a possible method)
      ["PATCH", "prefs"],
      ["POST", "check-prefs"],
      ["GET", "start"],
      ["GET", "logout"],
      ["POST", "status"],
      ["POST", "debug/rebind"],
      ["POST", "shutdown"],
      ["GET", "tka/status"],
      ["GET", "status/../cert/x"],
      ["GET", "./status"],
      ["GET", ""],
      ["GET", "constructor"],
      ["GET", "__proto__"],
    ];
    for (const [m, p] of refused) {
      await expect(r.local.call(m as "GET", p), `${m} ${p}`).rejects.toThrow(/not allowed/);
    }
    expect(r.ts.requests).toEqual([]);
    // the allowed ones go through
    expect((await r.local.call("GET", "prefs")).status).toBe(200);
  });

  it("reports a missing socket and a silent tailscaled as TailscaledDown", async () => {
    const gone = new LocalApi({ socketPath: testSocketPath("none"), timeoutMs: 500 });
    const e1 = await gone.status(false).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(TailscaledDown);
    expect((e1 as TailscaledDown).detail).toBe("ENOENT");
    const r = await rig({}, { localTimeoutMs: 300 });
    r.ts.hang.add("status");
    const e2 = await r.local.status(false).catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(TailscaledDown);
    expect((e2 as TailscaledDown).detail).toBe("timeout");
    // a connection that breaks mid-way
    await r.ts.close();
    const e3 = await r.local.prefs().catch((e: unknown) => e);
    expect(e3).toBeInstanceOf(TailscaledDown);
  });

  it("within(): every request gives up at the limit, however long the timeout, and nothing is sent after it", async () => {
    const r = await rig({}, { localTimeoutMs: 10_000 });
    r.ts.hang.add("status");
    const bounded = r.local.within(300);
    const t0 = Date.now();
    const e = await bounded.status(false).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TailscaledDown);
    expect((e as TailscaledDown).detail).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(2_000);
    // the limit has passed: refused at once, without a request
    const sent = r.ts.requests.length;
    await expect(bounded.prefs()).rejects.toMatchObject({ detail: "timeout" });
    await expect(bounded.start({ UpdatePrefs: {} })).rejects.toBeInstanceOf(TailscaledDown);
    await expect(bounded.watch(2, () => {}, new AbortController().signal)).rejects.toBeInstanceOf(TailscaledDown);
    await sleep(200); // time for anything sent to arrive
    expect(r.ts.requests.length).toBe(sent);
    // the LocalApi it came from has no such limit
    expect((await r.local.prefs())["WantRunning"]).toBeDefined();
  });

  it("whois: no match is null, and ::ffff: is stripped before asking", async () => {
    const who: WhoIs = { Node: { StableID: "nPHONE1CNTRL", Name: "pixel.tail0000.ts.net.", Addresses: ["100.1.2.3/32"], Hostinfo: { Hostname: "pixel", OS: "android" } } };
    const r = await rig({ whois: { "100.1.2.3": who } });
    expect(await r.local.whois("::ffff:100.1.2.3")).toEqual(who);
    expect(r.ts.requests.at(-1)!.path).toBe("whois?addr=100.1.2.3");
    expect(await r.local.whois("100.64.9.9")).toBeNull();
    expect(unmapAddress("::FFFF:100.1.2.3")).toBe("100.1.2.3");
    expect(unmapAddress("fd7a:115c:a1e0::1")).toBe("fd7a:115c:a1e0::1");
    expect(unmapAddress("::ffff:abcd")).toBe("::ffff:abcd");
  });

  it("turns error answers into LocalApiError, with keys and login links redacted", async () => {
    const r = await rig();
    r.ts.failNext.set("prefs", { status: 500, text: `backend error with ${KEY} at ${LOGIN_URL}` });
    const e = await r.local.prefs().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LocalApiError);
    expect((e as LocalApiError).status).toBe(500);
    expect((e as Error).message).toContain("backend error");
    expect((e as Error).message).not.toContain(KEY_SECRET);
    expect((e as Error).message).not.toContain(LOGIN_URL);
  });

  it("streams the IPN bus until aborted; a dropped connection is TailscaledDown", async () => {
    const r = await rig({ authUrl: LOGIN_URL });
    const got: Record<string, unknown>[] = [];
    const ac = new AbortController();
    const done = r.local.watch(2, (n) => got.push(n), ac.signal);
    await expect.poll(() => got.length).toBe(1);
    expect(got[0]).toMatchObject({ State: 2, BrowseToURL: LOGIN_URL });
    r.ts.notify({ State: 6 });
    await expect.poll(() => got.length).toBe(2);
    ac.abort();
    await expect(done).resolves.toBeUndefined();

    const broken = r.local.watch(2, () => {}, new AbortController().signal);
    await expect.poll(() => r.ts.requests.filter((q) => q.path.startsWith("watch-ipn-bus")).length).toBe(2);
    await r.ts.close();
    await expect(broken).rejects.toBeInstanceOf(TailscaledDown);
    // an already aborted signal never connects
    const before = r.ts.requests.length;
    const a2 = new AbortController();
    a2.abort();
    await expect(r.local.watch(2, () => {}, a2.signal)).resolves.toBeUndefined();
    expect(r.ts.requests.length).toBe(before);
  });
});

/* ---------------------------------------------------------------- helper: reads */

describe("tshelper reads", () => {
  it("passes status through, with or without peers", async () => {
    const peer = { ...{ ID: "nPEER1CNTRL", PublicKey: "nodekey:aa", HostName: "laptop", DNSName: "laptop.tail0000.ts.net.", OS: "windows" },
      TailscaleIPs: ["100.101.0.2"], Online: true };
    const r = await rig({ ...RUNNING, peers: { "nodekey:aa": peer } });
    const a = await r.call("GET", "/v1/status?peers=0");
    expect(a.status).toBe(200);
    expect(a.json.BackendState).toBe("Running");
    expect(a.json.Self.ID).toBe("nFAKESELF1CNTRL");
    expect(a.json.Peer).toBeNull();
    const b = await r.call("GET", "/v1/status?peers=1");
    expect(b.json.Peer["nodekey:aa"].HostName).toBe("laptop");
    expect(r.ts.requests.map((q) => q.path)).toEqual(["status?peers=false", "status"]);
  });

  it("whois checks the address and answers 404 for no match", async () => {
    const who: WhoIs = { Node: { StableID: "nPHONE1CNTRL", Name: "pixel.tail0000.ts.net.", Addresses: ["100.1.2.3/32"] } };
    const r = await rig({ whois: { "100.1.2.3": who } });
    expect((await r.call("GET", "/v1/whois?addr=" + encodeURIComponent("::ffff:100.1.2.3"))).json).toEqual(who);
    expect((await r.call("GET", "/v1/whois?addr=100.64.0.9")).status).toBe(404);
    for (const bad of ["", "nodekey:abc", "100.1.2.3:80", "example.org", "100.1.2.3&proto=tcp"]) {
      const a = await r.call("GET", "/v1/whois?addr=" + encodeURIComponent(bad));
      expect(a.status, bad).toBe(400);
      expect(a.json.error).toBe("invalid");
    }
    // only the two good addresses reached tailscaled
    expect(r.ts.requests.map((q) => q.path)).toEqual(["whois?addr=100.1.2.3", "whois?addr=100.64.0.9"]);
  });

  it("passes prefs through and reports health", async () => {
    const r = await rig();
    expect((await r.call("GET", "/v1/prefs")).json).toEqual({ ...FAKE_PREFS, Config: null });
    expect((await r.call("GET", "/v1/healthz")).json).toEqual({ ok: true, tailscaled: true });
    await r.ts.close();
    expect((await r.call("GET", "/v1/healthz")).json).toEqual({ ok: true, tailscaled: false });
    const down = await r.call("GET", "/v1/status?peers=0");
    expect(down.status).toBe(503);
    expect(down.json.error).toBe("tailscaled");
  });
});

/* ---------------------------------------------------------------- helper: preconditions */

describe("tshelper preconditions", () => {
  it("refuses each change outside its state, before sending anything", async () => {
    const r = await rig(RUNNING);
    for (const [path, body] of [["/v1/login/key", { key: KEY }], ["/v1/login/link", { fresh: true }], ["/v1/login/link", {}], ["/v1/resume", {}]] as const) {
      const a = await r.call("POST", path, body);
      expect(a.status, path).toBe(409);
      expect(a.json).toMatchObject({ error: "state", state: "Running" });
    }
    r.ts.state = "NeedsLogin";
    r.ts.haveNodeKey = false;
    expect((await r.call("POST", "/v1/logout")).json).toMatchObject({ error: "state", state: "NeedsLogin" });
    expect((await r.call("POST", "/v1/resume")).json).toMatchObject({ error: "state", state: "NeedsLogin" });
    r.ts.state = "NeedsMachineAuth";
    for (const path of ["/v1/login/key", "/v1/login/link", "/v1/logout", "/v1/resume"]) {
      expect((await r.call("POST", path, path === "/v1/login/key" ? { key: KEY } : {})).status, path).toBe(409);
    }
    expect(r.ts.writes()).toEqual([]);
    expect(r.logs.some((l) => /^login\/key: refused \(state Running\)$/.test(l))).toBe(true);
  });

  it("runs one change at a time: a second one gets 409 busy, reads still work", async () => {
    const r = await rig(RUNNING, { localTimeoutMs: 800 });
    r.ts.hang.add("status");
    const first = r.call("POST", "/v1/logout");
    await expect.poll(() => r.ts.requests.length).toBe(1);
    const second = await r.call("POST", "/v1/resume");
    expect(second.status).toBe(409);
    expect(second.json.error).toBe("busy");
    expect((await r.call("GET", "/v1/prefs")).status).toBe(200);
    const a = await first;
    expect(a.status).toBe(503); // tailscaled did not answer in time
    expect(a.json).toMatchObject({ error: "tailscaled", detail: "timeout" });
    r.ts.hang.clear();
    expect((await r.call("POST", "/v1/logout")).status).toBe(204); // the lock was released
  });

  it("refuses bodies over 4 KB with 413, also when sent in chunks", async () => {
    const r = await rig();
    const big = { key: KEY, pad: "x".repeat(HELPER_BODY_LIMIT) };
    const a = await r.call("POST", "/v1/login/key", big);
    expect(a.status).toBe(413);
    expect(a.json.error).toBe("too_large");
    const chunked = await new Promise<number>((resolve, reject) => {
      const req = http.request({ socketPath: r.path, method: "POST", path: "/v1/login/link", agent: false, headers: { "Content-Type": "application/json" } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      req.write('{"fresh":true,"pad":"');
      req.write("y".repeat(3000));
      req.write("y".repeat(3000));
      req.end('"}');
    });
    expect(chunked).toBe(413);
    // a body just under the limit is fine
    const ok = await r.call("POST", "/v1/login/link", { fresh: false, pad: "z".repeat(HELPER_BODY_LIMIT - 40) });
    expect(ok.status).toBe(204);
    expect(r.ts.writes()).toEqual(["login-interactive"]);
  });

  it("answers 404 for unknown paths and methods", async () => {
    const r = await rig();
    for (const [m, p] of [["GET", "/"], ["GET", "/v1/cert"], ["POST", "/v1/prefs"], ["GET", "/v1/logout"], ["POST", "/v1/status"], ["PATCH", "/v1/prefs"],
      ["POST", "/v1/login"], ["POST", "/v1/login/key/x"], ["POST", "/localapi/v0/start"], ["GET", "/v1/constructor"]] as const) {
      const a = await r.call(m, p, m === "GET" ? undefined : {});
      expect(a.status, `${m} ${p}`).toBe(404);
      expect(a.json.error).toBe("not_found");
    }
    expect(r.ts.requests).toEqual([]);
  });

  it("refuses a key in the wrong format with 400, and bodies that are not a JSON object", async () => {
    const r = await rig();
    const bad = [undefined, "", 42, KEY + " ", " " + KEY, KEY + "\n", ["tskey", "client", "kX", "s"].join("-"), ["tskey", "api", "kX", "s"].join("-"),
      "tskey-auth-onlyonepart", ["tskey", "auth", "k-X", "s"].join("-"), `${KEY}-extra`, "file:/run/key"];
    for (const key of bad) {
      const a = await r.call("POST", "/v1/login/key", key === undefined ? {} : { key });
      expect(a.status, String(key)).toBe(400);
      expect(a.json.error).toBe("invalid");
    }
    expect(AUTH_KEY_PATTERN.test(KEY)).toBe(true);
    for (const body of ["{not json", "[1,2]", '"text"', "null"]) {
      const a = await r.call("POST", "/v1/login/link", body);
      expect(a.status, body).toBe(400);
    }
    expect(r.ts.writes()).toEqual([]);
  });
});

/* ---------------------------------------------------------------- helper: request bodies */

describe("tshelper builds every body itself", () => {
  const PREFS = { ...FAKE_PREFS, OperatorUser: "", WantRunning: false, LoggedOut: true, Config: { PrivateNodeKey: "privkey:00" } };

  it("runnablePrefs: the current settings without Config, running and logged in, nothing else changed", () => {
    const p = { ...PREFS };
    const q = runnablePrefs(p);
    expect(q).not.toHaveProperty("Config");
    expect(q).toMatchObject({ WantRunning: true, LoggedOut: false, OperatorUser: "", ControlURL: FAKE_PREFS["ControlURL"], Hostname: "segap-mgmt" });
    expect(Object.keys(q).sort()).toEqual(Object.keys(p).filter((k) => k !== "Config").sort());
    expect(p).toEqual(PREFS); // not changed in place
  });

  it("a fresh login link restarts with the current settings, then asks for a link: a new one", async () => {
    const r = await rig({ prefs: PREFS, authUrl: LOGIN_URL });
    const a = await r.call("POST", "/v1/login/link", { fresh: true });
    expect(a.status).toBe(204);
    expect(r.ts.writes()).toEqual(["start", "login-interactive"]);
    expect(r.ts.starts()[0]).toEqual({ UpdatePrefs: runnablePrefs(PREFS) });
    const st = await r.client.status(false);
    expect(st.AuthURL).toMatch(/^https:\/\/login\.tailscale\.com\/a\//);
    expect(st.AuthURL).not.toBe(LOGIN_URL);
    expect(r.logs).toContain("login/link: fresh=true: ok");
  });

  it("a login link that is already there is left alone; none yet: only login-interactive", async () => {
    const r = await rig({ authUrl: LOGIN_URL });
    expect((await r.call("POST", "/v1/login/link", { fresh: false })).status).toBe(204);
    expect(r.ts.writes()).toEqual([]);
    r.ts.authUrl = "";
    expect((await r.call("POST", "/v1/login/link", {})).status).toBe(204);
    expect(r.ts.writes()).toEqual(["login-interactive"]);
    expect(r.ts.authUrl).not.toBe("");
  });

  it("ignores settings in the caller's body: UpdatePrefs, ControlURL, AuthKey", async () => {
    const evil = { UpdatePrefs: { ControlURL: "https://control.evil.example", RunSSH: true, OperatorUser: "nobody" },
      ControlURL: "https://control.evil.example", AuthKey: KEY, Prefs: { ShieldsUp: true } };
    const r = await rig({ prefs: PREFS });
    expect((await r.call("POST", "/v1/login/link", { fresh: true, ...evil })).status).toBe(204);
    r.ts.state = "Stopped";
    r.ts.haveNodeKey = true;
    expect((await r.call("POST", "/v1/resume", evil)).status).toBe(204);
    r.ts.state = "NeedsLogin";
    r.ts.haveNodeKey = false;
    expect((await r.call("POST", "/v1/login/key", { key: KEY, ...evil })).json).toEqual({ ok: true, state: "Running" });
    const starts = r.ts.starts();
    expect(starts).toHaveLength(3);
    // each start carries the settings tailscaled had, made runnable, and only the key login carries a key
    expect(starts[0]).toEqual({ UpdatePrefs: runnablePrefs(PREFS) });
    expect(starts[1]).toEqual({ UpdatePrefs: runnablePrefs(runnablePrefs(PREFS)) });
    expect(starts[2]).toEqual({ AuthKey: KEY, UpdatePrefs: runnablePrefs(runnablePrefs(PREFS)) });
    expect(JSON.stringify(starts)).not.toContain("evil");
    expect(JSON.stringify(starts)).not.toContain("nobody");
  });

  it("asks tailscaled for a login link at most once every 3 s", async () => {
    const r = await rig();
    expect((await r.call("POST", "/v1/login/link", { fresh: true })).status).toBe(204);
    r.clock.t += 2999;
    const a = await r.call("POST", "/v1/login/link", { fresh: true });
    expect(a.status).toBe(409);
    expect(a.json.error).toBe("busy");
    r.clock.t += 1;
    expect((await r.call("POST", "/v1/login/link", { fresh: true })).status).toBe(204);
    expect(r.ts.writes()).toEqual(["start", "login-interactive", "start", "login-interactive"]);
  });

  it("resume turns a stopped Tailscale back on; logout logs out a running one", async () => {
    const r = await rig({ state: "Stopped", haveNodeKey: true, prefs: { ...FAKE_PREFS, WantRunning: false } });
    expect((await r.call("POST", "/v1/resume")).status).toBe(204);
    expect(r.ts.starts()).toEqual([{ UpdatePrefs: { ...runnablePrefs(FAKE_PREFS), WantRunning: true } }]);
    expect(r.ts.state).toBe("Running");
    expect((await r.call("POST", "/v1/logout")).status).toBe(204);
    expect(r.ts.writes()).toEqual(["start", "logout"]);
    expect(r.ts.state).toBe("NeedsLogin");
    expect(r.logs).toEqual(["resume: ok", "logout: ok"]);
  });
});

/* ---------------------------------------------------------------- helper: auth-key login */

describe("tshelper auth-key login", () => {
  it("without a node key: start with the key, then login-interactive -> Running", async () => {
    const r = await rig({ prefs: { ...FAKE_PREFS, LoggedOut: true } });
    const a = await r.call("POST", "/v1/login/key", { key: KEY });
    expect(a.status).toBe(200);
    expect(a.json).toEqual({ ok: true, state: "Running" });
    expect(r.ts.writes()).toEqual(["start", "login-interactive"]);
    expect(r.ts.starts()[0]).toEqual({ AuthKey: KEY, UpdatePrefs: runnablePrefs({ ...FAKE_PREFS, LoggedOut: true }) });
    // the watch was open before the key went out
    const order = r.ts.requests.map((q) => q.path.split("?")[0]);
    expect(order.indexOf("watch-ipn-bus")).toBeLessThan(order.indexOf("start"));
    expect(r.logs).toEqual(["login/key: Running"]);
  });

  it("with a node key (an expired one): start only, no login-interactive", async () => {
    const r = await rig({ haveNodeKey: true });
    expect((await r.call("POST", "/v1/login/key", { key: KEY })).json).toEqual({ ok: true, state: "Running" });
    expect(r.ts.writes()).toEqual(["start"]);
  });

  it("waiting for approval is a success: NeedsMachineAuth", async () => {
    const r = await rig({ onStart: () => "machineauth" });
    expect((await r.call("POST", "/v1/login/key", { key: KEY })).json).toEqual({ ok: true, state: "NeedsMachineAuth" });
    expect(r.logs).toEqual(["login/key: NeedsMachineAuth"]);
  });

  it("a refused key: tailscaled is told to stop retrying it (a start without a key), and the result says why", async () => {
    const r = await rig({ prefs: { ...FAKE_PREFS, LoggedOut: true }, onStart: () => "error:invalid key: unable to validate API key" });
    const a = await r.call("POST", "/v1/login/key", { key: KEY });
    expect(a.status).toBe(200);
    expect(a.json).toEqual({ ok: false, restarted: false, message: "invalid key: unable to validate API key" });
    expect(r.ts.writes()).toEqual(["start", "login-interactive", "start"]);
    const [withKey, without] = r.ts.starts();
    expect(withKey!["AuthKey"]).toBe(KEY);
    expect(without).toEqual({ UpdatePrefs: withKey!["UpdatePrefs"] });
    const retries = r.ts.retries;
    await sleep(200);
    expect(r.ts.retries).toBe(retries); // stopped
    expect(r.logs).toEqual(["login/key: failed: invalid key: unable to validate API key"]);
  });

  it("the Tailscale container dying during the login: restarted", async () => {
    const r = await rig({ onStart: () => "crash" });
    const a = await r.call("POST", "/v1/login/key", { key: KEY });
    expect(a.json).toEqual({ ok: false, restarted: true, message: "the Tailscale container restarted during the login (the key was probably refused)" });
  });

  it("gives up after the timeout without an answer", async () => {
    const r = await rig({ onStart: () => "none" }, { keyLoginTimeoutMs: 1000 });
    const t0 = Date.now();
    const a = await r.call("POST", "/v1/login/key", { key: KEY });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(a.json).toEqual({ ok: false, restarted: false, message: "no answer from Tailscale within 1 s" });
    expect(r.ts.writes()).toEqual(["start", "login-interactive"]);
  });

  it("sends the key only once the IPN bus watch is in place (else the result could be missed)", async () => {
    const r = await rig({}, { keyLoginTimeoutMs: 2000 });
    r.ts.watchDelayMs = 300;
    expect((await r.call("POST", "/v1/login/key", { key: KEY })).json).toEqual({ ok: true, state: "Running" });
  });

  it("refuses when the IPN bus shows the state changed after the status was read, without sending the key", async () => {
    const r = await rig();
    r.ts.onRequest = (name) => {
      if (name === "prefs") {
        r.ts.state = "Running";
        r.ts.haveNodeKey = true;
      }
    };
    const a = await r.call("POST", "/v1/login/key", { key: KEY });
    expect(a.status).toBe(409);
    expect(a.json).toMatchObject({ error: "state", state: "Running" });
    expect(r.ts.writes()).toEqual([]);
  });

  it("a key login while tailscaled is gone is 503, and nothing is half done", async () => {
    const r = await rig();
    await r.ts.close();
    const a = await r.call("POST", "/v1/login/key", { key: KEY });
    expect(a.status).toBe(503);
    expect(a.json.error).toBe("tailscaled");
  });
});

/* ---------------------------------------------------------------- leaks */

describe("tshelper never logs or returns a key or a login link in an error", () => {
  it("covers refused keys, tailscaled errors, bad formats and state refusals", async () => {
    const r = await rig({ authUrl: LOGIN_URL, onStart: () => `error:invalid key ${KEY} (see ${LOGIN_URL})` });
    expect((await r.call("POST", "/v1/login/key", { key: KEY })).json.ok).toBe(false);
    r.ts.failNext.set("start", { status: 500, text: `cannot start with ${KEY}; visit ${LOGIN_URL}` });
    expect((await r.call("POST", "/v1/login/key", { key: KEY })).json.ok).toBe(false);
    r.ts.failNext.set("start", { status: 500, text: `cannot start with ${KEY}; visit ${LOGIN_URL}` });
    r.clock.t += 10_000;
    expect((await r.call("POST", "/v1/login/link", { fresh: true })).status).toBe(502);
    r.ts.failNext.set("login-interactive", { status: 500, text: `login failed ${LOGIN_URL} ${KEY}` });
    r.ts.authUrl = "";
    r.clock.t += 10_000;
    expect((await r.call("POST", "/v1/login/link", {})).status).toBe(502);
    expect((await r.call("POST", "/v1/login/key", { key: `${KEY} ` })).status).toBe(400);
    r.ts.state = "Running";
    expect((await r.call("POST", "/v1/login/key", { key: KEY })).status).toBe(409);
    r.ts.failNext.set("whois", { status: 500, text: `whois broke ${KEY}` });
    expect((await r.call("GET", "/v1/whois?addr=100.1.2.3")).status).toBe(502);

    expect(r.logs.length).toBeGreaterThanOrEqual(5);
    const all = [...r.logs, ...r.answers].join("\n");
    expect(all).toContain("tskey-…");
    expect(all).toContain("https://login.tailscale.com/a/…");
    expect(all).not.toContain(KEY_SECRET);
    expect(all).not.toContain("kFAKE1CNTRL");
    expect(all).not.toContain(LOGIN_URL);
    expect(all).not.toMatch(/login\.tailscale\.com\/a\/\w/);
  });

  it("redactSecrets hides every kind of Tailscale key and login links", () => {
    const s = redactSecrets(`a ${KEY} b ${["tskey", "client", "kC1", "sec"].join("-")} c ${["tskey", "api", "kA1", "sec"].join("-")} ${LOGIN_URL}/x`);
    expect(s).toBe("a tskey-… b tskey-… c tskey-… https://login.tailscale.com/a/…/x");
  });
});

/* ---------------------------------------------------------------- TsHelper (the server's client) */

describe("tshelper answers in a fixed time", () => {
  // shorter than HELPER_ANSWER_MS, with the production LocalAPI timeout (10 s) behind them
  const LIMITS = { read: 300, change: 600, keyLogin: 900 } as const;

  it("the server waits longer than the helper takes, for every kind of request", () => {
    expect(HELPER_ANSWER_MS).toEqual({ read: 4_000, change: 8_000, keyLogin: 40_000 });
    expect(HELPER_WAIT_MS).toEqual({ status: 5_000, other: 10_000, keyLogin: 45_000 });
    expect(HELPER_WAIT_MS.status - HELPER_ANSWER_MS.read).toBeGreaterThanOrEqual(1_000);
    expect(HELPER_WAIT_MS.other - Math.max(HELPER_ANSWER_MS.read, HELPER_ANSWER_MS.change)).toBeGreaterThanOrEqual(1_000);
    expect(HELPER_WAIT_MS.keyLogin - HELPER_ANSWER_MS.keyLogin).toBeGreaterThanOrEqual(1_000);
    // the key login's own wait for an outcome (30 s) fits in its limit, with time for the reads before it
    expect(HELPER_ANSWER_MS.keyLogin - 30_000).toBeGreaterThanOrEqual(2 * HELPER_ANSWER_MS.read);
  });

  it("a tailscaled that does not answer is a 503 tailscaled within the limit, so the server never blames the helper", async () => {
    const r = await rig(RUNNING, { localTimeoutMs: 10_000, clientTimeoutMs: 1_500, answerMs: LIMITS });
    for (const n of ["status", "prefs", "whois"]) r.ts.hang.add(n);
    const timed = async (what: string, limit: number, p: Promise<unknown>) => {
      const t0 = Date.now();
      const e = await p.then(() => null, (x: unknown) => x);
      expect(e, what).toBeInstanceOf(TsUnavailable);
      expect(e, what).toMatchObject({ reason: "tailscaled", detail: "timeout" });
      // it waited for tailscaled until its limit (timers may fire a few ms early)
      expect(Date.now() - t0, what).toBeGreaterThanOrEqual(limit - 50);
    };
    await timed("status", LIMITS.read, r.client.status(false));
    await timed("prefs", LIMITS.read, r.client.prefs());
    await timed("whois", LIMITS.read, r.client.whois("100.64.0.5"));
    await timed("logout", LIMITS.change, r.client.logout());
    await timed("resume", LIMITS.change, r.client.resume());
    await timed("login link", LIMITS.change, r.client.loginLink(true));
    await timed("key login", LIMITS.keyLogin, r.client.loginWithKey(KEY));
    const health = await r.call("GET", "/v1/healthz");
    expect(health.json).toEqual({ ok: true, tailscaled: false });
    expect(r.ts.writes()).toEqual([]);
  });

  it("the limit covers the whole request, however many LocalAPI requests it takes; the change after it is not sent", async () => {
    const r = await rig({ state: "Stopped", haveNodeKey: true }, { localTimeoutMs: 10_000, clientTimeoutMs: 1_500, answerMs: LIMITS });
    // each read alone is well within the limit; together they are not
    r.ts.delayNext.set("status", 400);
    r.ts.delayNext.set("prefs", 400);
    const a = await r.call("POST", "/v1/resume");
    expect(a.status).toBe(503);
    expect(a.json).toMatchObject({ error: "tailscaled", detail: "timeout" });
    expect(r.ts.writes()).toEqual([]);
    expect(r.logs).toContain("resume: tailscaled: timeout");
    // the change lock is free again
    expect((await r.call("POST", "/v1/resume")).status).toBe(204);
    expect(r.ts.writes()).toEqual(["start"]);
  });
});

describe("TsHelper", () => {
  it("does each operation through the helper", async () => {
    const who: WhoIs = { Node: { StableID: "nPHONE1CNTRL", Name: "pixel.tail0000.ts.net.", Addresses: ["100.1.2.3/32"] } };
    const r = await rig({ whois: { "100.1.2.3": who } });
    expect((await r.client.status(false)).BackendState).toBe("NeedsLogin");
    expect((await r.client.status(true)).Peer).toEqual({});
    expect(await r.client.whois("::ffff:100.1.2.3")).toEqual(who);
    expect(await r.client.whois("100.64.0.9")).toBeNull();
    expect((await r.client.prefs())["Hostname"]).toBe("segap-mgmt");
    await r.client.loginLink(true);
    expect(r.ts.writes()).toEqual(["start", "login-interactive"]);
    expect(await r.client.loginWithKey(KEY)).toEqual({ ok: true, state: "Running" });
    await r.client.logout();
    expect(r.ts.state).toBe("NeedsLogin");
    r.ts.state = "Stopped";
    r.ts.haveNodeKey = true;
    await r.client.resume();
    expect(r.ts.state).toBe("Running");
  });

  it("maps a missing helper, a silent helper and a missing tailscaled to TsUnavailable", async () => {
    const none = new TsHelper({ socketPath: testSocketPath("nohelper") });
    const e1 = await none.status(false).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(TsUnavailable);
    expect(e1).toMatchObject({ reason: "helper", detail: "ENOENT", message: "the Tailscale helper (tshelper) is not answering" });

    const silentPath = testSocketPath("silent");
    const silent = http.createServer(() => {});
    await listenOn(silent, silentPath);
    open.push(async () => {
      silent.closeAllConnections();
      await new Promise<void>((r) => silent.close(() => r()));
    });
    const e2 = await new TsHelper({ socketPath: silentPath, timeoutMs: 300 }).prefs().catch((e: unknown) => e);
    expect(e2).toMatchObject({ reason: "helper", detail: "timeout" });

    const r = await rig();
    await r.ts.close();
    const e3 = await r.client.status(false).catch((e: unknown) => e);
    expect(e3).toBeInstanceOf(TsUnavailable);
    expect(e3).toMatchObject({ reason: "tailscaled", message: "the Tailscale container is not answering" });
    await expect(r.client.loginWithKey(KEY)).rejects.toMatchObject({ reason: "tailscaled" });
  });

  it("maps state refusals and busy to TsStateError", async () => {
    const r = await rig(RUNNING, { localTimeoutMs: 800 });
    const e = await r.client.loginLink(true).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TsStateError);
    expect(e).toMatchObject({ state: "Running", message: "not possible while Tailscale is Running" });
    await expect(r.client.resume()).rejects.toMatchObject({ state: "Running" });
    r.ts.hang.add("status");
    const first = r.client.logout().catch((x: unknown) => x);
    await expect.poll(() => r.ts.requests.filter((q) => q.path.startsWith("status")).length).toBe(3);
    await expect(r.client.logout()).rejects.toMatchObject({ state: "busy" });
    expect(await first).toMatchObject({ reason: "tailscaled", detail: "timeout" });
  });

  it("other refusals are TsHelperError, redacted", async () => {
    const r = await rig();
    r.ts.failNext.set("start", { status: 500, text: `start failed ${KEY} ${LOGIN_URL}` });
    const e = await r.client.loginLink(true).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TsHelperError);
    expect(e).toMatchObject({ status: 502, code: "localapi" });
    expect((e as Error).message).toContain("start failed");
    expect((e as Error).message).not.toContain(KEY_SECRET);
    expect((e as Error).message).not.toContain(LOGIN_URL);
    await expect(r.client.whois("not-an-ip")).rejects.toMatchObject({ status: 400, code: "invalid" });
    const bad = await r.client.loginWithKey("tskey-auth-onlyonepart").catch((x: unknown) => x);
    expect(bad).toMatchObject({ status: 400, code: "invalid" });
  });

  it("redacts what the helper says, too (whatever answers on the socket)", async () => {
    const path = testSocketPath("stub");
    const stub = http.createServer((req, res) => {
      const answer: Record<string, [number, string]> = {
        "/v1/prefs": [500, JSON.stringify({ error: "internal", message: `failed ${KEY} ${LOGIN_URL}` })],
        "/v1/status?peers=0": [503, JSON.stringify({ error: "tailscaled", detail: `gone ${KEY}` })],
        "/v1/logout": [502, `<html>${KEY} ${LOGIN_URL}</html>`],
      };
      const [status, text] = answer[req.url ?? ""] ?? [404, "{}"];
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(text);
    });
    await listenOn(stub, path);
    open.push(() => new Promise<void>((r) => stub.close(() => r())));
    const client = new TsHelper({ socketPath: path });
    const errors = [await client.prefs().catch((e: unknown) => e), await client.status(false).catch((e: unknown) => e),
      await client.logout().catch((e: unknown) => e)] as Error[];
    expect(errors[0]).toBeInstanceOf(TsHelperError);
    expect(errors[1]).toMatchObject({ reason: "tailscaled" });
    expect(errors[2]).toMatchObject({ status: 502 });
    const text = errors.map((e) => `${e.message} ${(e as unknown as { detail?: string }).detail ?? ""}`).join("\n");
    expect(text).toContain("tskey-…");
    expect(text).not.toContain(KEY_SECRET);
    expect(text).not.toContain(LOGIN_URL);
  });
});

/* ---------------------------------------------------------------- tools/tshelper.ts */

describe("tools/tshelper.ts", () => {
  it("listens where TSH_LISTEN says (replacing a stale socket), talks to TSH_TAILSCALED_SOCKET, stops on SIGTERM", async () => {
    const ts = await startFakeTailscaled({ authUrl: LOGIN_URL });
    open.push(() => ts.close());
    const listen = testSocketPath("tool");
    if (process.platform !== "win32") writeFileSync(listen, "stale");
    const apiDir = fileURLToPath(new URL("..", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", "src/tools/tshelper.ts"], {
      cwd: apiDir, env: { ...process.env, TSH_LISTEN: listen, TSH_TAILSCALED_SOCKET: ts.path }, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    open.push(async () => {
      if (child.exitCode === null) child.kill("SIGKILL");
    });
    await expect.poll(() => out, { timeout: 30_000 }).toContain("listening on");
    expect(out).toContain(`listening on ${listen}; tailscaled at ${ts.path}`);
    const client = new TsHelper({ socketPath: listen });
    expect((await client.status(false)).AuthURL).toBe(LOGIN_URL);
    await client.loginLink(true);
    await expect.poll(() => out).toContain("login/link: fresh=true: ok");
    if (process.platform !== "win32") {
      expect(statSync(listen).mode & 0o777).toBe(0o666);
      child.kill("SIGTERM");
      expect(await exited).toBe(0);
      expect(out).toContain("tshelper stopping (SIGTERM)");
    } else {
      child.kill();
      await exited;
    }
    expect(out).not.toContain(LOGIN_URL);
  });
});
