/*
 * P5b, public enrollment through Tailscale Funnel, without a database: the serve configuration tshelper builds
 * (exactly one path on 8443, nothing else funneled, 443 never; off removes it all and keeps 443), what the tailnet
 * policy allows (as `tailscale funnel` checks it), the status the page shows, and tshelper's funnel operations end to
 * end over the fake tailscaled (the server cannot choose anything; a change made meanwhile is never undone). The
 * public listener's address keys and Funnel headers too. Synthetic names and addresses only.
 */
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { PUBLIC_ENROLL_PATH, PUBLIC_ENROLL_PORT } from "@segap/shared";
import { addressKey, clientOf, PublicEnrollGate } from "../src/publicEnroll.js";
import {
  FUNNEL_BACKEND_PORT, FUNNEL_PATH, FUNNEL_PORT, funnelAccess, funnelAccessProblem, funnelConfigState, funneled, funnelUrl, withFunnel, withoutFunnel,
} from "../src/tailscale/funnel.js";
import { createHelperServer } from "../src/tailscale/helper.js";
import { TsHelper } from "../src/tailscale/helperclient.js";
import { LocalApi } from "../src/tailscale/localapi.js";
import { funnelStatusOf, type FunnelInput } from "../src/tailscale/logic.js";
import type { IpnStatus, PeerStatus } from "../src/tailscale/types.js";
import { containerbootServe, FAKE_SELF, startFakeTailscaled, testSocketPath, type FakeTailscaled, type FakeTailscaledOptions } from "./fakes/tailscaled.js";

const NAME = "segap-mgmt.tail0000.ts.net";
const URL_8443 = `https://${NAME}:8443/api/v1/agent/enroll`;
const BACKEND = "http://127.0.0.1:8082/api/v1/agent/enroll";
/** Exactly what the Funnel adds to containerboot's configuration. */
const ON = {
  TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
  Web: {
    [`${NAME}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } },
    [`${NAME}:8443`]: { Handlers: { "/api/v1/agent/enroll": { Proxy: BACKEND } } },
  },
  AllowFunnel: { [`${NAME}:8443`]: true },
};
const FUNNEL_CAPS = { https: null, funnel: null, "https://tailscale.com/cap/funnel-ports?ports=443,8443,10000": null, "tailnet-lock": null };

describe("the serve configuration tshelper builds", () => {
  it("publishes exactly one path on 8443, to the public listener, and funnels nothing else", () => {
    expect(FUNNEL_PORT).toBe(PUBLIC_ENROLL_PORT);
    expect(FUNNEL_PATH).toBe(PUBLIC_ENROLL_PATH);
    expect(FUNNEL_BACKEND_PORT).toBe(8082);
    const on = withFunnel(containerbootServe(NAME), NAME);
    expect(on).toEqual(ON);
    // one handler, one funneled host:port, and it is not 443
    expect(Object.keys((on["Web"] as any)[`${NAME}:8443`].Handlers)).toEqual(["/api/v1/agent/enroll"]);
    expect(funneled(on)).toEqual([`${NAME}:8443`]);
    expect(funnelConfigState(on, NAME)).toBe("on");
    expect(funnelUrl(NAME)).toBe(URL_8443);
    // from nothing (containerboot has not applied serve.json yet): only the Funnel's entries
    expect(withFunnel(null, NAME)).toEqual({
      TCP: { "8443": { HTTPS: true } }, Web: { [`${NAME}:8443`]: ON.Web[`${NAME}:8443`] }, AllowFunnel: { [`${NAME}:8443`]: true },
    });
  });

  it("never funnels 443, and drops whatever else was funneled or put on 8443 by hand", () => {
    const byHand = {
      ...containerbootServe(NAME),
      TCP: { "443": { HTTPS: true }, "8443": { TCPForward: "127.0.0.1:22" } },
      Web: { ...(containerbootServe(NAME)["Web"] as object), [`old-name.tail0000.ts.net:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } } },
      AllowFunnel: { [`${NAME}:443`]: true },
      Foreground: { s1: { TCP: { "10000": { HTTPS: true } }, AllowFunnel: { [`${NAME}:10000`]: true } } },
    };
    expect(funneled(byHand)).toEqual([`${NAME}:10000`, `${NAME}:443`]);
    expect(funnelConfigState(byHand, NAME)).toBe("other");
    const on = withFunnel(byHand, NAME);
    expect(funneled(on)).toEqual([`${NAME}:8443`]);
    expect((on["TCP"] as any)["8443"]).toEqual({ HTTPS: true });
    expect(Object.keys(on["Web"] as object).sort()).toEqual([`${NAME}:443`, `${NAME}:8443`]);
    expect(funnelConfigState(on, NAME)).toBe("on");
    // the input is not changed
    expect((byHand.AllowFunnel as any)[`${NAME}:443`]).toBe(true);
  });

  it("off removes the Funnel and everything on 8443, and keeps 443 as containerboot set it", () => {
    expect(withoutFunnel(ON)).toEqual(containerbootServe(NAME));
    expect(funnelConfigState(withoutFunnel(ON), NAME)).toBe("off");
    expect(funnelConfigState(containerbootServe(NAME), NAME)).toBe("off");
    expect(funnelConfigState(null, null)).toBe("off");
    expect(withoutFunnel(null)).toEqual({});
    expect(withoutFunnel({ TCP: { "8443": { HTTPS: true } }, AllowFunnel: { x: true } })).toEqual({});
    // a foreground session's Funnel is removed too
    const fg = withoutFunnel({ ...containerbootServe(NAME), Foreground: { s1: { AllowFunnel: { [`${NAME}:443`]: true } } } });
    expect(funneled(fg)).toEqual([]);
  });

  it("tells exactly-ours from anything else", () => {
    const variants: [string, (c: any) => void][] = [
      ["another backend", (c) => (c.Web[`${NAME}:8443`].Handlers["/api/v1/agent/enroll"].Proxy = "http://127.0.0.1:8080/api/v1/agent/enroll")],
      ["a second path", (c) => (c.Web[`${NAME}:8443`].Handlers["/"] = { Proxy: "http://127.0.0.1:8080" })],
      ["the whole site", (c) => (c.Web[`${NAME}:8443`].Handlers = { "/": { Proxy: BACKEND } })],
      ["443 funneled too", (c) => (c.AllowFunnel[`${NAME}:443`] = true)],
      ["not funneled", (c) => delete c.AllowFunnel],
      ["plain HTTP", (c) => (c.TCP["8443"] = { HTTP: true })],
      ["a TCP forward", (c) => (c.TCP["8443"] = { HTTPS: true, TCPForward: "127.0.0.1:22" })],
      ["a static file", (c) => (c.Web[`${NAME}:8443`].Handlers["/api/v1/agent/enroll"] = { Path: "/etc" })],
      ["another name", (c) => {
        c.Web["other.tail0000.ts.net:8443"] = c.Web[`${NAME}:8443`];
        delete c.Web[`${NAME}:8443`];
      }],
    ];
    for (const [what, change] of variants) {
      const c = structuredClone(ON) as any;
      change(c);
      expect(funnelConfigState(c, NAME), what).toBe("other");
    }
    expect(funnelConfigState(ON, null)).toBe("other");
    // tailscaled may write empty fields: still ours
    const loose = structuredClone(ON) as any;
    loose.TCP["8443"].ProxyProtocol = 0;
    loose.Web[`${NAME}:8443`].Handlers["/api/v1/agent/enroll"].AcceptAppCaps = [];
    expect(funnelConfigState(loose, NAME)).toBe("on");
  });
});

describe("what the tailnet allows (as `tailscale funnel` checks it)", () => {
  const self = (over: Partial<PeerStatus>): PeerStatus => ({ ...FAKE_SELF, ...over });

  it("needs HTTPS, the funnel attribute and port 8443 in funnel-ports", () => {
    expect(funnelAccess(self({ CapMap: FUNNEL_CAPS }))).toEqual({ known: true, https: true, funnel: true, ports: "443,8443,10000", portAllowed: true });
    expect(funnelAccessProblem(funnelAccess(self({ CapMap: FUNNEL_CAPS })), "tag:segap-mgmt")).toBeNull();
    const noAttr = funnelAccessProblem(funnelAccess(self({ CapMap: { https: null } })), "tag:segap-mgmt");
    expect(noAttr).toMatch(/^The tailnet policy does not allow Funnel for this server: add nodeAttrs funnel for tag:segap-mgmt/);
    expect(funnelAccessProblem(funnelAccess(self({ CapMap: { funnel: null } })), "tag:segap-mgmt")).toMatch(/HTTPS certificates are off/);
    const ports = funnelAccess(self({ CapMap: { https: null, funnel: null, "https://tailscale.com/cap/funnel-ports?ports=443,10000": null } }));
    expect(ports.portAllowed).toBe(false);
    expect(funnelAccessProblem(ports, "tag:segap-mgmt")).toBe("Funnel does not allow port 8443 for this server (allowed: 443,10000)");
    // ranges, and the older Capabilities list
    expect(funnelAccess(self({ Capabilities: ["https", "funnel", "https://tailscale.com/cap/funnel-ports?ports=8000-9000"] })).portAllowed).toBe(true);
    // a look-alike attribute is not the one
    expect(funnelAccess(self({ CapMap: { https: null, funnel: null, "https://tailscale.com/cap/funnel-ports/x?ports=8443": null } })).ports).toBeNull();
    // a status that says nothing about capabilities: SegAP lets Tailscale decide
    expect(funnelAccessProblem(funnelAccess(self({})), "tag:segap-mgmt")).toBeNull();
  });
});

describe("the status the page shows", () => {
  const running = (caps: Record<string, unknown> | null = FUNNEL_CAPS): IpnStatus => ({
    Version: "1.104.7", BackendState: "Running", TailscaleIPs: FAKE_SELF.TailscaleIPs, CertDomains: [NAME],
    Self: { ...FAKE_SELF, Tags: ["tag:segap-mgmt"], ...(caps ? { CapMap: caps } : {}) },
  });
  const view = (state: "on" | "off" | "other") => ({ state, name: NAME, url: URL_8443, funneled: state === "off" ? [] : [`${NAME}:8443`], backend: BACKEND });
  const input = (over: Partial<FunnelInput>): FunnelInput => ({
    row: { funnel_mode: "on", funnel_changed_at: new Date(0) }, want: true, auto: null, changedBy: "root", configured: true, raw: running(), unavailable: null,
    view: view("on"), viewError: null, actionError: null, checkedAt: 1000, ...over,
  });

  it("on, with the public URL; off; and why not", () => {
    expect(funnelStatusOf(input({}))).toMatchObject({ mode: "on", enabled: true, auto: null, state: "on", publicUrl: URL_8443, error: null, port: 8443,
      path: "/api/v1/agent/enroll", changedBy: "root" });
    const off = { row: { funnel_mode: "off" as const, funnel_changed_at: null }, want: false };
    expect(funnelStatusOf(input({ ...off, view: view("off") }))).toMatchObject({ mode: "off", enabled: false, auto: null, state: "off", publicUrl: null, error: null });
    // automatic: open while a router code is open, closed (state off) without one
    const until = "2026-12-23T10:00:00.000Z";
    const open = { open: true, until, code: { id: "e1", name: "Depot router", expiresAt: until } };
    expect(funnelStatusOf(input({ row: { funnel_mode: "auto", funnel_changed_at: null }, want: true, auto: open })))
      .toMatchObject({ mode: "auto", enabled: true, auto: open, state: "on", publicUrl: URL_8443 });
    expect(funnelStatusOf(input({ row: { funnel_mode: "auto", funnel_changed_at: null }, want: false, auto: null, view: view("off") })))
      .toMatchObject({ mode: "auto", enabled: false, auto: { open: false, until: null, code: null }, state: "off", publicUrl: null });
    const policy = funnelStatusOf(input({ raw: running({ https: null }), view: view("off") }));
    expect(policy).toMatchObject({ state: "error", publicUrl: null });
    expect(policy.error).toMatch(/add nodeAttrs funnel for tag:segap-mgmt/);
    expect(funnelStatusOf(input({ view: view("off"), actionError: "tshelper: boom" }))).toMatchObject({ state: "error", error: "tshelper: boom" });
    expect(funnelStatusOf(input({ view: view("other") })).error).toMatch(/differs/);
    // off, but something is still published
    expect(funnelStatusOf(input({ ...off, view: view("on") }))).toMatchObject({ state: "error", publicUrl: null });
    expect(funnelStatusOf(input({ configured: false }))).toMatchObject({ state: "unavailable", error: expect.stringMatching(/no tshelper/) });
    expect(funnelStatusOf(input({ raw: null, unavailable: "The Tailscale container is not answering" }))).toMatchObject({ state: "unavailable" });
    expect(funnelStatusOf(input({ raw: { ...running(), BackendState: "NeedsLogin" } }))).toMatchObject({ state: "unavailable", error: expect.stringMatching(/NeedsLogin/) });
    expect(funnelStatusOf(input({ ...off, raw: { ...running(), BackendState: "NeedsLogin" } }))).toMatchObject({ state: "off" });
  });
});

describe("the public listener's client address", () => {
  it("believes X-Forwarded-For only with tailscaled's Funnel mark", () => {
    expect(clientOf("127.0.0.1", { "tailscale-funnel-request": "?1", "x-forwarded-for": "198.51.100.7" })).toEqual({ ip: "198.51.100.7", funnel: true });
    expect(clientOf("127.0.0.1", { "x-forwarded-for": "198.51.100.7" })).toEqual({ ip: "127.0.0.1", funnel: false });
    expect(clientOf("127.0.0.1", { "tailscale-funnel-request": "?0", "x-forwarded-for": "198.51.100.7" })).toEqual({ ip: "127.0.0.1", funnel: false });
    // tailscaled sends one address; a list is not what it sends
    expect(clientOf("127.0.0.1", { "tailscale-funnel-request": "?1", "x-forwarded-for": "198.51.100.7, 10.0.0.1" })).toEqual({ ip: "?", funnel: true });
  });

  it("keys IPv4 addresses as they are and IPv6 by their /56", () => {
    expect(addressKey("198.51.100.7")).toBe("198.51.100.7");
    expect(addressKey("::ffff:198.51.100.7")).toBe("198.51.100.7");
    expect(addressKey("2001:db8:1:2:3:4:5:6")).toBe("2001:0db8:0001:0000::/56");
    expect(addressKey("2001:db8:1:ff::9")).toBe("2001:0db8:0001:0000::/56");
    expect(addressKey("2001:db8:1:100::9")).toBe("2001:0db8:0001:0100::/56");
    expect(addressKey("2001:db8:1:abcd::9")).toBe("2001:0db8:0001:ab00::/56");
    expect(addressKey("2001:db8::1")).toBe("2001:0db8:0000:0000::/56");
    expect(addressKey("::1")).toBe("0000:0000:0000:0000::/56");
    expect(addressKey("not an address")).toBe("?");
  });

  it("limits per address and in all, and a refused request uses up nothing", () => {
    let t = 1_000_000;
    const g = new PublicEnrollGate({ perAddressPerMinute: 2, perAddressPerHour: 3, globalPerMinute: 5 }, () => t);
    expect(g.admit("a").ok).toBe(true);
    expect(g.admit("a").ok).toBe(true);
    const third = g.admit("a");
    expect(third).toEqual({ ok: false, retryAfterS: 60 });
    expect(g.admit("b").ok).toBe(true);
    t += 61_000;
    expect(g.admit("a").ok).toBe(true);
    // the hour's 3 are used up (the refused one did not count)
    t += 61_000;
    const hour = g.admit("a");
    expect(hour.ok).toBe(false);
    expect((hour as { retryAfterS: number }).retryAfterS).toBeGreaterThan(3000);
    // the global limit: 5 a minute from everyone
    t += 3_600_000;
    for (const k of ["c", "d", "e", "f", "g"]) expect(g.admit(k).ok, k).toBe(true);
    expect(g.admit("h").ok).toBe(false);
    expect(g.stats()).toMatchObject({ requests: 12, rateLimited: 3 });
  });
});

/* ---------------------------------------------------------------- tshelper's funnel operations */

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

async function helperRig(o: FakeTailscaledOptions = {}): Promise<{ ts: FakeTailscaled; client: TsHelper; logs: string[]; call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> }> {
  const ts = await startFakeTailscaled({ state: "Running", haveNodeKey: true, ...o });
  const logs: string[] = [];
  const server = createHelperServer({ local: new LocalApi({ socketPath: ts.path, timeoutMs: 2000 }), log: (l) => logs.push(l) });
  const path = testSocketPath("tshf");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  open.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await ts.close();
  });
  const call = (method: string, p: string, body?: unknown) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ socketPath: path, method, path: p, agent: false,
      headers: data !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
  return { ts, client: new TsHelper({ socketPath: path, timeoutMs: 5000 }), logs, call };
}

describe("tshelper: the Funnel", () => {
  it("turns it on with exactly the configuration above, once, whatever the server sends, and off again", async () => {
    const r = await helperRig();
    expect(await r.client.funnel()).toEqual({ state: "off", name: NAME, url: URL_8443, funneled: [], backend: BACKEND });
    // the body is ignored: the server cannot choose a path, a port, a backend or a configuration
    const on = await r.call("POST", "/v1/funnel/on", { config: { AllowFunnel: { [`${NAME}:443`]: true } }, path: "/", port: 443, backendPort: 8080 });
    expect(on).toEqual({ status: 200, json: { state: "on", changed: true, url: URL_8443 } });
    expect(r.ts.serve).toEqual(ON);
    expect((await r.client.funnel()).state).toBe("on");
    // already on: nothing written
    expect(await r.client.funnelOn()).toEqual({ state: "on", changed: false, url: URL_8443 });
    expect(r.ts.serveWrites).toHaveLength(1);
    // the write carried the ETag of what it replaced
    const post = r.ts.requests.find((q) => q.method === "POST" && q.path === "serve-config")!;
    expect(post.headers["if-match"]).toMatch(/^[0-9a-f]{64}$/);
    expect(await r.client.funnelOff()).toEqual({ state: "off", changed: true });
    expect(r.ts.serve).toEqual(containerbootServe(NAME));
    expect(await r.client.funnelOff()).toEqual({ state: "off", changed: false });
    expect(r.logs.filter((l) => l.startsWith("funnel/"))).toEqual([
      "funnel/on: ok: https://segap-mgmt.tail0000.ts.net:8443/api/v1/agent/enroll -> 8082", "funnel/on: ok (already on)", "funnel/off: ok", "funnel/off: ok (already off)",
    ]);
  });

  it("removes a Funnel set by hand (443 included) when turned off", async () => {
    const r = await helperRig({ serve: { ...containerbootServe(NAME), AllowFunnel: { [`${NAME}:443`]: true } } });
    expect(await r.client.funnel()).toMatchObject({ state: "other", funneled: [`${NAME}:443`] });
    await r.client.funnelOff();
    expect(r.ts.serve).toEqual(containerbootServe(NAME));
  });

  it("only while logged in, and only with an HTTPS name", async () => {
    const r = await helperRig({ state: "NeedsLogin" });
    expect(await r.call("POST", "/v1/funnel/on", {})).toMatchObject({ status: 409, json: { error: "state", state: "NeedsLogin" } });
    expect((await r.client.funnel())).toMatchObject({ state: "off", name: null, url: null });
    const n = await helperRig({ certDomains: null });
    expect(await n.call("POST", "/v1/funnel/on", {})).toMatchObject({ status: 409, json: { error: "no_https" } });
    expect(n.ts.serveWrites).toEqual([]);
  });

  it("never undoes a change made meanwhile: reads again when the ETag no longer matches", async () => {
    const r = await helperRig({ serve: null });
    // containerboot applies serve.json between the helper's read and its write
    let reads = 0;
    r.ts.onRequest = (name) => {
      if (name !== "serve-config") return;
      reads += 1;
      if (reads === 2) r.ts.serve = containerbootServe(NAME);
    };
    expect((await r.client.funnelOn()).changed).toBe(true);
    expect(r.ts.serve).toEqual(ON);
    expect(r.ts.requests.filter((q) => q.path === "serve-config").map((q) => q.method)).toEqual(["GET", "POST", "GET", "POST"]);
  });
});
