/*
 * GET /api/v1/topology against a real database (harness.ts): every field of every node kind, edge kinds and
 * times, and which devices it lists (each once, across phones; no routers; not a phone's own end of its USB
 * link). Phones are plain device rows reporting through the ingestion; the boards' JSON is built here as
 * HaLowRouter 1.8.1 sends it (and, for one board, as older firmware does).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Topology, TopologyEdge } from "@segap/shared";
import { startServer, type TestServer } from "./harness.js";

let t: TestServer;

beforeAll(async () => {
  t = await startServer("topology");
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  expect(ok.status).toBe(200);
  t.cookies["admin"] = ok.sid!;
  await t.api("POST", "/api/v1/users", { username: "view", displayName: "view", role: "viewer", password: "long-password-view" });
  t.cookies["view"] = (await t.api("POST", "/api/v1/auth/login", { username: "view", password: "long-password-view" }, null)).sid!;
});

afterAll(async () => {
  await t?.close();
});

/* ---------------------------------------------------------------- building telemetry */

type J = Record<string, unknown>;

const phone = async (name: string, o: { site?: string; tailnetIp?: string; appVersion?: string; model?: string } = {}): Promise<string> =>
  (await t.ctx.db.query(
    "INSERT INTO devices (name, online, site_id, tailnet_ip, app_version, model) VALUES ($1, true, $2, $3, $4, $5) RETURNING id",
    [name, o.site ?? null, o.tailnetIp ?? null, o.appVersion ?? null, o.model ?? null])).rows[0].id;

/** A board's raw GET /api/status. */
const status = (o: { host: string; mac: string; halowMac: string; ip: string; mode: string; fw?: string; battery?: number; fix?: boolean;
  wan?: string }) => ({
  sys: { hostname: o.host, mac: o.mac, fw: o.fw ?? "1.8.1", board: "rc32", halow_backend: "heltec", uptime: 3600, heap_free: 100_000, temp_c: 30 },
  halow: { mode: o.mode, mac: o.halowMac, ip: o.ip, connected: true, clients: [] },
  battery: o.battery !== undefined ? { enabled: true, state: "ok", percent: o.battery, voltage: 3.9 } : { enabled: false },
  gps: o.fix ? { enabled: true, fix: true, lat: 32.1, lon: 34.8, sats_used: 9, hdop: 1, fix_age_s: 1 } : { enabled: true, fix: false },
  ...(o.wan ? { wan: { iface: o.wan, up: true } } : {}),
});

/** A unit entry of GET /api/clients. */
const unit = (name: string, o: J = {}): J => ({
  name, ip: "", mac: "", parent: "", gw: "", fw: "1.8.1", self: false, age_s: 0, up_rssi: null, up_rtt_ms: null, up_loss: null, up_age_s: null, ...o,
});

/** A device entry of GET /api/clients (1.8.1: `kind`, not `router`). */
const device = (mac: string, unitName: string, iface: string, o: J = {}): J => ({
  mac, ip: "", iface, host: "", rssi: null, state: null, unit: unitName, kind: "client", active: true, last_seen_s: 0, rtt_ms: null, loss: null, ...o,
});

/** The board on the phone's USB: its status fetched at [at], its clients list a second before. */
const rc32 = (serial: string, st: unknown, units: J[], devices: J[], self: string, at: number) => ({
  linkId: "u1", serial, name: `RC32 ${serial}`, mode: "PHONE_ROUTER", iface: "usb0", ip: "10.48.1.2", phoneIp: "10.48.1.1", up: true, error: null,
  statusAt: at, status: st, clientsAt: at - 1000, clients: { self, share: true, units, devices },
});

const tel = (time: number, rc: unknown[], o: { battery?: J | null; clients?: J[] } = {}) => ({
  time, seq: 0, watch: false, phone: { configRev: null, clients: o.clients ?? [], battery: o.battery ?? null, location: null }, rc32: rc,
}) as never;

/* ---------------------------------------------------------------- the world */

const MAC = {
  phoneAUsb: "AE:00:00:00:0A:01", phoneBUsb: "AE:00:00:00:0B:01",
  pc: "02:00:00:00:0A:10", camera: "02:00:00:00:0A:11", sleepy: "02:00:00:00:0A:12", roamer: "02:00:00:00:0D:0D",
  router: "02:00:00:00:0A:09", oldRouter: "02:00:00:00:0A:08", sensor: "02:00:00:00:0B:20",
};

async function topology(): Promise<Topology> {
  const r = await t.api("GET", "/api/v1/topology", undefined, "view");
  expect(r.status).toBe(200);
  return r.json as Topology;
}

const nodeId = async (host: string): Promise<string> =>
  (await t.ctx.db.query("SELECT id FROM nodes WHERE hostname = $1", [host])).rows[0].id;

describe("topology", () => {
  let A = "", B = "", C = "", site = "";
  const ids: Record<string, string> = {};
  const T = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();

  beforeAll(async () => {
    const db = t.ctx.db;
    site = (await db.query("INSERT INTO sites (name) VALUES ('north') RETURNING id")).rows[0].id;
    A = await phone("a-phone", { site, tailnetIp: "100.70.1.2", appVersion: "1.5.0", model: "SM-G973F" });
    B = await phone("b-phone");
    C = await phone("c-phone");

    // A: an AP on its USB with a station (1.8.1) and an older unit under it; a laptop on A's hotspot
    const stX = status({ host: "x-ap", mac: "28:84:85:00:0A:01", halowMac: "7A:00:00:00:0A:01", ip: "192.168.150.1", mode: "ap", battery: 70, fix: true });
    const xUnits = [
      unit("x-ap", { ip: "10.48.1.2", self: true, up_rtt_ms: 2, up_loss: 0, up_age_s: 1,
        ifs: [["halow", "ap", true], ["usb", "wan", true]], battery: 69, gps: { state: "fix", sats: 9 }, uptime_s: 3600 }),
      unit("y-sta", { ip: "192.168.150.2", mac: "7A:00:00:00:0A:02", parent: "x-ap", age_s: 3, up_rssi: -71, up_rtt_ms: 14, up_loss: 1, up_age_s: 2,
        ifs: [["halow", "sta", true], ["wifi", "ap", true], ["eth", "lan", true], ["usb", "lan", true]], battery: 55,
        gps: { state: "no fix", sats: 0 }, uptime_s: 500 }),
      unit("z-old", { ip: "192.168.150.3", mac: "7A:00:00:00:0A:03", parent: "x-ap", fw: "1.6.0", age_s: 3, up_rssi: -80, up_age_s: 2 }),
    ];
    const xDevices = [
      // the station as the AP hears it, and two routers that are not units of the list (by kind; by the old flag)
      device("7A:00:00:00:0A:02", "x-ap", "halow", { kind: "router", rssi: -69, rtt_ms: 15, loss: 1, last_seen_s: 1 }),
      device(MAC.router, "x-ap", "eth", { kind: "router" }),
      { ...device(MAC.oldRouter, "x-ap", "wifi"), kind: undefined, router: true },
      // phone A's own end of its USB link
      device(MAC.phoneAUsb, "x-ap", "usb", { ip: "10.48.1.1" }),
      // a PC on the station's USB, a camera on its Ethernet, a tablet asleep, and a device phone B's network also lists
      device(MAC.pc, "y-sta", "usb", { ip: "192.168.151.2", host: "pc", last_seen_s: 1, rtt_ms: 2, loss: 0 }),
      device(MAC.camera, "y-sta", "eth", { ip: "192.168.120.20", host: "camera", last_seen_s: 2, rtt_ms: 1, loss: 0 }),
      device(MAC.sleepy, "y-sta", "wifi", { host: "sleepy", rssi: -60, active: false, last_seen_s: 300 }),
      device(MAC.roamer, "y-sta", "wifi", { host: "roamer", rssi: -50, last_seen_s: 5 }),
    ];
    await t.ctx.ingest.ingest(A, tel(T, [rc32("SXA", stX, xUnits, xDevices, "x-ap", T)], {
      battery: { pct: 64, charging: true, tempC: 30 },
      clients: [{ mac: "3c:22:fb:10:7a:02", hostname: "laptop", ip: "192.168.44.101", rssi: -55 }],
    }), true);

    // B: a mesh gate on its USB (its uplink is its Ethernet) with a mesh point
    const stM = status({ host: "m-gate", mac: "28:84:85:00:0B:01", halowMac: "7A:00:00:00:0B:01", ip: "10.42.0.1", mode: "mesh_gw", wan: "eth" });
    const mUnits = [
      unit("m-gate", { ip: "10.48.1.2", self: true, up_rtt_ms: 3, up_loss: 0, up_age_s: 1,
        ifs: [["halow", "gate", true], ["eth", "wan", true], ["usb", "lan", true]], battery: null, gps: null, uptime_s: 100 }),
      unit("n-point", { ip: "10.42.0.2", mac: "7A:00:00:00:0B:02", parent: "m-gate", up_rssi: -60, up_rtt_ms: 5, up_loss: 0, up_age_s: 1,
        ifs: [["halow", "mesh", true]], battery: 90, gps: null, uptime_s: 90 }),
    ];
    const mDevices = [
      device(MAC.phoneBUsb, "m-gate", "usb"),
      device(MAC.roamer, "n-point", "eth", { host: "roamer-b" }),
      device(MAC.sensor, "n-point", "eth", { host: "sensor" }),
    ];
    await t.ctx.ingest.ingest(B, tel(T, [rc32("SMB", stM, mUnits, mDevices, "m-gate", T)]), true);

    // C: an older board on its USB: no interfaces in its list, its status says its uplink is the USB
    const stO = status({ host: "o-old", mac: "28:84:85:00:0C:01", halowMac: "7A:00:00:00:0C:01", ip: "192.168.160.1", mode: "ap", fw: "1.7.0", wan: "usb" });
    const oUnits = [{ name: "o-old", ip: "10.48.1.2", mac: "", parent: "", self: true, age_s: 0, up_rtt_ms: 4, up_loss: 1, up_age_s: 1 }];
    await t.ctx.ingest.ingest(C, tel(T, [rc32("SOC", stO, oUnits, [], "o-old", T)]), true);

    for (const h of ["x-ap", "y-sta", "z-old", "m-gate", "n-point", "o-old"]) ids[h] = await nodeId(h);
    await db.query("UPDATE nodes SET site_id = $2 WHERE id = ANY($1::uuid[])", [[ids["x-ap"], ids["y-sta"]], site]);
    // a unit whose own status had no battery reading: its list's is used
    await db.query("UPDATE nodes SET battery_pct = NULL WHERE id = $1", [ids["n-point"]]);
  });

  it("fills every field of phones, units, devices and the internet", async () => {
    const topo = await topology();
    const node = (id: string) => {
      const n = topo.nodes.find((x) => x.id === id);
      expect(n, id).toBeDefined();
      return n!;
    };
    expect(node("internet")).toEqual({ id: "internet", kind: "internet", label: "Internet", sub: null, refId: null, online: null, ip: null,
      mac: null, siteId: null, lastSeenAt: null, viaPhone: null, unit: null, phone: null, device: null });

    const pa = node(`phone:${A}`);
    expect(pa).toMatchObject({ kind: "phone", label: "a-phone", sub: "online", refId: A, online: true, ip: "100.70.1.2", mac: null, siteId: site,
      viaPhone: null, unit: null, device: null, phone: { batteryPct: 64, charging: true, appVersion: "1.5.0", model: "SM-G973F" } });
    expect(Math.abs(Date.parse(pa.lastSeenAt!) - Date.now())).toBeLessThan(120_000);
    expect(node(`phone:${B}`)).toMatchObject({ online: true, ip: null, siteId: null,
      phone: { batteryPct: null, charging: null, appVersion: null, model: null } });

    const listAt = iso(T - 1000);
    const x = node(`node:${ids["x-ap"]}`);
    expect(x).toEqual({ id: `node:${ids["x-ap"]}`, kind: "unit", label: "x-ap", sub: "192.168.150.1", refId: ids["x-ap"], online: true,
      ip: "192.168.150.1", mac: "7A:00:00:00:0A:01", siteId: site, lastSeenAt: expect.any(String), viaPhone: "a-phone", phone: null, device: null,
      unit: { halowMode: "ap", fw: "1.8.1", board: "rc32", usbAttached: true,
        details: { ifs: [{ iface: "halow", role: "ap", up: true }, { iface: "usb", role: "wan", up: true }], batteryPct: 69,
          gps: { state: "fix", sats: 9 }, uptimeS: 3600, at: listAt },
        // its own status's reading, not its list's
        batteryPct: 70, hasPosition: true } });
    expect(node(`node:${ids["y-sta"]}`)).toMatchObject({ online: true, ip: "192.168.150.2", mac: "7A:00:00:00:0A:02", siteId: site, viaPhone: "a-phone",
      unit: { halowMode: "sta", fw: "1.8.1", board: null, usbAttached: false, batteryPct: 55, hasPosition: false,
        details: { ifs: [{ iface: "halow", role: "sta", up: true }, { iface: "wifi", role: "ap", up: true }, { iface: "eth", role: "lan", up: true },
          { iface: "usb", role: "lan", up: true }], batteryPct: 55, gps: { state: "no fix", sats: 0 }, uptimeS: 500, at: listAt } } });
    // older firmware: no details
    expect(node(`node:${ids["z-old"]}`).unit).toEqual({ halowMode: null, fw: "1.6.0", board: null, usbAttached: false, details: null, batteryPct: null,
      hasPosition: false });
    // the list's HaLow roles replace the status's modes (mesh_gw → gate)
    expect(node(`node:${ids["m-gate"]}`).unit).toMatchObject({ halowMode: "gate", usbAttached: true, batteryPct: null });
    expect(node(`node:${ids["n-point"]}`).unit).toMatchObject({ halowMode: "mesh", batteryPct: 90, details: { batteryPct: 90 } });

    const laptop = node(`client:${A}:3c:22:fb:10:7a:02`);
    expect(laptop).toEqual({ id: `client:${A}:3c:22:fb:10:7a:02`, kind: "device", label: "laptop", sub: "192.168.44.101", refId: null, online: true,
      ip: "192.168.44.101", mac: "3C:22:FB:10:7A:02", siteId: site, lastSeenAt: iso(T), viaPhone: "a-phone", unit: null, phone: null,
      device: { iface: "wifi", on: "a-phone", lastSeenS: null } });
    expect(node(`dev:${MAC.camera}`)).toEqual({ id: `dev:${MAC.camera}`, kind: "device", label: "camera", sub: "192.168.120.20", refId: null,
      online: true, ip: "192.168.120.20", mac: MAC.camera, siteId: site, lastSeenAt: iso(T - 1000 - 2000), viaPhone: "a-phone", unit: null,
      phone: null, device: { iface: "eth", on: "y-sta", lastSeenS: 2 } });
    expect(node(`dev:${MAC.sleepy}`)).toMatchObject({ online: false, ip: null, lastSeenAt: iso(T - 1000 - 300_000),
      device: { iface: "wifi", on: "y-sta", lastSeenS: 300 } });
    expect(node(`dev:${MAC.sensor}`)).toMatchObject({ online: true, siteId: null, viaPhone: "b-phone", device: { iface: "eth", on: "n-point", lastSeenS: 0 } });

    // ids are unique, and the order is as before: per phone (by name), the phone, its hotspot clients, its units, their devices
    const order = topo.nodes.map((n) => n.id);
    expect(new Set(order).size).toBe(order.length);
    const seq = ["internet", `phone:${A}`, laptop.id, `node:${ids["x-ap"]}`, `node:${ids["y-sta"]}`, `node:${ids["z-old"]}`, `dev:${MAC.camera}`,
      `phone:${B}`, `node:${ids["m-gate"]}`, `dev:${MAC.sensor}`, `phone:${C}`, `node:${ids["o-old"]}`].map((id) => order.indexOf(id));
    expect(seq.slice(0, 6)).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...seq].sort((a, b) => a - b)).toEqual(seq);
  });

  it("lists each device once, without routers or a phone's own end of its USB link", async () => {
    const topo = await topology();
    const devices = topo.nodes.filter((n) => n.kind === "device");
    const macs = devices.map((n) => n.mac);
    expect(new Set(macs).size).toBe(macs.length);
    // routers (by kind, or by the older flag) and the units themselves are not devices
    for (const m of [MAC.router, MAC.oldRouter, "7A:00:00:00:0A:02"]) expect(macs, m).not.toContain(m);
    // the phones' own USB ends are not devices; a PC on a station's USB is
    expect(macs).not.toContain(MAC.phoneAUsb);
    expect(macs).not.toContain(MAC.phoneBUsb);
    const pc = devices.find((n) => n.mac === MAC.pc)!;
    expect(pc).toMatchObject({ id: `dev:${MAC.pc}`, label: "pc", device: { iface: "usb", on: "y-sta" } });
    expect(topo.edges.find((e) => e.to === pc.id)).toMatchObject({ from: `node:${ids["y-sta"]}`, kind: "usb", rttMs: 2, loss: 0 });
    // listed in both phones' networks: once, the first phone's
    const roamer = devices.filter((n) => n.mac === MAC.roamer);
    expect(roamer.map((n) => [n.id, n.label, n.viaPhone])).toEqual([[`dev:${MAC.roamer}`, "roamer", "a-phone"]]);
    expect(topo.edges.filter((e) => e.to === `dev:${MAC.roamer}`).map((e) => e.from)).toEqual([`node:${ids["y-sta"]}`]);
    expect(macs.sort()).toEqual([MAC.pc, MAC.camera, MAC.sleepy, MAC.sensor, MAC.roamer, "3C:22:FB:10:7A:02"].sort());
  });

  it("gives edges their kind, values and time", async () => {
    const topo = await topology();
    const edge = (to: string): TopologyEdge => {
      const l = topo.edges.filter((e) => e.to === to);
      expect(l, to).toHaveLength(1);
      return l[0]!;
    };
    const listAt = iso(T - 1000);
    expect(edge(`phone:${A}`)).toEqual({ from: "internet", to: `phone:${A}`, kind: "uplink", upRssi: null, apRssi: null, rttMs: null, loss: null, at: null });
    // the USB board's own reading of its uplink, the USB: from its interfaces (1.8.1) or its status (older)
    expect(edge(`node:${ids["x-ap"]}`)).toEqual({ from: `phone:${A}`, to: `node:${ids["x-ap"]}`, kind: "usb", upRssi: null, apRssi: null,
      rttMs: 2, loss: 0, at: listAt, role: "lan" });
    expect(edge(`node:${ids["o-old"]}`)).toMatchObject({ from: `phone:${C}`, kind: "usb", rttMs: 4, loss: 1, at: listAt });
    // a board whose uplink is not the USB: no values on the USB edge
    expect(edge(`node:${ids["m-gate"]}`)).toEqual({ from: `phone:${B}`, to: `node:${ids["m-gate"]}`, kind: "usb", upRssi: null, apRssi: null,
      rttMs: null, loss: null, at: null, role: "lan" });
    expect(edge(`node:${ids["y-sta"]}`)).toEqual({ from: `node:${ids["x-ap"]}`, to: `node:${ids["y-sta"]}`, kind: "halow", upRssi: -71, apRssi: -69,
      rttMs: 14, loss: 1, at: listAt });
    expect(edge(`node:${ids["z-old"]}`)).toMatchObject({ kind: "halow", upRssi: -80, rttMs: null, loss: null, at: listAt });
    // a HaLow link in a mesh
    expect(edge(`node:${ids["n-point"]}`)).toMatchObject({ from: `node:${ids["m-gate"]}`, kind: "mesh", upRssi: -60, rttMs: 5, at: listAt });
    expect(edge(`client:${A}:3c:22:fb:10:7a:02`)).toEqual({ from: `phone:${A}`, to: `client:${A}:3c:22:fb:10:7a:02`, kind: "wifi", upRssi: null,
      apRssi: -55, rttMs: null, loss: null, at: iso(T) });
    expect(edge(`dev:${MAC.camera}`)).toEqual({ from: `node:${ids["y-sta"]}`, to: `dev:${MAC.camera}`, kind: "eth", upRssi: null, apRssi: null,
      rttMs: 1, loss: 0, at: listAt });
  });

  it("tells mesh links by either end's mode, as a status or a list names it", async () => {
    const db = t.ctx.db;
    const kind = async () => (await topology()).edges.find((e) => e.to === `node:${ids["n-point"]}`)!.kind;
    const set = (host: string, mode: string, details: unknown) =>
      db.query("UPDATE nodes SET halow_mode = $2, details = $3 WHERE id = $1", [ids[host], mode, details === null ? null : JSON.stringify(details)]);
    const meshIfs = { ifs: [{ iface: "halow", role: "mesh", up: true }], batteryPct: null, gps: null, uptimeS: 1, at: new Date().toISOString() };
    await set("m-gate", "ap", null);
    await set("n-point", "mesh_point", null);
    expect(await kind()).toBe("mesh");
    await set("m-gate", "mesh_gw", null);
    await set("n-point", "sta", null);
    expect(await kind()).toBe("mesh");
    await set("m-gate", "ap", null);
    expect(await kind()).toBe("halow");
    // the details' HaLow role counts too
    await set("n-point", "sta", meshIfs);
    expect(await kind()).toBe("mesh");
  });

  it("an offline phone's devices are not online, and its own USB end stays out", async () => {
    await t.ctx.db.query("UPDATE devices SET online = false WHERE id = $1", [A]);
    try {
      const topo = await topology();
      const byMac = (m: string) => topo.nodes.find((n) => n.kind === "device" && n.mac === m);
      expect(topo.nodes.find((n) => n.id === `phone:${A}`)).toMatchObject({ online: false, sub: "offline" });
      expect(byMac("3C:22:FB:10:7A:02")!.online).toBe(false);
      expect(byMac(MAC.camera)!.online).toBe(false);
      expect(byMac(MAC.phoneAUsb)).toBeUndefined();
      expect(topo.nodes.find((n) => n.id === `node:${ids["x-ap"]}`)!.unit!.usbAttached).toBe(false);
      // phone B's are as they were
      expect(byMac(MAC.sensor)!.online).toBe(true);
    } finally {
      await t.ctx.db.query("UPDATE devices SET online = true WHERE id = $1", [A]);
    }
  });
});
