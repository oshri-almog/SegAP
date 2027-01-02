/*
 * An ESP32 device (SegAP 0.3) with four HaLow boards, end to end on the simulated one (tools/agent-sim/src/esp32.ts): its
 * configuration and the passwords it keeps, config sets with several networks (and while its setup page tries settings), where
 * positions are from, the topology, requests, the SD card, logins of its boards, and who may change a board's settings.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SECRET_MASK, type DeviceSummary, type NodeSummary, type Topology } from "@segap/shared";
import { defaultP4Config, Esp32Sim, P4_BOARDS, P4_B_LOGIN } from "../../tools/agent-sim/src/esp32.js";
import { resetBoardLogins } from "../src/services/boardLogins.js";
import { setRound } from "../src/services/configsets.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

type J = Record<string, any>;
let t: TestServer;
let sim: Esp32Sim;
let id = "";
const welcome: J = {};

const api = (method: string, path: string, body?: unknown, who = "admin") => t.api(method, `/api/v1${path}`, body, who);
const rows = async (sql: string, p: unknown[] = []) => (await t.ctx.db.query(sql, p)).rows as J[];
const device = async () => (await api("GET", `/devices/${id}`)).json as J;
const nodes = async () => (await api("GET", "/nodes")).json.nodes as NodeSummary[];
const unit = (serial: string) => waitFor(async () => (await nodes()).find((n) => n.factoryMac?.replace(/:/g, "") === serial), `unit ${serial}`);
const config = async () => (await api("GET", `/devices/${id}/config`)).json as { rev: string; config: J };
const put = async (change: (c: J) => void) => {
  const cur = await config();
  change(cur.config);
  return api("PUT", `/devices/${id}/config`, { config: cur.config, baseRev: cur.rev });
};
const ops = (op: string) => sim.received.filter((m) => m["t"] === "req" && m["op"] === op).map((m) => m["args"] as J);
const report = async () => {
  const from = sim.seq;
  sim.sendTel();
  await waitFor(async () => (await rows("SELECT last_seq FROM devices WHERE id = $1", [id]))[0]!.last_seq > from, "the report");
};

beforeAll(async () => {
  resetBoardLogins();
  t = await startServer("esp32");
  t.cookies["admin"] = (await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null)).sid!;
  for (const [name, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    await api("POST", "/users", { username: name, displayName: name, role, password: `long-password-${name}` });
    t.cookies[name] = (await t.api("POST", "/api/v1/auth/login", { username: name, password: `long-password-${name}` }, null)).sid!;
  }
  sim = new Esp32Sim({ server: t.base, intervalS: 3600, name: "Workshop P4", scaleMs: 50, rebootMs: 100 });
  await sim.enroll((await api("POST", "/enrollments", { name: "Workshop P4" })).json.code);
  id = sim.opts.deviceId!;
  Object.assign(welcome, await sim.connect());
  await waitFor(async () => (await api("GET", `/devices/${id}/config`)).status === 200, "the configuration");
  await unit(P4_BOARDS.c);
});
afterAll(async () => {
  sim?.close();
  await t?.close();
});

describe("the device and its configuration", () => {
  it("is known by what it can do, and told what the server can", async () => {
    const d = (await waitFor(async () => { const x = await device(); return x["telemetry"] && x; }, "its report"))["device"] as DeviceSummary;
    expect(d.board).toMatchObject({ kind: "esp32", carriers: true, multinet: false, routes: true, bands: ["2g"], chip: "ESP32-C6", gps: true, storage: true, remote: true });
    expect(d.location).toMatchObject({ source: "board", from: P4_BOARDS.c });
    expect(welcome["server"].features).toEqual(["login.ask", "segments", "esp32.v03"]);
  });

  it("keeps the Wi-Fi and HaLow passwords it has to itself", async () => {
    const c = (await config()).config;
    expect([c.esp32.wifi[0].password, c.usbLinks[0].halow.password]).toEqual([SECRET_MASK, SECRET_MASK]);
    const [row] = await rows("SELECT config FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1", [id]);
    // as it is: an older server, which would not decrypt it, still sends the device its mask
    expect([row!.config.esp32.wifi[0].password, row!.config.usbLinks[0].halow.password]).toEqual([SECRET_MASK, SECRET_MASK]);
    expect(row!.config.groups[0].password).toEqual({ $enc: expect.any(String) });
    // a new one goes there once; what comes back, and stays here, is the mask
    const r = await put((x) => { x.esp32.wifi.push({ ssid: "Cafe", password: "cafe-pass-1" }); });
    expect(r.status).toBe(200);
    expect(ops("config.put").at(-1)!["config"].esp32.wifi.map((w: J) => w.password)).toEqual([SECRET_MASK, "cafe-pass-1"]);
    expect(sim.secrets.get("wifi:Cafe")).toBe("cafe-pass-1");
    expect((await api("GET", `/devices/${id}/config?secrets=1`)).json.config.esp32.wifi[1].password).toBe(SECRET_MASK);
  });

  it("keeps the MQTT password to itself too, and refuses a broker without a name", async () => {
    let r = await put((x) => { x.esp32.mqtt = { enabled: true, host: "192.168.1.20", username: "segap", password: "broker-pass-1", discovery: true }; });
    expect(r.status).toBe(200);
    expect(ops("config.put").at(-1)!["config"].esp32.mqtt.password).toBe("broker-pass-1");
    expect(sim.secrets.get("mqtt")).toBe("broker-pass-1");
    const [row] = await rows("SELECT config FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1", [id]);
    expect(row!.config.esp32.mqtt).toMatchObject({ host: "192.168.1.20", password: SECRET_MASK });
    expect((await config()).config.esp32.mqtt.password).toBe(SECRET_MASK);
    expect((await api("GET", `/devices/${id}/config?secrets=1`)).json.config.esp32.mqtt.password).toBe(SECRET_MASK);
    expect((await api("GET", `/devices/${id}/config`, undefined, "view")).json.config.esp32.mqtt.password).toBe(SECRET_MASK);
    // the mask back: the device keeps the one it has
    r = await put((x) => { x.esp32.mqtt.topic = "segap/workshop"; });
    expect(r.status).toBe(200);
    expect(ops("config.put").at(-1)!["config"].esp32.mqtt.password).toBe(SECRET_MASK);
    expect(sim.secrets.get("mqtt")).toBe("broker-pass-1");
    r = await put((x) => { x.esp32.mqtt.host = ""; });
    expect([r.status, r.json.error.code]).toEqual([400, "invalid"]);
    expect(r.json.error.details).toContain("MQTT: type the broker's name or address");
  });

  it("answers what it refuses in its own words, and nothing changes", async () => {
    const before = (await config()).rev;
    const r = await put((c) => { c.groups[1].on = ["radio0"]; });
    expect([r.status, r.json.error.code]).toEqual([400, "invalid"]);
    expect(r.json.error.details).toContain("Home and Yard cams are both on this device's own radio: it carries one network (several come with version 0.3.1)");
    expect((await config()).rev).toBe(before);
  });
});

describe("its networks elsewhere", () => {
  it("the address plan shows the subnets it picked, and doesn't push at every hello", async () => {
    expect((await api("PUT", "/addressing", { enabled: true, pool: "10.192.0.0/12" })).status).toBe(200);
    const d = (await api("GET", "/addressing")).json.devices.find((x: J) => x.deviceId === id);
    expect(d.block).toBe("10.192.0.0/21");
    await report();
    const plan = (await api("GET", "/addressing")).json.devices.find((x: J) => x.deviceId === id);
    expect(plan.networks[0]).toMatchObject({ cidr: "10.192.0.0/24", segments: [{ on: "wifi:u2", cidr: "10.192.7.192/26" }, { on: "halow:u2", cidr: "10.192.7.128/26" }], issues: [] });
    const puts = ops("config.put").length;
    sim.dropConnection();
    await waitFor(async () => !(await device()).device.online, "the device offline");
    await sim.connect();
    await waitFor(() => ops("status.get").length + ops("watch.set").length >= 0 && t.ctx.agents.isOnline(id), "the device back");
    await new Promise((r) => setTimeout(r, 700));
    expect(ops("config.put").length).toBe(puts);
  });

  it("the topology shows a board's HaLow parent as a second way, what each board is for, and the radios", async () => {
    await report();
    const topo = (await api("GET", "/topology")).json as Topology;
    const all = await nodes();
    const node = (hostname: string) => `node:${all.find((n) => n.name === hostname)!.id}`;
    const to = (hostname: string) => topo.edges.filter((e) => e.to === node(hostname)).map((e) => [e.from, e.kind, e.role, e.extra]);
    expect(to("halow-yard")).toEqual([[`phone:${id}`, "usb", "wan", undefined], [node("halow-depot"), "halow", undefined, true]]);
    expect(to("halow-bench-a")).toEqual([[`phone:${id}`, "usb", "lan", undefined]]);
    const phone = topo.nodes.find((n) => n.refId === id)!.phone!;
    expect([phone.uplinks!.map((u) => u.name), phone.segments!.length, phone.ports!.length]).toEqual([["usb.u1", "wifi"], 4, 3]);
    expect(topo.nodes.filter((n) => n.kind === "device").map((n) => n.device!.on).sort()).toEqual(["Workshop P4", "halow-bench-a", "halow-bench-a", "halow-bench-c"]);
  });

  it("says where each position is from", async () => {
    const at = async (serial: string) => (await unit(serial)).position!;
    expect(await at(P4_BOARDS.c)).toMatchObject({ source: "gps", from: null });
    expect(await at(P4_BOARDS.a)).toMatchObject({ source: "phone", from: "Workshop P4" });
    const depot = (await nodes()).find((n) => n.name === "halow-depot")!;
    expect(depot.position).toMatchObject({ source: "shared", from: "halow-yard" });
    expect(depot.position!.lat).toBeCloseTo(sim.centre.lat + 0.01, 4);
    // a typed place of the device is told apart from a live one; the map too
    sim.config = { ...sim.config, location: { lat: 31.5, lon: 34.5 }, esp32: { ...(sim.config["esp32"] as J), gps: { prefer: "fixed" } } };
    await report();
    expect(await at(P4_BOARDS.a)).toMatchObject({ source: "host-fixed", from: "Workshop P4", lat: 31.5 });
    expect(await at(P4_BOARDS.c)).toMatchObject({ source: "gps" });
    expect((await device()).device.location).toMatchObject({ source: "fixed", from: null });
    expect((await api("GET", "/geo/map")).json.phones.find((p: J) => p.id === id).source).toBe("fixed");
    const points = (await api("GET", `/devices/${id}/track`, undefined, "view")).json.points as J[];
    expect(points.length).toBeGreaterThan(2);
    expect(points.at(-1)).toMatchObject({ lat: 31.5, lon: 34.5 });
  });
});

describe("requests", () => {
  const post = (path: string, body: unknown = {}, who = "op") => api("POST", `/devices/${id}/${path}`, body, who);

  it("are passed on for those who may", async () => {
    expect((await post("uplink", { name: "wifi" })).status).toBe(200);
    expect(sim.pinned).toBe("wifi");
    await waitFor(async () => (await device()).telemetry.uplinks.find((u: J) => u.name === "wifi").pinned, "the uplink in its report");
    expect([(await post("uplink", { name: "usb.u1" })).status, sim.pinned]).toEqual([200, "usb:u1"]);
    expect((await post("uplink", { name: "eth" })).json.error).toMatchObject({ code: "invalid", message: "'eth' is not an uplink of this device" });
    expect((await post("uplink", { name: "auto" })).status).toBe(200);
    expect((await post("uplink/fault", { name: "wifi", fault: "link", seconds: 60 })).status).toBe(403);
    expect((await post("uplink/fault", { name: "wifi", fault: "link", seconds: 60 }, "admin")).status).toBe(200);
    expect(sim.faults).toEqual([{ name: "wifi", fault: "link", seconds: 60 }]);
    expect((await post("port/look")).json.error).toMatch(/No Ethernet module/);
    expect((await post("radio/survey", { band: "2g" })).json.channels[2]).toMatchObject({ channel: 11, best: true });
    expect((await post("radio/survey", { band: "5g" })).status).toBe(400);
    expect((await post("gps/look")).json.state).toBe("none");
    expect((await post("usb/apply", { serial: P4_BOARDS.c })).status).toBe(200);
    expect(sim.applied).toEqual([{ serial: P4_BOARDS.c }]);
    expect((await post("uplink", { name: "wifi" }, "view")).status).toBe(403);
    expect((await post(`boards/${P4_BOARDS.xiao}/halow-scan`)).json.results).toHaveLength(1);
    const ch = (await api("GET", `/devices/${id}/boards/${P4_BOARDS.a}/halow-channels`)).json;
    expect([ch.region, ch.source, ch.channels.length > 0]).toEqual(["US", "unit", true]);
    expect((await api("GET", `/devices/${id}/boards/0E5EA10000FF/halow-channels`)).status).toBe(404);
  });

  it("a board's HaLow search works through a device that only has its login by the mark", async () => {
    const x = await unit(P4_BOARDS.xiao);
    const other = (await rows("INSERT INTO devices (name) VALUES ('Another device') RETURNING id"))[0]!["id"] as string;
    const trust = (dev: string, was: string) => rows("UPDATE node_trust SET device_id = $2 WHERE node_id = $1 AND device_id = $3 RETURNING 1", [x.id, dev, was]);
    expect(await trust(other, id)).toHaveLength(1);
    const scans = async () => Number((await rows("SELECT count(*) AS n FROM scan_samples WHERE node_id = $1", [x.id]))[0]!["n"]);
    const before = await scans();
    try {
      expect((await unit(P4_BOARDS.xiao)).via?.approved).toBe(false);
      expect((await api("POST", `/nodes/${x.id}/action`, { action: "scan" }, "op")).json.error.code).toBe("node_unapproved");
      expect((await post(`boards/${P4_BOARDS.xiao}/halow-scan`)).json.results).toHaveLength(1);
      expect(await scans()).toBe(before);
      expect((await api("GET", `/devices/${id}/boards/${P4_BOARDS.xiao}/halow-channels?region=US`)).json.source).toBe("unit");
      // the login the device has is not the board's
      sim.runningLogins[P4_BOARDS.xiao] = { user: "admin", pass: "another-one-1" };
      const r = await post(`boards/${P4_BOARDS.xiao}/halow-scan`);
      expect([r.status, r.json.error.message]).toEqual([409, "Workshop P4 has no login that this board takes: give it one on its page here, or type it on its own page"]);
    } finally {
      sim.runningLogins[P4_BOARDS.xiao] = null;
      await trust(id, other);
      await rows("DELETE FROM devices WHERE id = $1", [other]);
    }
  });

  it("need the version that has them", async () => {
    const conn = t.ctx.agents.get(id)!;
    const caps = conn.caps;
    conn.caps = caps.filter((c) => c !== "uplink.use" && c !== "storage");
    expect((await post("uplink", { name: "wifi" })).json.error.message).toBe("Workshop P4 doesn't have a choice of uplinks from here: it needs SegAP 0.3 or newer");
    expect((await api("GET", `/devices/${id}/storage`)).status).toBe(409);
    conn.caps = caps;
  });

  it("read, delete and format the SD card, the track only for admins", async () => {
    const card = (path: string, who = "op", method = "GET") => api(method, `/devices/${id}/storage${path}`, undefined, who);
    expect((await card("?dir=/logs")).json).toMatchObject({ files: [{ name: "2026-12-31.log", size: 540_000 }, { name: "2027-01-01.log" }], more: false });
    const res = await fetch(`${t.base}/api/v1/devices/${id}/storage/file?path=/logs/2026-12-31.log`, { headers: { cookie: `segap_sid=${t.cookies["op"]}` } });
    expect([res.status, res.headers.get("content-disposition")]).toEqual([200, 'attachment; filename="2026-12-31.log"']);
    expect(Buffer.from(await res.arrayBuffer()).equals(sim.files.get("logs/2026-12-31.log")!)).toBe(true);
    expect((await card("/file?path=Track/2026-12-31.csv")).status).toBe(403);
    expect((await card("/file?path=track/2026-12-31.csv", "admin")).status).toBe(200);
    expect((await card("/file?path=/logs/../track/x", "op")).status).toBe(400);
    expect((await card("/file?path=/logs/2027-01-01.log", "op", "DELETE")).status).toBe(403);
    expect((await card("/file?path=/logs/2027-01-01.log", "admin", "DELETE")).status).toBe(200);
    expect(sim.files.has("logs/2027-01-01.log")).toBe(false);
    expect((await post("storage/eject", undefined, "admin")).status).toBe(200);
    expect((await card("")).json.error.message).toMatch(/removed safely/);
    await post("storage/mount", undefined, "admin");
    expect((await post("storage/format", {}, "admin")).status).toBe(400);
    expect((await post("storage/format", { confirm: "format" }, "admin")).status).toBe(200);
    expect(sim.files.size).toBe(0);
    expect((await rows("SELECT action FROM audit_log WHERE target_id = $1 AND action LIKE 'device.storage%'", [id])).map((r) => r.action))
      .toEqual(["device.storage.read", "device.storage.read", "device.storage.delete", "device.storage.eject", "device.storage.mount", "device.storage.format"]);
  });
});

describe("its boards", () => {
  it("one whose login it doesn't have: an admin gives it, and the unit says who knows it", async () => {
    // the server knows RC32 B from before
    await rows("INSERT INTO nodes (hostname, factory_mac) VALUES ('halow-bench-b', '0E:5E:A1:00:00:03') ON CONFLICT DO NOTHING");
    const b = await unit(P4_BOARDS.b);
    expect((await api("PATCH", `/nodes/${b.id}`, { credentials: P4_B_LOGIN })).status).toBe(200);
    sim.askLogins();
    await report();
    const r = await waitFor(async () => ((await device()).device as DeviceSummary).loginRequests[0], "the login request");
    expect(r).toMatchObject({ serial: P4_BOARDS.b, nodeId: b.id });
    expect((await api("POST", `/login-requests/${r.id}`, { answer: "give" })).status).toBe(200);
    expect(sim.loginOk(P4_BOARDS.b)).toBe(true);
    await waitFor(async () => (await unit(P4_BOARDS.b)).usbAttached && (await device()).telemetry.rc32.find((x: J) => x.serial === P4_BOARDS.b).login === "ok", "the board with its login");
    const shown = (await api("GET", `/nodes/${b.id}`)).json;
    expect(shown.loginHolders).toMatchObject([{ deviceId: id, deviceName: "Workshop P4", removed: false, how: "click", renewedAt: null }]);
    expect((await api("GET", `/nodes/${b.id}`, undefined, "op")).json.loginHolders).toBeUndefined();
  });

  it("what the device sets on a board is changed there, not on the unit's page", async () => {
    const a = await unit(P4_BOARDS.a);
    expect(a.owns).toEqual({ deviceId: id, deviceName: "Workshop P4", parts: ["usb", "wan.ifs.usb", "wifi", "halow"] });
    const cur = (await api("GET", `/nodes/${a.id}/config`)).json as { rev: string; config: J };
    const wifi = structuredClone(cur.config);
    wifi.wifi.ap_ssid = "Other";
    const r = await api("PUT", `/nodes/${a.id}/config`, { config: wifi });
    expect([r.status, r.json.error.code, r.json.error.message]).toEqual([409, "node_owned", "set by Workshop P4: change the network there (wifi.ap_ssid)"]);
    expect((await api("POST", `/nodes/${a.id}/config/check`, { config: wifi })).json.local[0]).toMatch(/^set by Workshop P4/);
    const name = structuredClone(cur.config);
    name.sys.hostname = "halow-bench-a2";
    expect((await api("PUT", `/nodes/${a.id}/config`, { config: name, acknowledge: ["hostname"] })).json).toMatchObject({ paths: ["sys.hostname"] });
  });
});

describe("preparing a board that carries its network", () => {
  it("leaves the board's Wi-Fi password alone", async () => {
    const a = await unit(P4_BOARDS.a);
    await rows("UPDATE node_trust SET source = 'admin' WHERE node_id = $1", [a.id]);
    const r = await api("POST", `/nodes/${a.id}/prepare`, { pair: false, setAdminPass: false });
    expect([r.status, r.json.apPass, r.json.message]).toEqual([200, null, "not paired; its Wi-Fi password stays: Workshop P4 sets it; set sys.auto_update"]);
    expect(sim.usbPairs.at(-1)).toMatchObject({ serial: P4_BOARDS.a, setApPass: false });
    expect(sim.usbPairs.at(-1)).not.toHaveProperty("apPass");
  });
});

describe("boards without a link, and links without their board", () => {
  it("are in its report and on its page", async () => {
    const was = structuredClone(sim.config);
    const links = (sim.config["usbLinks"] as J[]);
    links[3] = { ...links[3], serial: "0E5EA10000EE" };
    await report();
    const list = (await device()).telemetry.rc32 as J[];
    expect(list.slice(3)).toMatchObject([{ linkId: "u4", serial: "0E5EA10000EE", up: false, error: "not plugged in" }, { linkId: "", serial: P4_BOARDS.c, where: "main", nodeId: null }]);
    expect(list[3]).not.toHaveProperty("where");
    expect((await api("GET", "/topology")).status).toBe(200);
    sim.config = was;
    await report();
  });
});

describe("a config set", () => {
  const net = (name: string, over: J = {}) => ({ name, password: `${name.toLowerCase()}-set-1`, internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "", leaseHours: 12, tailscale: false,
    canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, platforms: ["openwrt"], ...over });
  let setId = "";
  const state = async () => (await api("GET", `/devices/${id}/config-set`)).json.state as J;
  const saveSet = async (networks: J[]) => {
    const cur = (await api("GET", `/config-sets/${setId}`)).json.set as J;
    return api("PUT", `/config-sets/${setId}`, { name: cur["name"], description: "", baseRev: cur["rev"], doc: { ...cur["doc"], networks } });
  };

  it("brings all its networks; which radio a new one is on is chosen on the device", async () => {
    setId = (await api("POST", "/config-sets", { name: "Sites" })).json.set.id;
    expect((await saveSet([net("Home"), net("Crew"), net("Guests", { enabled: false })])).status).toBe(200);
    expect((await api("PUT", `/devices/${id}/config-set`, { mode: "set", setId })).status).toBe(200);
    await waitFor(async () => (await state())["status"] === "in-sync", "the set on the device");
    const groups = sim.config["groups"] as J[];
    expect(groups.map((g) => [g.name, g.on])).toEqual([["Home", ["radio0", "wifi:u2", "halow:u2"]], ["Yard cams", ["halow:u4"]], ["Crew", []], ["Guests", []]]);
    expect((await state())["message"]).toBe('Crew is on no radio or port: choose one under "Radios and ports"');
    // chosen there: no drift
    const crew = groups.find((g) => g.name === "Crew")!.id;
    sim.changeHere((c) => { c["groups"].find((g: J) => g.id === crew).on = ["wifi:u4"]; });
    await waitFor(async () => (await config()).config.groups.find((g: J) => g.id === crew).on.length === 1, "the change");
    await setRound(t.ctx);
    expect(await state()).toMatchObject({ status: "in-sync", message: null });
  });

  it("waits while somebody tries settings on the setup page", async () => {
    sim.trial = true;
    const cur = (await api("GET", `/config-sets/${setId}`)).json.set as J;
    expect((await saveSet(cur["doc"].networks.map((n: J) => ({ ...n, leaseHours: 6 })))).status).toBe(200);
    await waitFor(async () => (await state())["status"] === "pending", "the set waiting");
    expect((await state())["message"]).toBe("waits: New settings are being tried out on the device's own page");
    sim.trial = false;
    // undone there: the revision is the one the server has
    sim.changeHere(() => {});
    await waitFor(async () => (await state())["status"] === "in-sync", "the set after the trial");
    expect((sim.config["groups"] as J[]).find((g) => g.name === "Crew")!.leaseHours).toBe(6);
  });

  it("keeps the networks over a visit to 0.2.1", async () => {
    const on = () => (sim.config["groups"] as J[]).map((g) => [g.name, g.on]);
    const before = on();
    const caps = sim.caps;
    sim.caps = caps.filter((c) => !["net.carriers", "ts.routes", "rc32.login.ask", "uplink.use", "usb.apply", "gps", "storage"].includes(c));
    for (const c of [sim.caps, caps]) {
      sim.caps = c;
      sim.dropConnection();
      await waitFor(async () => !t.ctx.agents.isOnline(id), "the device offline");
      await sim.connect();
      await waitFor(() => t.ctx.agents.isOnline(id), "the device back");
      await setRound(t.ctx);
      expect((await state())["status"]).toBe("in-sync");
      expect(on()).toEqual(before);
    }
  });
});

describe("removing it", () => {
  it("names what it still knows", async () => {
    const r = (await api("DELETE", `/devices/${id}`)).json;
    expect(r.logins.map((l: J) => l.name)).toContain("halow-bench-b");
    expect(r.networks).toEqual(expect.arrayContaining(["Home", "Crew", "Office", "Cafe"]));
    expect(r.halowLinks).toEqual(["XIAO"]);
    expect(defaultP4Config()["ssid"]).toBe("SimP4");
  });
});
