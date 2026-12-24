/*
 * P5: SegAP routers (segapd on OpenWrt) next to phones, end to end on a real database (harness.ts): the simulated
 * router (tools/agent-sim, platform "openwrt") enrolls and connects over a real WebSocket, its router fields go
 * through the API (summary, list filter, detail, topology, map), and its per-network Tailscale nodes are logged in
 * and out by admins and automatically, with keys from the fake Tailscale API. Who gets keys: routers only (the
 * platform of the enrollment, never a hello's), for networks of their stored config that have a node, one key at a
 * time, at most mintsPerHour an hour; a key the router may still be using after a timeout is revoked later; the tag is
 * never silently the server's own. Keys and login links never reach the audit log, the database or the server's log.
 * Synthetic values only: keys are made at run time (fakeSecret).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeviceDetail, DeviceSummary, DeviceTsInfo, GeoMap, Topology, TsCredentials, TsOneOffKey } from "@segap/shared";
import { createTailscaleService } from "../src/tailscale/service.js";
import { TailscaleApi } from "../src/tailscale/tsapi.js";
import { tsNodes } from "../src/tsnodes.js";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { fakeSecret, startFakeTsApi, type FakeTsApi } from "./fakes/tsapi.js";
import { sleep, startServer, waitFor, type TestServer } from "./harness.js";

let t: TestServer;
let router: SimAgent;
let phone: SimAgent;
let fake: FakeTsApi | null = null;
const logs: string[] = [];
/** Every key the tests made or the server created (the leak check at the end looks for them). */
const keys: string[] = [];

let ipSeq = 0;
/** Each request from an address of its own (198.18.0.0/15): the per-route rate limits never interfere. */
const call = (method: string, path: string, body?: unknown, who: string | null = "admin") =>
  t.api(method, path, body, who, { "x-forwarded-for": `198.18.${(++ipSeq >> 8) & 255}.${ipSeq & 255}` });

async function enroll(sim: SimAgent, name: string): Promise<string> {
  const e = await call("POST", "/api/v1/enrollments", { name });
  expect(e.status).toBe(200);
  const r = await sim.enroll(e.json.code);
  await sim.connect();
  return r.deviceId;
}

const summary = async (id: string): Promise<DeviceSummary> => (await call("GET", `/api/v1/devices/${id}`)).json.device;
const auditRows = async (action: string) =>
  (await t.ctx.db.query("SELECT * FROM audit_log WHERE action = $1 ORDER BY id", [action])).rows as { summary: string; details: any; user_id: string | null }[];

beforeAll(async () => {
  t = await startServer("routers");
  // the server's log, to check no key ends up in it
  const capture = (level: string) => (o: unknown, msg?: string) => logs.push(`${level} ${JSON.stringify(o, (_k, v) => (v instanceof Error ? v.message : v))} ${msg ?? ""}`);
  t.ctx.log = { info: capture("info"), warn: capture("warn"), error: capture("error"), debug: capture("debug") };
  const ok = await call("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  expect(ok.status).toBe(200);
  t.cookies["admin"] = ok.sid!;
  for (const [u, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    expect((await call("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` })).status).toBe(200);
    t.cookies[u] = (await call("POST", "/api/v1/auth/login", { username: u, password: `long-password-${u}` }, null)).sid!;
  }
  router = new SimAgent({ server: t.base, name: "Depot router", platform: "openwrt", intervalS: 3600 });
  phone = new SimAgent({ server: t.base, name: "Field phone", intervalS: 3600 });
});

afterAll(async () => {
  router?.close();
  phone?.close();
  await fake?.close();
  await t?.close();
});

describe("routers next to phones", () => {
  let routerId = "";
  let phoneId = "";

  it("enrolls a router with its platform, OS and architecture, and a phone as before", async () => {
    routerId = await enroll(router, "");
    phoneId = await enroll(phone, "");
    const r = await waitFor(async () => {
      const s = await summary(routerId);
      return s.online && s.configRev ? s : null;
    }, "the router's config");
    expect(r).toMatchObject({ name: "Depot router", platform: "openwrt", model: "GL.iNet GL-MT1300", os: "OpenWrt 22.03.4 r20123 / GL 4.3.31",
      arch: "mipsel_24kc", android: null, appVersion: "0.5.0-sim", battery: null, tsAutoLogin: true, tsLoginPaused: [] });
    const p = await summary(phoneId);
    // automatic Tailscale login is for routers only
    // automatic login is on for phones too (NODE-NAMING.md); it only acts once a phone announces tailscale-nodes
    expect(p).toMatchObject({ platform: "android", os: null, arch: null, android: "14", tsAutoLogin: true });
    expect((await call("PATCH", `/api/v1/devices/${phoneId}`, { tsAutoLogin: false })).json.device.tsAutoLogin).toBe(false);
    expect((await call("PATCH", `/api/v1/devices/${phoneId}`, { tsAutoLogin: true })).json.device.tsAutoLogin).toBe(true);
    expect((await auditRows("device.enroll")).map((a) => a.details.platform).sort()).toEqual(["android", "openwrt"]);
  });

  it("filters the list by platform", async () => {
    const all = (await call("GET", "/api/v1/devices")).json.devices as DeviceSummary[];
    expect(all.map((d) => d.platform).sort()).toEqual(["android", "openwrt"]);
    expect(((await call("GET", "/api/v1/devices?platform=openwrt")).json.devices as DeviceSummary[]).map((d) => d.id)).toEqual([routerId]);
    expect(((await call("GET", "/api/v1/devices?platform=android")).json.devices as DeviceSummary[]).map((d) => d.id)).toEqual([phoneId]);
    expect((await call("GET", "/api/v1/devices?platform=ios")).status).toBe(400);
  });

  it("sets OS and architecture again at every hello, never the platform (the enrollment's)", async () => {
    await t.ctx.db.query("UPDATE devices SET os = NULL, arch = NULL WHERE id = $1", [routerId]);
    router.close();
    await waitFor(async () => !(await summary(routerId)).online, "the router offline");
    await router.connect();
    await waitFor(async () => (await summary(routerId)).os !== null, "OS from hello");
    expect(await summary(routerId)).toMatchObject({ platform: "openwrt", os: "OpenWrt 22.03.4 r20123 / GL 4.3.31", arch: "mipsel_24kc", online: true });
    // a phone that says it is a router stays a phone
    phone.helloHook = (h) => ({ ...h, device: { ...(h["device"] as object), platform: "openwrt", os: "OpenWrt (forged)" } });
    phone.close();
    await waitFor(async () => !(await summary(phoneId)).online, "the phone offline");
    await phone.connect();
    await waitFor(async () => (await summary(phoneId)).online, "the phone back");
    expect(await summary(phoneId)).toMatchObject({ platform: "android", os: "OpenWrt (forged)" });
  });

  it("stores the router's telemetry: its fixed position, radios, storage, uplinks and Tailscale nodes", async () => {
    const d = await waitFor(async () => {
      const r = (await call("GET", `/api/v1/devices/${routerId}`)).json as DeviceDetail;
      return (r.telemetry as any)?.router ? r : null;
    }, "router telemetry");
    const tel = d.telemetry as any;
    expect(tel.phone.battery).toBeNull();
    expect(tel.phone.location).toMatchObject({ lat: 32.0861, lon: 34.7795, source: "fixed" });
    expect(tel.router).toMatchObject({ memAvailMB: 142, flashFreeKB: 3112, storage: { path: "/mnt/sda1", freeMB: 28904 } });
    expect(tel.router.radios.map((r: any) => r.band)).toEqual(["2g", "5g"]);
    expect(tel.uplinks.map((u: any) => u.name)).toEqual(["wan", "wwan", "tethering"]);
    expect(tel.ts).toEqual([expect.objectContaining({ group: "g2", state: "NeedsLogin", hostname: "segap-guests", authUrl: null,
      subnet: { cidr: "192.168.45.0/24", approved: false } })]);
    expect(d.device.location).toMatchObject({ lat: 32.0861, lon: 34.7795 });
    // a phone's detail has none of the router's parts
    const p = (await call("GET", `/api/v1/devices/${phoneId}`)).json as DeviceDetail;
    expect(Object.keys(p.telemetry as object).sort()).toEqual(["phone", "rc32", "time"]);
  });

  it("never stores a node's login link, and shows it to admins only (GET /devices/:id/ts)", async () => {
    const stored = (await t.ctx.db.query("SELECT last_tel FROM devices WHERE id = $1", [routerId])).rows[0].last_tel;
    expect(stored.ts[0].group).toBe("g2");
    expect(JSON.stringify(stored)).not.toContain("login.tailscale.com");
    for (const who of ["admin", "op", "view"]) {
      const d = (await call("GET", `/api/v1/devices/${routerId}`, undefined, who)).json as DeviceDetail;
      expect((d.telemetry as any).ts[0]).toMatchObject({ group: "g2", state: "NeedsLogin", authUrl: null });
    }
    expect((await call("GET", `/api/v1/devices/${routerId}/ts`, undefined, "op")).status).toBe(403);
    const info = (await call("GET", `/api/v1/devices/${routerId}/ts`)).json as DeviceTsInfo;
    expect(info.links).toEqual([expect.objectContaining({ group: "g2", authUrl: expect.stringMatching(/^https:\/\/login\.tailscale\.com\/a\//) })]);
  });

  it("keeps the router fields of its config", async () => {
    const c = (await call("GET", `/api/v1/devices/${routerId}/config`)).json;
    expect(c.config).toMatchObject({ bands: ["2g", "5g"], width5: 80, location: { lat: 32.0861, lon: 34.7795 }, tailscaleStorage: "/mnt/sda1" });
    expect(c.config.groups[1]).toMatchObject({ uplink: "wwan", uplinkStrict: true, shareSubnet: true });
  });

  it("puts the router in the topology with its platform, and the RC32 on its USB under it", async () => {
    const topo = await waitFor(async () => {
      const r = (await call("GET", `/api/v1/topology?deviceId=${routerId}`)).json as Topology;
      return r.nodes.some((n) => n.kind === "unit") ? r : null;
    }, "the router's units");
    const node = topo.nodes.find((n) => n.id === `phone:${routerId}`)!;
    expect(node.phone).toEqual({ batteryPct: null, charging: null, appVersion: "0.5.0-sim", model: "GL.iNet GL-MT1300", platform: "openwrt" });
    const usb = topo.nodes.find((n) => n.kind === "unit" && n.unit?.usbAttached)!;
    expect(topo.edges).toContainEqual(expect.objectContaining({ from: `phone:${routerId}`, to: usb.id, kind: "usb" }));
    expect(topo.nodes.filter((n) => n.kind === "device" && n.device?.on === "Depot router").length).toBeGreaterThan(0);
    const all = (await call("GET", "/api/v1/topology")).json as Topology;
    expect(all.nodes.find((n) => n.id === `phone:${phoneId}`)!.phone!.platform).toBe("android");
  });

  it("puts the router on the map at its fixed position", async () => {
    const m = (await call("GET", "/api/v1/geo/map")).json as GeoMap;
    expect(m.phones.find((p) => p.id === routerId)).toMatchObject({ lat: 32.0861, lon: 34.7795, platform: "openwrt" });
    expect(m.phones.find((p) => p.id === phoneId)!.platform).toBe("android");
  });
});

describe("per-network Tailscale nodes", () => {
  let routerId = "";
  let phoneId = "";
  const keyCount = () => router.tsKeys.length;
  const created = () => fake!.calls("POST /tailnet/-/keys").length;
  const info = async () => (await call("GET", `/api/v1/devices/${routerId}/ts`)).json as DeviceTsInfo;
  /** Saves an OAuth client with [tags] (scope all) as the server's Tailscale API access. */
  const saveClient = async (tags: string[]) => {
    const c = fake!.addOAuthClient({ scope: "all", tags });
    keys.push(c.secret);
    const saved = await call("PUT", "/api/v1/tailscale/credentials/api", { kind: "oauth", secret: c.secret, tags: c.tags });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    return saved.json.credentials as TsCredentials;
  };

  beforeAll(async () => {
    const list = (await call("GET", "/api/v1/devices")).json.devices as DeviceSummary[];
    routerId = list.find((d) => d.platform === "openwrt")!.id;
    phoneId = list.find((d) => d.platform === "android")!.id;
  });

  it("logs a node in with a key an admin pasted, for admins only, never storing or echoing the key", async () => {
    const key = fakeSecret("auth");
    keys.push(key);
    expect((await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", key }, "op")).status).toBe(403);
    expect((await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", key }, "view")).status).toBe(403);
    // not an auth key: refused before anything is sent, without echoing it
    const client = fakeSecret("client");
    keys.push(client);
    const bad = await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", key: client });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.json)).not.toContain(client);
    expect((await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2" })).status).toBe(400);
    // only a network of its stored config that has a node
    expect((await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g9", key })).json.error.message).toMatch(/no network g9/);
    expect((await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g1", key })).json.error.message).toMatch(/Home has no Tailscale node/);
    expect(keyCount()).toBe(0);
    const r = await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", key });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toEqual({ state: "Running", method: "key", tag: null });
    expect(router.tsKeys).toEqual([{ group: "g2", key }]);
    const a = (await auditRows("device.ts.login")).at(-1)!;
    expect(a.summary).toBe("Depot router: logged in the Tailscale node of Guests with a one-off key");
    expect(a.details).toMatchObject({ group: "g2", method: "key", ok: true, state: "Running" });
  });

  it("gives a phone that runs network nodes keys like a router, with its machine's name (NODE-NAMING.md)", async () => {
    // without the cap: refused
    const key0 = fakeSecret("auth");
    keys.push(key0);
    const no = await call("POST", `/api/v1/devices/${phoneId}/ts/authkey`, { group: "g2", key: key0 });
    expect(no.status).toBe(400);
    expect(no.json.error.message).toMatch(/does not run Tailscale nodes per network/);
    // with it (and its stored platform still a phone's): a network without a node of its own is refused
    phone.helloHook = (h) => ({ ...h, device: { ...(h["device"] as object), mac: "0E:5E:A1:00:4F:2A" }, caps: [...(h["caps"] as string[]), "tailscale-nodes"] });
    phone.close();
    await waitFor(async () => !(await summary(phoneId)).online, "the phone offline");
    await phone.connect();
    await waitFor(async () => (await summary(phoneId)).online, "the phone back");
    const key = fakeSecret("auth");
    keys.push(key);
    const r = await call("POST", `/api/v1/devices/${phoneId}/ts/authkey`, { group: "g2", key });
    expect(r.status).toBe(400);
    expect(r.json.error.message).toMatch(/has no Tailscale node of its own/);
    // its network shares its subnet: the key goes to the phone with the name its machine should have
    const cur = await call("GET", `/api/v1/devices/${phoneId}/config`);
    const cfg = { ...cur.json.config, groups: (cur.json.config.groups as any[]).map((g) => (g.id === "g2" ? { ...g, shareSubnet: true } : g)) };
    expect((await call("PUT", `/api/v1/devices/${phoneId}/config`, { config: cfg, baseRev: cur.json.rev })).status).toBe(200);
    phone.phoneTsNodes = true;
    phone.tsState = { g2: "NeedsLogin" };
    const ok = await call("POST", `/api/v1/devices/${phoneId}/ts/authkey`, { group: "g2", key });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(phone.tsHostnames).toEqual([{ group: "g2", hostname: "segap-field-phone-4f2a-guests" }]);
    // back as it was for the next tests: a phone without nodes, its network not shared
    phone.phoneTsNodes = false;
    phone.tsState = {};
    const now = await call("GET", `/api/v1/devices/${phoneId}/config`);
    const back = { ...now.json.config, groups: (now.json.config.groups as any[]).map((g) => (g.id === "g2" ? { ...g, shareSubnet: false } : g)) };
    expect((await call("PUT", `/api/v1/devices/${phoneId}/config`, { config: back, baseRev: now.json.rev })).status).toBe(200);
    phone.helloHook = null;
    phone.close();
    await waitFor(async () => !(await summary(phoneId)).online, "the phone offline");
    await phone.connect();
    await waitFor(async () => (await summary(phoneId)).online, "the phone back");
  });

  it("logs a node out and pauses automatic login for it", async () => {
    expect((await call("POST", `/api/v1/devices/${routerId}/ts/logout`, { group: "g2" }, "op")).status).toBe(403);
    const r = await call("POST", `/api/v1/devices/${routerId}/ts/logout`, { group: "g2" });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ state: "NeedsLogin" });
    expect(router.tsLogouts).toEqual(["g2"]);
    expect((await summary(routerId)).tsLoginPaused).toEqual(["g2"]);
    expect((await auditRows("device.ts.logout")).at(-1)!.details).toMatchObject({ group: "g2" });
  });

  it("without API access that creates keys, says what is missing", async () => {
    const i = await info();
    expect(i).toMatchObject({ autoLogin: true, paused: ["g2"], attempts: [], nodeKeys: { canMint: false } });
    const r = await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", auto: true });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("tailscale_no_credentials");
  });

  it("never gives router nodes the server's own tag by itself: no tag, no key, until one is chosen or the client has tag:segap-node", async () => {
    fake = await startFakeTsApi();
    t.ctx.tailscale = createTailscaleService({
      db: t.ctx.db, ring: t.ctx.ring, publicUrl: t.ctx.cfg.publicUrl, log: t.ctx.log, helper: null,
      api: new TailscaleApi({ baseUrl: fake.url }), ifaces: () => ({}), lockWaitMs: 300,
    });
    // the client carries only the server's tag
    const only = await saveClient(["tag:segap-mgmt"]);
    expect(only.nodeKeys).toMatchObject({ tag: null, source: null, canMint: false });
    expect(only.nodeKeys.reason).toMatch(/add tag:segap-node to the OAuth client's tags/);
    expect((await info()).nodeKeys.canMint).toBe(false);
    const auto = await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", auto: true });
    expect(auto.status).toBe(409);
    expect(auto.json.error.code).toBe("tailscale_no_credentials");
    expect((await call("POST", "/api/v1/tailscale/keys/one-off", {})).status).toBe(409);
    expect(created()).toBe(0);
    // an admin may choose the server's own tag on purpose: allowed, with a warning
    const own = (await call("PATCH", "/api/v1/tailscale/settings", { nodeTag: "tag:segap-mgmt" })).json as TsCredentials;
    expect(own.nodeKeys).toMatchObject({ tag: "tag:segap-mgmt", source: "setting", canMint: true });
    expect(own.nodeKeys.reason).toMatch(/this server's own tag/);
    const back = (await call("PATCH", "/api/v1/tailscale/settings", { nodeTag: null })).json as TsCredentials;
    expect(back.nodeKeys.canMint).toBe(false);
    expect((await call("PATCH", "/api/v1/tailscale/settings", { nodeTag: "segap-node" })).status).toBe(400);
    // a client that carries tag:segap-node: that one, by default
    const both = await saveClient(["tag:segap-mgmt", "tag:segap-node"]);
    expect(both.nodeKeys).toEqual({ tag: "tag:segap-node", source: "default", canMint: true, reason: null });
  });

  it("logs in automatically on request with a key the server creates (tag:segap-node, single use, 1 h, revoked after)", async () => {
    // still paused after the logout: the router's next report starts no login
    router.sendTel();
    await sleep(500);
    expect(keyCount()).toBe(1);
    const r = await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", auto: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toEqual({ state: "Running", method: "auto", tag: "tag:segap-node" });
    keys.push(router.tsKeys.at(-1)!.key);
    const body = fake!.calls("POST /tailnet/-/keys").at(-1)!.body as any;
    expect(body).toMatchObject({ expirySeconds: 3600, description: "segap Depot router Guests",
      capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: ["tag:segap-node"] } } } });
    expect(fake!.keys.size).toBe(0);
    expect((await summary(routerId)).tsLoginPaused).toEqual([]);
    expect((await auditRows("device.ts.login")).at(-1)!.details).toMatchObject({ group: "g2", method: "auto", ok: true, tags: ["tag:segap-node"] });
  });

  it("logs a waiting node in by itself, once per episode; a network that goes and comes back is a new episode; not while switched off", async () => {
    expect((await call("PATCH", `/api/v1/devices/${routerId}`, { tsAutoLogin: false }, "op")).status).toBe(403);
    expect((await call("PATCH", `/api/v1/devices/${routerId}`, { tsAutoLogin: false })).json.device.tsAutoLogin).toBe(false);
    const before = keyCount();
    router.tsState["g2"] = "NeedsLogin";
    router.sendTel();
    await sleep(500);
    expect(keyCount()).toBe(before);
    expect((await call("PATCH", `/api/v1/devices/${routerId}`, { tsAutoLogin: true })).json.device.tsAutoLogin).toBe(true);
    router.sendTel();
    await waitFor(() => keyCount() === before + 1, "an automatic login");
    keys.push(router.tsKeys.at(-1)!.key);
    await waitFor(() => router.tsState["g2"] === "Running", "the node running");
    router.sendTel();
    await sleep(300);
    expect(keyCount()).toBe(before + 1);
    const a = await waitFor(async () => (await auditRows("device.ts.login")).find((x) => x.details.automatic === true && x.details.ok), "the audit entry");
    expect(a.user_id).toBeNull();
    expect(a.summary).toMatch(/^Depot router: logged in the Tailscale node of Guests automatically/);
    await waitFor(() => fake!.keys.size === 0, "the key revoked");
    expect((await info()).attempts).toEqual([expect.objectContaining({ group: "g2", ok: true, nextAt: null })]);
    // the network is not reported, then waits again: a new episode, a new login
    delete router.tsState["g2"];
    router.sendTel();
    await sleep(300);
    router.tsState["g2"] = "NeedsLogin";
    router.sendTel();
    await waitFor(() => keyCount() === before + 2, "a login in the new episode");
    keys.push(router.tsKeys.at(-1)!.key);
  });

  it("gives no key for a network its stored config lacks or that has no node, nor to a phone without the cap tailscale-nodes", async () => {
    const before = created();
    const seen = phone.received.length;
    router.telHook = (snap) => ({ ...snap, ts: [{ group: "g9", state: "NeedsLogin" }, { group: "g1", state: "NeedsLogin" }] });
    router.sendTel();
    // a phone that reports a waiting node without announcing the cap, even with automatic login on in the database
    await t.ctx.db.query("UPDATE devices SET ts_auto_login = true WHERE id = $1", [phoneId]);
    phone.telHook = (snap) => ({ ...snap, ts: [{ group: "g2", state: "NeedsLogin" }, { group: "g1", state: "NeedsLogin" }] });
    phone.sendTel();
    await sleep(800);
    expect(created()).toBe(before);
    expect(phone.received.slice(seen).filter((m) => m["t"] === "req" && String(m["op"]).startsWith("ts."))).toEqual([]);
    router.telHook = null;
    phone.telHook = null;
    await t.ctx.db.query("UPDATE devices SET ts_auto_login = false WHERE id = $1", [phoneId]);
  });

  it("backs off after a failed automatic login, and keeps the backoff while the node flaps", async () => {
    const before = keyCount();
    router.tsRefuse = "failed";
    router.tsState["g2"] = "NeedsLogin";
    router.sendTel();
    await waitFor(() => keyCount() === before + 1, "an automatic attempt");
    keys.push(router.tsKeys.at(-1)!.key);
    const i = await waitFor(async () => {
      const x = await info();
      return x.attempts[0]?.ok === false ? x : null;
    }, "the failed attempt");
    expect(i.attempts[0]!.message).toMatch(/invalid key/);
    expect(Date.parse(i.attempts[0]!.nextAt!)).toBeGreaterThan(Date.now() + 30_000);
    // within the backoff: no second attempt, also not after the node went Starting and back to NeedsLogin
    router.sendTel();
    router.tsState["g2"] = "Starting";
    router.sendTel();
    router.tsState["g2"] = "NeedsLogin";
    router.sendTel();
    await sleep(600);
    expect(keyCount()).toBe(before + 1);
    const a = await waitFor(async () => (await auditRows("device.ts.login")).find((x) => x.details.automatic === true && x.details.ok === false), "audit");
    expect(a.summary).toMatch(/automatic Tailscale login of Guests failed/);
    await waitFor(() => fake!.keys.size === 0, "the refused key revoked");
    router.tsRefuse = null;
  });

  it("creates at most one key at a time for a device, and at most mintsPerHour an hour", async () => {
    // both networks get a node; automatic login off while the admin's logins run
    await call("PATCH", `/api/v1/devices/${routerId}`, { tsAutoLogin: false });
    ((router.config["groups"] as Record<string, unknown>[])[0]!)["shareSubnet"] = true;
    router.send({ t: "evt", kind: "config.changed", data: { rev: router.configRev, config: router.config } });
    await waitFor(async () => (await call("GET", `/api/v1/devices/${routerId}/config`)).json.config.groups[0].shareSubnet === true, "the new config");
    router.tsState["g1"] = "NeedsLogin";
    router.tsDelayMs = 1200;
    const [a, b] = await Promise.all([
      call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g1", auto: true }),
      (async () => {
        await sleep(200);
        return call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", auto: true });
      })(),
    ]);
    router.tsDelayMs = 0;
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    expect(b.status).toBe(409);
    expect(b.json.error.message).toMatch(/another key for this device is in use/);
    keys.push(...router.tsKeys.slice(-1).map((k) => k.key));
    // the hourly limit, counted across networks and episodes
    const nodes = tsNodes(t.ctx);
    const used = (await info()).mintsLastHour;
    expect(used).toBeGreaterThanOrEqual(4);
    nodes.mintsPerHour = used + 1;
    try {
      const ok = await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", auto: true });
      expect(ok.status, JSON.stringify(ok.json)).toBe(200);
      keys.push(router.tsKeys.at(-1)!.key);
      const over = await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", auto: true });
      expect(over.status).toBe(429);
      expect(over.json.error.code).toBe("rate_limited");
      // and automatic login holds to it too
      await call("PATCH", `/api/v1/devices/${routerId}`, { tsAutoLogin: true });
      const count = created();
      router.tsState["g1"] = "NeedsLogin";
      router.tsState["g2"] = "Running";
      router.sendTel();
      const refused = await waitFor(async () => (await info()).attempts.find((x) => x.group === "g1" && !x.ok), "the refused automatic login");
      expect(refused.message).toMatch(/at most \d+ keys an hour/);
      expect(created()).toBe(count);
    } finally {
      nodes.mintsPerHour = 100;
      router.tsState["g1"] = "Running";
      router.sendTel();
    }
  });

  it("revokes a key the router may still be using only later, after a timeout", async () => {
    const nodes = tsNodes(t.ctx);
    nodes.loginTimeoutMs = 300;
    nodes.revokeDelayMs = 1500;
    router.tsHang = true;
    try {
      const r = await call("POST", `/api/v1/devices/${routerId}/ts/authkey`, { group: "g2", auto: true });
      expect(r.status).toBe(504);
      expect(r.json.error.code).toBe("device_timeout");
      keys.push(router.tsKeys.at(-1)!.key);
      // still there right after the timeout, gone some time later
      expect(fake!.keys.size).toBe(1);
      await waitFor(() => fake!.keys.size === 0, "the delayed revocation", 5000);
    } finally {
      router.tsHang = false;
      nodes.loginTimeoutMs = 60_000;
      nodes.revokeDelayMs = 5 * 60_000;
    }
  });

  it("creates one-off keys for admins (shown once, never stored), with the node tag or the tags asked for", async () => {
    expect((await call("POST", "/api/v1/tailscale/keys/one-off", {}, "op")).status).toBe(403);
    const r = await call("POST", "/api/v1/tailscale/keys/one-off", { description: "depot router luci" });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const k = r.json as TsOneOffKey;
    keys.push(k.key);
    expect(k).toMatchObject({ key: expect.stringMatching(/^tskey-auth-/), tags: ["tag:segap-node"] });
    expect(fake!.keys.get(k.id)!.capabilities!.devices!.create).toMatchObject({ reusable: false, preauthorized: true });
    const a = (await auditRows("tailscale.key.one_off")).at(-1)!;
    expect(a.details).toMatchObject({ keyId: k.id, tags: ["tag:segap-node"], description: "depot router luci" });
    // a tag the OAuth client may not give: the API's refusal, worded with what to do
    const bad = await call("POST", "/api/v1/tailscale/keys/one-off", { tags: ["tag:elsewhere"] });
    expect(bad.status).toBe(502);
    expect(bad.json.error.message).toMatch(/Tag for SegAP network nodes/);
  });

  it("logs a node out and, when asked, deletes its machine from the tailnet (by the node ID the router answered)", async () => {
    // segapd answers ts.logout with the node's ID (the simulator by this hook)
    router.opHook = (op) => (op === "ts.logout" ? { ok: { state: "NeedsLogin", nodeId: "nSIMGUESTS1" } } : null);
    fake!.addDevice({ nodeId: "nSIMGUESTS1", hostname: "segap-guests", addresses: ["100.64.7.21"] });
    const ts = t.ctx.tailscale!;
    const real = ts.removeMachines.bind(ts);
    try {
      // the real removal refuses while the server can't tell its own machine (no tailscaled here): passed on, not thrown
      const r = await call("POST", `/api/v1/devices/${routerId}/ts/logout`, { group: "g2", removeMachine: true });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ state: "NeedsLogin", tailnet: { removed: [], skipped: null,
        failed: [{ group: "g2", message: "cannot tell which machine is this server's own right now: not removed" }] } });
      expect(fake!.devices.has("nSIMGUESTS1")).toBe(true);
      expect((await auditRows("device.ts.logout")).at(-1)!.summary).toMatch(/its machine was not removed \(cannot tell which machine/);
      // what the logout hands to the removal (removeMachines itself: publicenroll.test.ts), and a removal that worked
      const refs: unknown[] = [];
      ts.removeMachines = async (rs) => {
        refs.push(...rs);
        return { removed: [{ group: "g2", nodeId: "nSIMGUESTS1", name: "segap-guests" }], failed: [], skipped: null };
      };
      const ok = await call("POST", `/api/v1/devices/${routerId}/ts/logout`, { group: "g2", removeMachine: true });
      expect(ok.json.tailnet.removed).toEqual([{ group: "g2", nodeId: "nSIMGUESTS1", name: "segap-guests" }]);
      expect(refs).toEqual([{ group: "g2", nodeId: "nSIMGUESTS1", ip: expect.any(String), hostname: expect.stringMatching(/^segap-/) }]);
      expect((await auditRows("device.ts.logout")).at(-1)!.summary).toMatch(/; removed its machine segap-guests from the tailnet$/);
      // without the flag: no removal, no tailnet part
      expect((await call("POST", `/api/v1/devices/${routerId}/ts/logout`, { group: "g2" })).json).toEqual({ state: "NeedsLogin" });
      expect(refs.length).toBe(1);
    } finally {
      ts.removeMachines = real;
      router.opHook = null;
    }
  });

  it("forgets a device's node state when it disconnects (its key count stays)", async () => {
    const before = await info();
    expect(before.attempts.length).toBeGreaterThan(0);
    router.close();
    await waitFor(async () => !(await summary(routerId)).online, "the router offline");
    const after = await info();
    expect(after.attempts).toEqual([]);
    expect(after.links).toEqual([]);
    expect(after.mintsLastHour).toBe(before.mintsLastHour);
    await router.connect();
    await waitFor(async () => (await summary(routerId)).online, "the router back");
  });

  it("never wrote a key or a login link into the audit log, the database or the server's log", async () => {
    const audit = JSON.stringify((await t.ctx.db.query("SELECT * FROM audit_log")).rows);
    const devices = JSON.stringify((await t.ctx.db.query("SELECT last_tel FROM devices")).rows);
    const log = logs.join("\n");
    expect(keys.length).toBeGreaterThan(8);
    for (const k of keys) {
      expect(audit).not.toContain(k);
      expect(devices).not.toContain(k);
      expect(log).not.toContain(k);
    }
    expect(audit).not.toMatch(/tskey-(auth|client)-[A-Za-z0-9]+-[A-Za-z0-9]+/);
    expect(devices).not.toContain("login.tailscale.com");
  });
});
