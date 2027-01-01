/*
 * Config sets end to end (harness.ts: real database, HTTP and WebSockets, simulated phones and a router): the Default
 * set changes nothing; a saved set reaches its devices (config.put) and they end in sync; an offline device gets it at
 * its hello; drift is put back by the round; a refused configuration is failed and not retried until Sync now;
 * switching sets, a site's set, the device page's edits keeping the set's items, following no set, Tailscale
 * auto-login, revisions and rollback, problems, the check, removing a set.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SECRET_MASK } from "@segap/shared";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { createSession } from "../src/auth.js";
import { ONE_NETWORK_NOTE, setRound, syncWait } from "../src/services/configsets.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

type J = Record<string, any>;

let t: TestServer;
let van1: SimAgent;
let depot: SimAgent;
let van2: SimAgent;
const ids = { van1: "", depot: "", van2: "", def: "", kit: "", night: "", site: "" };
const cfgOf = (s: SimAgent) => s.config as J;
const groups = (s: SimAgent) => cfgOf(s)["groups"] as J[];
const groupNamed = (s: SimAgent, name: string) => groups(s).find((g) => g["name"] === name);
const puts = (s: SimAgent) => s.received.filter((m) => m["t"] === "req" && m["op"] === "config.put").length;
const state = async (id: string) => (await t.api("GET", `/api/v1/devices/${id}/config-set`, undefined, "view")).json.state;
const waitState = (id: string, status: string, what = status) => waitFor(async () => {
  const s = await state(id);
  return s?.status === status ? s : null;
}, `${what} on ${id}`);

const net = (over: J = {}) => ({
  name: "Crew", password: { generate: true }, internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "", leaseHours: 12, tailscale: false,
  canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, platforms: ["android", "openwrt"], ...over,
});
const prof = (over: J = {}) => ({
  name: "Ops", ssid: "Ops-{mac4}", channel: 1, hidden: false, maxClients: 8, strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false, ...over,
});
const emptyDoc = () => ({ profiles: [], activeProfile: null, networks: [], clients: { blocked: [], fixed: [] }, defaults: {}, schedules: [], halow: { config: {} } });

async function enroll(name: string, platform?: "openwrt"): Promise<SimAgent> {
  const e = await t.api("POST", "/api/v1/enrollments", { name });
  const s = new SimAgent({ server: t.base, name, intervalS: 3600, ...(platform ? { platform } : {}) });
  await s.enroll(e.json.code);
  await s.connect();
  return s;
}

/** Saves [doc] on set [id] from its current revision. */
async function save(id: string, doc: J, name?: string): Promise<{ status: number; json: any }> {
  const cur = await t.api("GET", `/api/v1/config-sets/${id}`);
  return t.api("PUT", `/api/v1/config-sets/${id}`, { name: name ?? cur.json.set.name, description: cur.json.set.description, doc, baseRev: cur.json.set.rev });
}

async function docOf(id: string): Promise<J> {
  return (await t.api("GET", `/api/v1/config-sets/${id}`)).json.set.doc;
}

beforeAll(async () => {
  t = await startServer("configsets");
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  t.cookies["admin"] = ok.sid!;
  for (const role of ["viewer", "operator"] as const) {
    const r = await t.api("POST", "/api/v1/users", { username: role, displayName: role, role, password: `long-password-${role}` });
    t.cookies[role === "viewer" ? "view" : "op"] = await createSession(t.ctx.db, r.json.user.id, 1, "127.0.0.1", "test");
  }
  van1 = await enroll("Van 1");
  depot = await enroll("Depot", "openwrt");
  van2 = await enroll("Van 2");
  ids.van1 = van1.opts.deviceId!;
  ids.depot = depot.opts.deviceId!;
  ids.van2 = van2.opts.deviceId!;
  await waitFor(async () => {
    const q = await t.ctx.db.query("SELECT count(DISTINCT device_id)::int AS n FROM device_configs");
    return q.rows[0].n === 3 ? true : null;
  }, "configs");
});

afterAll(async () => {
  for (const s of [van1, depot, van2]) s?.close();
  await t?.close();
});

describe("config sets", () => {
  it("start with a Default set that sets nothing: every device follows it, in sync, unchanged", async () => {
    for (const id of [ids.van1, ids.depot, ids.van2]) await waitState(id, "in-sync");
    const l = await t.api("GET", "/api/v1/config-sets", undefined, "view");
    expect(l.status).toBe(200);
    expect(l.json.sets).toHaveLength(1);
    const d = l.json.sets[0];
    ids.def = d.id;
    // the status counts the devices and the HaLow units following the set (the simulator's units follow the Default set too)
    expect(d).toMatchObject({ name: "Default", isDefault: true, rev: 1, devices: 3, sites: 0, status: { pending: 0, failed: 0 } });
    expect(d.status.inSync).toBe(3 + d.units);
    expect(d.counts).toEqual({ profiles: 0, networks: 0, blocked: 0, fixed: 0, schedules: 0, defaults: 0, halowPaths: 0 });
    for (const s of [van1, depot, van2]) expect(puts(s)).toBe(0);
    await setRound(t.ctx);
    for (const s of [van1, depot, van2]) expect(puts(s)).toBe(0);
    const st = await state(ids.van1);
    expect(st).toMatchObject({ mode: "inherit", via: "default", set: { id: ids.def, name: "Default", rev: 1 }, status: "in-sync" });
  });

  it("shows in the device list the profiles, whose they are, and whether the set chooses the one in use", async () => {
    const van = async () => (await t.api("GET", "/api/v1/devices", undefined, "view")).json.devices.find((d: J) => d["id"] === ids.van1);
    const before = await van();
    expect(before.configSet).toEqual({ id: ids.def, name: "Default", choosesProfile: false });
    expect(before.profiles.length).toBeGreaterThan(0);
    expect(before.profiles.every((p: J) => p["fromSet"] === false)).toBe(true);
    expect(before.profiles.map((p: J) => p["id"])).toContain(before.activeProfileId);
    expect(before.auto24).toBe(false);
  });

  it("only lets admins change sets", async () => {
    expect((await t.api("POST", "/api/v1/config-sets", { name: "Nope" }, "op")).status).toBe(403);
    expect((await t.api("PUT", `/api/v1/config-sets/${ids.def}`, { name: "Default", description: "", doc: emptyDoc(), baseRev: 1 }, "view")).status).toBe(403);
    expect((await t.api("PUT", `/api/v1/devices/${ids.van1}/config-set`, { mode: "none" }, "op")).status).toBe(403);
    expect((await t.api("POST", `/api/v1/config-sets/${ids.def}/sync`, {}, "view")).status).toBe(403);
  });

  it("pushes a saved set to the devices following it, which end in sync", async () => {
    const c = await t.api("POST", "/api/v1/config-sets", { name: "Field kit", description: "vans and depots" });
    expect(c.status).toBe(200);
    ids.kit = c.json.set.id;
    expect(c.json.set).toMatchObject({ rev: 1, isDefault: false, devices: 0 });
    expect((await t.api("POST", "/api/v1/config-sets", { name: "field KIT" })).status).toBe(409);
    const doc = {
      ...emptyDoc(),
      networks: [net({ id: "fcrew00001" })],
      profiles: [prof({ id: "fops000001" })],
      clients: { blocked: [{ mac: "0E:5E:A1:00:7C:31", label: "lost tablet" }], fixed: [{ mac: "0E:5E:A1:00:7C:32", network: "fcrew00001", host: 20, label: "camera" }] },
    };
    const s = await save(ids.kit, doc);
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    expect(s.json.set.rev).toBe(2);
    expect(s.json.sync.devices).toEqual([]);
    // the password is generated and never shown
    expect(s.json.set.doc.networks[0].password).toBe(SECRET_MASK);
    // van 1 follows it
    const a = await t.api("PUT", `/api/v1/devices/${ids.van1}/config-set`, { mode: "set", setId: ids.kit });
    expect(a.status).toBe(200);
    expect(a.json.state).toMatchObject({ mode: "set", via: "device", status: "in-sync", set: { id: ids.kit, rev: 2 } });
    expect(a.json.state.managed).toEqual({ profiles: ["fops000001"], networks: ["fcrew00001"], blocked: ["0e:5e:a1:00:7c:31"], fixed: ["0e:5e:a1:00:7c:32"] });
    const crew = groupNamed(van1, "Crew")!;
    expect(crew).toMatchObject({ id: "fcrew00001", gateway: "192.168.10.1", dhcpStart: "192.168.10.100" });
    expect(String(crew["password"])).toMatch(/^[A-Za-z0-9]{12}$/);
    expect((cfgOf(van1)["profiles"] as J[]).find((p) => p["id"] === "fops000001")!["ssid"]).toMatch(/^Ops-[0-9a-f]{4}$/);
    expect(cfgOf(van1)["blockedMacs"]).toEqual(["0E:5E:A1:00:7C:31"]);
    expect((cfgOf(van1)["staticLeases"] as J[]).find((l) => l["mac"] === "0E:5E:A1:00:7C:32")).toMatchObject({ groupId: "fcrew00001", ip: "192.168.10.20" });
    // the device's own networks stay
    expect(groups(van1).map((g) => g["name"])).toEqual(["Home", "Guests", "Crew"]);
    const hist = await t.api("GET", `/api/v1/devices/${ids.van1}/config/history`, undefined, "view");
    expect(hist.json.revisions[0].comment).toBe("config set Field kit (rev 2)");

    // made the default: the router and van 2 follow it too
    const m = await t.api("POST", `/api/v1/config-sets/${ids.kit}/default`);
    expect(m.status).toBe(200);
    expect(m.json.sets.find((x: any) => x.id === ids.kit)).toMatchObject({ isDefault: true, devices: 3 });
    for (const id of [ids.depot, ids.van2]) await waitState(id, "in-sync");
    expect(groupNamed(depot, "Crew")).toMatchObject({ id: "fcrew00001", gateway: "192.168.10.1" });
    expect(groupNamed(van2, "Crew")!["password"]).toBe(crew["password"]);
    const v = await t.api("GET", `/api/v1/config-sets/${ids.kit}`, undefined, "view");
    expect(v.json.set.members.devices.map((d: any) => [d.name, d.via, d.status])).toEqual([
      ["Depot", "default", "in-sync"], ["Van 1", "device", "in-sync"], ["Van 2", "default", "in-sync"],
    ]);
    const audit = (await t.api("GET", "/api/v1/audit?limit=200")).json.entries.map((e: any) => e.action);
    expect(audit).toEqual(expect.arrayContaining(["configset.create", "configset.save", "configset.default", "device.configset", "configset.device.sync"]));
  });

  it("gives an offline device the change when it connects, and each platform its own networks", async () => {
    van2.close();
    await waitFor(async () => !(await t.api("GET", `/api/v1/devices/${ids.van2}`, undefined, "view")).json.device.online || null, "van 2 offline");
    const doc = await docOf(ids.kit);
    doc.networks.push(net({ id: "fcams00001", name: "Cams", platforms: ["android"], canReach: ["fcrew00001"] }));
    const s = await save(ids.kit, doc);
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    const by = Object.fromEntries((s.json.sync.devices as any[]).map((d) => [d.name, d]));
    expect(by["Van 1"].result).toBe("pushed");
    expect(by["Depot"].result).toBe("unchanged");
    expect(by["Van 2"]).toMatchObject({ result: "pending", message: "offline: it gets the change when it connects" });
    expect(groupNamed(van1, "Cams")).toMatchObject({ canReach: ["fcrew00001"] });
    expect(groupNamed(depot, "Cams")).toBeUndefined();
    expect((await state(ids.van2)).status).toBe("pending");
    van2 = new SimAgent({ server: t.base, name: "Van 2", intervalS: 3600, deviceId: ids.van2, token: van2.opts.token! });
    await van2.connect();
    await waitFor(() => (groupNamed(van2, "Cams") ? true : null), "van 2 gets Cams");
    await waitState(ids.van2, "in-sync");
  });

  it("finds drift when a device changes a set's item, and the round puts it back", async () => {
    const before = groupNamed(van1, "Crew")!["password"];
    groupNamed(van1, "Crew")!["password"] = "changed-locally";
    groupNamed(van1, "Crew")!["dns1"] = "9.9.9.9";
    van1.event("config.changed", { rev: van1.configRev, config: van1.config });
    const st = await waitState(ids.van1, "drift");
    expect(st.message).toContain('network "Crew" changed: password, DNS');
    expect(st.message).not.toContain("changed-locally");
    // a change of the device's own items is no drift
    await setRound(t.ctx);
    await waitState(ids.van1, "in-sync");
    expect(groupNamed(van1, "Crew")).toMatchObject({ password: before, dns1: "1.1.1.1" });
    groupNamed(van1, "Guests")!["leaseHours"] = 6;
    van1.event("config.changed", { rev: van1.configRev, config: van1.config });
    await waitFor(async () => {
      const r = await t.ctx.db.query("SELECT count(*)::int AS n FROM device_configs WHERE device_id = $1 AND source = 'device'", [ids.van1]);
      return r.rows[0].n >= 3 ? true : null;
    }, "the local change stored");
    await new Promise((r) => setTimeout(r, 300));
    expect((await state(ids.van1)).status).toBe("in-sync");
  });

  it("marks a refused configuration failed and tries it again only on Sync now", async () => {
    let refused = 0;
    van1.opHook = (op) => {
      if (op !== "config.put") return null;
      refused++;
      return { err: { code: "invalid", message: "Crew: the phone says no" } };
    };
    const doc = await docOf(ids.kit);
    doc.networks[0].leaseHours = 8;
    const s = await save(ids.kit, doc);
    const v1 = (s.json.sync.devices as any[]).find((d) => d.name === "Van 1");
    expect(v1).toMatchObject({ result: "failed" });
    expect(v1.message).toContain("Crew: the phone says no");
    expect(refused).toBe(1);
    expect((await state(ids.van1))).toMatchObject({ status: "failed" });
    // not by itself, also once the phone would take it
    await setRound(t.ctx);
    expect(refused).toBe(1);
    van1.opHook = null;
    await setRound(t.ctx);
    expect((await state(ids.van1)).status).toBe("failed");
    expect(groupNamed(van1, "Crew")!["leaseHours"]).toBe(12);
    // Sync now (an operator) tries it again
    const n = await t.api("POST", `/api/v1/config-sets/${ids.kit}/sync`, { deviceIds: [ids.van1] }, "op");
    expect(n.status).toBe(200);
    expect(n.json.devices).toEqual([expect.objectContaining({ deviceId: ids.van1, result: "pushed" })]);
    expect(groupNamed(van1, "Crew")!["leaseHours"]).toBe(8);
    expect((await state(ids.van1)).status).toBe("in-sync");
  });

  it("waits while a device takes no change now (an ESP32 board in safe mode), and sends it again by itself", async () => {
    let asked = 0;
    van1.opHook = (op) => (op === "config.put" ? (asked++, { err: { code: "busy", message: "Safe mode: the configuration before the last change runs" } }) : null);
    const doc = await docOf(ids.kit);
    doc.networks[0].leaseHours = 9;
    const s = await save(ids.kit, doc);
    expect((s.json.sync.devices as any[]).find((d) => d.name === "Van 1")).toMatchObject({ result: "pending", message: "waits: Safe mode: the configuration before the last change runs" });
    expect([asked, (await state(ids.van1)).status]).toEqual([1, "pending"]);
    expect(groupNamed(van1, "Crew")!["leaseHours"]).toBe(8);
    van1.opHook = null;
    await setRound(t.ctx);
    expect(groupNamed(van1, "Crew")!["leaseHours"]).toBe(9);
    expect((await state(ids.van1)).status).toBe("in-sync");
  });

  it("keeps the set's items when the device page saves a configuration", async () => {
    const cur = await t.api("GET", `/api/v1/devices/${ids.van1}/config`);
    const edited = structuredClone(cur.json.config);
    edited.groups = edited.groups.filter((g: J) => g.id !== "fcams00001");
    edited.groups.find((g: J) => g.id === "fcrew00001").name = "Renamed";
    edited.groups.push({ id: "g9", name: "Workshop", password: "workshop-pass-1", gateway: "192.168.77.1", prefix: 24, dhcpStart: "192.168.77.100",
      dhcpEnd: "192.168.77.200", leaseHours: 12, internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "", tailscale: false, canReach: [],
      exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true });
    const r = await t.api("PUT", `/api/v1/devices/${ids.van1}/config`, { config: edited, baseRev: cur.json.rev });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(groups(van1).map((g) => g["name"])).toEqual(["Home", "Guests", "Crew", "Workshop", "Cams"]);
    expect(groupNamed(van1, "Workshop")!["password"]).toBe("workshop-pass-1");
    expect((await state(ids.van1)).status).toBe("in-sync");
    // a ninth network is refused there
    const more = await t.api("GET", `/api/v1/devices/${ids.van1}/config`);
    const full = structuredClone(more.json.config);
    for (let i = 0; i < 4; i++) {
      full.groups.push({ ...full.groups.find((g: J) => g.id === "g9"), id: `g${20 + i}`, name: `Extra ${i}`, password: `extra-pass-${i}x`,
        gateway: `192.168.${200 + i}.1`, dhcpStart: `192.168.${200 + i}.100`, dhcpEnd: `192.168.${200 + i}.200` });
    }
    const bad = await t.api("PUT", `/api/v1/devices/${ids.van1}/config`, { config: full, baseRev: more.json.rev });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toContain("conflicts with config set Field kit");
  });

  it("turns the server's Tailscale auto-login on or off", async () => {
    const autoLogin = async (id: string) => (await t.ctx.db.query("SELECT ts_auto_login FROM devices WHERE id = $1", [id])).rows[0].ts_auto_login;
    expect(await autoLogin(ids.van1)).toBe(true);
    const doc = await docOf(ids.kit);
    doc.defaults = { tsAutoLogin: false, txPower: 11 };
    expect((await save(ids.kit, doc)).status).toBe(200);
    for (const id of [ids.van1, ids.van2, ids.depot]) expect(await autoLogin(id)).toBe(false);
    expect(cfgOf(van1)["txPower"]).toBe(11);
    expect((cfgOf(depot)["profiles"] as J[]).every((p) => p["txPower"] === 11)).toBe(true);
  });

  it("removes the old set's items when a device switches sets", async () => {
    const c = await t.api("POST", "/api/v1/config-sets", { name: "Night kit" });
    ids.night = c.json.set.id;
    const s = await save(ids.night, { ...emptyDoc(), networks: [net({ id: "fnight0001", name: "Night", password: "night-pass-1" })] });
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    const a = await t.api("PUT", `/api/v1/devices/${ids.van1}/config-set`, { mode: "set", setId: ids.night });
    expect(a.json.state).toMatchObject({ status: "in-sync", via: "device", set: { name: "Night kit" } });
    expect(groups(van1).map((g) => g["name"])).toEqual(["Home", "Guests", "Workshop", "Night"]);
    expect(cfgOf(van1)["blockedMacs"]).toEqual([]);
    expect((cfgOf(van1)["staticLeases"] as J[]).some((l) => l["mac"] === "0E:5E:A1:00:7C:32")).toBe(false);
    expect((cfgOf(van1)["profiles"] as J[]).map((p) => p["id"])).toEqual(["p1", "p2"]);
  });

  it("follows its site's set", async () => {
    const site = await t.api("POST", "/api/v1/sites", { name: "North yard" });
    ids.site = site.json.site.id;
    expect((await t.api("PATCH", `/api/v1/devices/${ids.van2}`, { siteId: ids.site })).status).toBe(200);
    // the site names no set: still the default
    expect((await state(ids.van2))).toMatchObject({ via: "default", set: { id: ids.kit } });
    expect((await t.api("PUT", `/api/v1/sites/${ids.site}/config-set`, { setId: ids.night })).status).toBe(200);
    const st = await waitState(ids.van2, "in-sync");
    expect(st).toMatchObject({ via: "site", set: { id: ids.night } });
    expect(groups(van2).map((g) => g["name"])).toEqual(["Home", "Guests", "Night"]);
    const l = await t.api("GET", "/api/v1/config-sets", undefined, "view");
    expect(l.json.sets.find((x: any) => x.id === ids.night)).toMatchObject({ devices: 2, sites: 1 });
    // the sites list names each site's set
    const sites = (await t.api("GET", "/api/v1/sites", undefined, "view")).json.sites as J[];
    expect(sites.find((x) => x.id === ids.site)).toMatchObject({ name: "North yard", configSetId: ids.night });
    // a site removed: back to the default
    expect((await t.api("DELETE", `/api/v1/sites/${ids.site}`)).status).toBe(200);
    await waitFor(async () => ((await state(ids.van2)).via === "default" && groupNamed(van2, "Crew") ? true : null), "van 2 back on the default");
  });

  it("keeps the items as the device's own when it follows no set", async () => {
    const a = await t.api("PUT", `/api/v1/devices/${ids.van1}/config-set`, { mode: "none" });
    expect(a.json.state).toMatchObject({ mode: "none", via: "none", set: null, status: "none" });
    expect(groups(van1).map((g) => [g["name"], g["id"]])).toEqual([["Home", "g1"], ["Guests", "g2"], ["Workshop", "g9"], ["Night", "g5"]]);
    expect(groupNamed(van1, "Night")!["password"]).toBe("night-pass-1");
  });

  it("refuses an edit from an old revision, and rolls back", async () => {
    const cur = await t.api("GET", `/api/v1/config-sets/${ids.night}`);
    const stale = await t.api("PUT", `/api/v1/config-sets/${ids.night}`, { name: "Night kit", description: "", doc: cur.json.set.doc, baseRev: cur.json.set.rev - 1 });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatchObject({ code: "conflict", details: { rev: cur.json.set.rev } });
    const doc = structuredClone(cur.json.set.doc);
    doc.networks[0].name = "Night shift";
    const s = await save(ids.night, doc);
    expect(s.json.set.rev).toBe(3);
    const revs = await t.api("GET", `/api/v1/config-sets/${ids.night}/revisions`, undefined, "view");
    expect(revs.json.revisions.map((r: any) => r.rev)).toEqual([3, 2, 1]);
    const detail = await t.api("GET", `/api/v1/config-sets/${ids.night}/revisions/2`, undefined, "view");
    expect(detail.json.revision.doc.networks[0]).toMatchObject({ name: "Night", password: SECRET_MASK });
    expect((await t.api("GET", `/api/v1/config-sets/${ids.night}/revisions/2?secrets=1`, undefined, "view")).status).toBe(403);
    expect((await t.api("GET", `/api/v1/config-sets/${ids.night}/revisions/2?secrets=1`)).json.revision.doc.networks[0].password).toBe("night-pass-1");
    const rb = await t.api("POST", `/api/v1/config-sets/${ids.night}/rollback`, { rev: 2, baseRev: 3 });
    expect(rb.status, JSON.stringify(rb.json)).toBe(200);
    expect(rb.json.set).toMatchObject({ rev: 4 });
    expect(rb.json.set.doc.networks[0].name).toBe("Night");
    expect((await t.api("GET", `/api/v1/config-sets/${ids.night}/revisions`)).json.revisions[0]).toMatchObject({ rev: 4, comment: "back to rev 2" });
    expect((await t.api("POST", `/api/v1/config-sets/${ids.night}/rollback`, { rev: 1, baseRev: 3 })).status).toBe(409);
  });

  it("refuses a set with problems, and checks a draft against every device", async () => {
    const doc = await docOf(ids.kit);
    doc.networks.push(net({ id: "fcrew00002", name: "crew", password: "other-pass-1" }));
    const bad = await save(ids.kit, doc);
    expect(bad.status).toBe(400);
    expect(bad.json.error.details).toContain('two networks are named "crew"');
    const draft = await docOf(ids.kit);
    draft.profiles[0].ssid = "Ops2-{mac4}";
    // the phones' own Home has this password (the simulated app's)
    draft.networks.push(net({ id: "fspare0001", name: "Spare", password: "home-pass-1", platforms: ["android"] }));
    const c = await t.api("POST", `/api/v1/config-sets/${ids.kit}/check`, { doc: draft }, "admin");
    expect(c.status).toBe(200);
    expect(c.json.problems).toEqual([]);
    const byName = Object.fromEntries((c.json.devices as any[]).map((d) => [d.name, d]));
    expect(byName["Depot"]).toMatchObject({ change: "change", summary: ['profile "Ops" changed: ssid'] });
    expect(byName["Van 2"].change).toBe("problem");
    expect(byName["Van 2"].problems).toEqual(['"Spare" (from the set) and the device\'s own "Home" have the same password: each network needs its own']);
    // nothing was saved
    expect((await docOf(ids.kit)).networks.map((n: J) => n.name)).toEqual(["Crew", "Cams"]);
    // admins only: the problems tell whether a password matches a device's own
    expect((await t.api("POST", `/api/v1/config-sets/${ids.kit}/check`, { doc: draft }, "op")).status).toBe(403);
    expect((await t.api("POST", `/api/v1/config-sets/${ids.kit}/check`, { doc: draft }, "view")).status).toBe(403);
  });

  it("can't remove the default set; removing another one lets its devices inherit", async () => {
    expect((await t.api("DELETE", `/api/v1/config-sets/${ids.kit}`)).status).toBe(409);
    expect((await t.api("PUT", `/api/v1/devices/${ids.depot}/config-set`, { mode: "set", setId: ids.night })).status).toBe(200);
    expect(groupNamed(depot, "Night")).toBeTruthy();
    expect(groupNamed(depot, "Crew")).toBeUndefined();
    expect((await t.api("DELETE", `/api/v1/config-sets/${ids.night}`)).status).toBe(200);
    expect((await state(ids.depot))).toMatchObject({ mode: "inherit", via: "default", set: { id: ids.kit }, status: "in-sync" });
    expect(groupNamed(depot, "Night")).toBeUndefined();
    expect(groupNamed(depot, "Crew")).toBeTruthy();
    const audit = (await t.api("GET", "/api/v1/audit?limit=300")).json.entries.map((e: any) => e.action);
    expect(audit).toEqual(expect.arrayContaining(["configset.delete", "configset.rollback", "site.configset", "configset.sync", "configset.device.leave"]));
  });

  it("numbers a set's new network in the device's address-plan block, also on an app that doesn't keep the plan's key", async () => {
    const on = await t.api("PUT", "/api/v1/addressing", { enabled: true, pool: "10.192.0.0/12" });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    const view = (await t.api("GET", "/api/v1/addressing")).json;
    const block = (view.devices as J[]).find((d) => d.deviceId === ids.depot)!.block as string;
    expect(block).toMatch(/^10\.(19[2-9]|20[0-7])\./);
    const cur = (await t.api("GET", `/api/v1/config-sets/${ids.kit}`)).json.set;
    const doc = { ...cur.doc, networks: [...cur.doc.networks, net({ id: "fplan00001", name: "Planned", password: "planned-pass-1", platforms: ["android", "openwrt"] })] };
    const put = await t.api("PUT", `/api/v1/config-sets/${ids.kit}`, { name: cur.name, description: cur.description, doc, baseRev: cur.rev });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    await waitFor(async () => (groupNamed(depot, "Planned") ? true : null), "the set's network on the depot router");
    const g = groupNamed(depot, "Planned")!;
    const [base, prefix] = block.split("/") as [string, string];
    const inBlock = (ip: string) => {
      const n = (x: string) => x.split(".").reduce((a, o) => a * 256 + Number(o), 0);
      const size = 2 ** (32 - Number(prefix));
      return n(ip) >= n(base) && n(ip) < n(base) + size;
    };
    expect(inBlock(String(g["gateway"])), `${g["gateway"]} in ${block}`).toBe(true);
    // the plan's key was only lent to the merge: the app that doesn't keep it never gets it
    expect(depot.config["addressing"]).toBeUndefined();
    expect((await t.api("PUT", "/api/v1/addressing", { enabled: false, pool: "10.192.0.0/12" })).status).toBe(200);
  });

  it("notes that a phone without root runs only its first network (the Shizuku engine)", async () => {
    // the depot router follows the set; van 2 becomes a phone without root that follows it too
    await t.ctx.db.query("UPDATE devices SET root = false WHERE id = $1", [ids.van2]);
    expect((await t.api("PUT", `/api/v1/devices/${ids.van2}/config-set`, { mode: "set", setId: ids.kit })).status).toBe(200);
    const view = (await t.api("GET", `/api/v1/config-sets/${ids.kit}`)).json.set;
    const v2 = (view.members.devices as J[]).find((d) => d.deviceId === ids.van2)!;
    expect(v2).toMatchObject({ status: "in-sync", message: ONE_NETWORK_NOTE });
    const depotRow = (view.members.devices as J[]).find((d) => d.deviceId === ids.depot)!;
    expect(depotRow.message).toBeNull();
    const c = await t.api("POST", `/api/v1/config-sets/${ids.kit}/check`, { doc: view.doc }, "admin");
    expect((c.json.devices as J[]).find((d) => d.deviceId === ids.van2)!.summary).toContain(ONE_NETWORK_NOTE);
    expect((await t.api("GET", `/api/v1/devices/${ids.van2}/config-set`)).json.state.message).toBe(ONE_NETWORK_NOTE);
    await t.ctx.db.query("UPDATE devices SET root = true WHERE id = $1", [ids.van2]);
  });

  it("saves at once when a device never answers: the others get it, the silent one goes on by itself", async () => {
    const was = syncWait.ms;
    syncWait.ms = 700;
    const onReq = (depot as unknown as { onReq: (m: J) => Promise<unknown> }).onReq;
    let held: J | null = null;
    // the router takes the change and is silent (its answer could not be built)
    (depot as unknown as { onReq: unknown }).onReq = async (m: J) => (m["op"] === "config.put" && !held ? void (held = m) : onReq.call(depot, m));
    try {
      const doc = await docOf(ids.kit);
      (doc["networks"] as J[])[0]!["dns2"] = "9.9.9.9";
      const t0 = Date.now();
      const r = await save(ids.kit, doc);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(Date.now() - t0).toBeLessThan(8000);
      const res = (id: string) => (r.json.sync.devices as J[]).find((d) => d.deviceId === id)!;
      expect(res(ids.van2)["result"]).toBe("pushed");
      expect(res(ids.depot)).toMatchObject({ name: "Depot", result: "running" });
      expect((await state(ids.depot)).status).toBe("syncing");
      // it answers after all: the push finishes without anyone waiting for it
      await onReq.call(depot, held!);
      await waitState(ids.depot, "in-sync");
    } finally {
      syncWait.ms = was;
      (depot as unknown as { onReq: unknown }).onReq = onReq;
    }
  });
});
