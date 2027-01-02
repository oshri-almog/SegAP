/*
 * The demo's ESP32 device, "Workshop P4" (SegAP for ESP32-P4 0.3): four HaLow boards on its USB, three on a hub and one
 * on the main port. One joins the depot's HaLow network and gives it internet; two carry its Home network on their
 * Wi-Fi (channels 3 and 9) and on HaLow (access point, mesh gateway); one carries the network Yard cams on HaLow, has the
 * GPS receiver, and went back from a setting. One board waits for its login. It runs the rtl433 receivers too, sends to an
 * MQTT broker for Home Assistant, and leaves its firmware updates to this server: the last automatic one went back.
 * Everything is made up.
 */
import {
  CAP_AUTO24, CAP_CARRIERS, CAP_CONSOLE, CAP_COREDUMP, CAP_ESP32, CAP_GPS, CAP_INSTALL, CAP_LOGIN_ASK, CAP_MQTT, CAP_NODE_SIGN, CAP_RTL433, CAP_STORAGE,
  CAP_TRIAL, CAP_TS_ROUTES, CAP_UPGRADE, CAP_UPLINK_USE, CAP_USB_APPLY, ROUTER_CAPS, type GpsState, type LoginRequest, type PortTelemetry, type Rc32Telemetry,
  type SegmentTelemetry, type SoftwareAuto,
} from "@segap/shared";
import { offset } from "./random";
import {
  type PhoneModel, type UnitModel, DEVICE_P4, RIVER, UNIT_DEPOT, UNIT_P4_A, UNIT_P4_B, UNIT_P4_C, UNIT_P4_LINK, client, dev, group, phoneConfig, profile,
  unitConfig, usbLink,
} from "./world";

/** What an ESP32 device reports beside a router's parts, and what the server keeps for it. */
export interface Esp32Model {
  caps: string[];
  segments: SegmentTelemetry[];
  ports: PortTelemetry[];
  gps: GpsState;
  safeMode: number;
  crash: string | null;
  /** By link id: the new keys of its rc32[] entries. */
  boards: Record<string, Pick<Rc32Telemetry, "where" | "owns" | "login" | "pending" | "failed" | "factoryLogin">>;
  boardLogins: boolean;
  loginRequests: LoginRequest[];
  /** What this server's automatic update did (GET /software `auto`, without the settings, which are the configuration's). */
  autoUpdate: Pick<SoftwareAuto, "checkedAt" | "lastTry" | "rolledBack">;
  /** Its releases on GitHub, newest first. */
  releases: { version: string; name: string; prerelease: boolean; published: string }[];
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The boards' serials (u1 to u4). */
export const P4_SERIALS = ["0E5EA1000001", "0E5EA1000002", "0E5EA1000003", "0E5EA1000004"] as const;

type UnitBase = (o: Pick<UnitModel, "id" | "name" | "hostname" | "fw" | "halowMode" | "siteId" | "phoneId" | "ip"> & Partial<UnitModel>) => UnitModel;
type Link = (kind: string, up: number | null, ap: number | null, rtt: number | null, loss: number | null) => Pick<UnitModel, "link" | "linkBase">;

export function p4Config(): Record<string, unknown> {
  const radios = { "wifi:u2": { channel: 3 }, "wifi:u3": { channel: 9, txPower: 14 } };
  const p1: ReturnType<typeof profile> & Record<string, unknown> = { ...profile("p1", "Default", "WORKSHOP", 1, "AUTO"), bands: ["2g"], radios };
  const p2: typeof p1 = { ...profile("p2", "Night", "WORKSHOP", 1, "AUTO", { txPower: 8 }), bands: ["2g"], radios: { ...radios, "wifi:u3": { on: false } } };
  for (const p of [p1, p2]) delete (p as Record<string, unknown>)["engineMode"];
  const board = (id: string, name: string, i: number, over: Record<string, unknown>) =>
    ({ ...usbLink(id, name, P4_SERIALS[i]!, 10 + i, []), shareBoard: false, ...over });
  const c = phoneConfig({
    profiles: [p1, p2],
    groups: [
      {
        ...group({ id: "g1", name: "Home", password: "home-demo-8642", net: "10.192.40", canReach: ["g2", "u2"] }),
        on: ["radio0", "wifi:u2", "wifi:u3", "halow:u2", "halow:u3"], tailscale: true, shareSubnet: true, uplink: "auto", uplinkStrict: false,
      },
      {
        ...group({ id: "g2", name: "Yard cams", password: "cams-demo-7531", net: "10.192.41", internet: false }),
        on: ["halow:u4"], ssid: "WORKSHOP Yard cams", uplink: "auto", uplinkStrict: false,
      },
    ],
    usbLinks: [
      board("u1", "XIAO", 0, {
        mode: "RC32_ROUTER", internetSource: true,
        halow: { mode: "sta", ssid: "DEPOT-HALOW", password: "halow-demo-secret", bases: [] },
      }),
      board("u2", "RC32 A", 1, { tailscale: true, shareBoard: true, halow: { mode: "ap" } }),
      board("u3", "RC32 B", 2, { halow: { mode: "mesh_gw", ssid: "WORKSHOP-MESH", password: "mesh-demo-secret", channel: 40, bw: 2 } }),
      board("u4", "RC32 C", 3, { halow: { mode: "ap", channel: 28, bw: 1, maxStations: 6 } }),
    ],
    staticLeases: [{ mac: "0E:5E:A1:00:00:40", groupId: "g1", ip: "10.192.40.20", label: "label printer" }],
  });
  // radios belong to the profiles alone
  delete c["radios"];
  c["esp32"] = {
    uplinks: ["usb:u1", "eth", "wifi"], uplinkFailbackS: 60, uplinkCheck: { eth: "gateway" },
    wifi: [{ ssid: "Office", password: "office-demo-1122" }],
    country: "US", security: "wpa2", hotspotFallback: false, halowRegion: "US",
    eth: { module: "w5500" }, usbPort: { use: "boards" },
    gps: { mode: "off", useBoards: true, giveBoards: true, share: true },
    storage: { enabled: true },
    mqtt: { enabled: true, host: "192.168.1.20", port: 0, tls: false, username: "segap", password: "mqtt-demo-4711", discovery: true, location: true, commands: false },
    rtl433: { mqtt: { events: true, undecoded: false, discovery: true, minSeen: 2, maxDevices: 50 } },
    update: { auto: "server", window: { from: "02:00", to: "05:00" }, pre: false },
  };
  return c;
}

export function p4Device(now: number, config: Record<string, unknown>): PhoneModel {
  // the first radio of a network has its own subnet, the others a /26 each from the top of the device's block
  const home = (on: string, cidr: string, gateway: string, over: Partial<SegmentTelemetry> = {}): SegmentTelemetry =>
    ({ group: "g1", on, cidr, gateway, ssid: "WORKSHOP", channel: null, up: true, first: false, clients: 0, problem: null, ...over });
  const waiting = "RC32 B has other settings until SegAP has its login";
  return {
    id: DEVICE_P4,
    name: "Workshop P4",
    siteId: null,
    online: true,
    model: "DFRobot FireBeetle 2 ESP32-P4",
    android: "",
    root: false,
    appVersion: "0.3.0-1",
    platform: "openwrt",
    os: "ESP-IDF 5.5.5",
    arch: "esp32p4",
    enrolledAt: now - 2 * DAY,
    connectedAt: now - 7 * HOUR,
    lastSeenAt: now - 4000,
    engine: { state: "RUNNING", backend: "segapd", iface: "radio0", upstream: "usb.u1" },
    battery: null,
    location: { ...offset(RIVER, 420, 250), accM: 6, at: now - 12_000, source: "board", from: P4_SERIALS[3] },
    tailnetIp: "100.64.0.15",
    notes: "In the workshop: three boards on the USB hub, RC32 C with the GPS receiver on the main port.",
    clients: [
      { ...client("bench-laptop", "g1", "10.192.40.100", "bench-laptop", -49, now - 4 * HOUR, 72_200), on: "radio0" },
      { ...client("label-printer", "g1", "10.192.40.20", "label-printer", -62, now - 6 * HOUR, 26_000), mac: "0E:5E:A1:00:00:40", on: "radio0" },
    ],
    config,
    history: [],
    usb: [
      { linkId: "u1", serial: P4_SERIALS[0], name: "XIAO", nodeId: UNIT_P4_LINK, phoneIp: "192.168.171.2", boardIp: "192.168.171.1" },
      { linkId: "u2", serial: P4_SERIALS[1], name: "RC32 A", nodeId: UNIT_P4_A, phoneIp: "10.48.11.1", boardIp: "10.48.11.2" },
      { linkId: "u3", serial: P4_SERIALS[2], name: "RC32 B", nodeId: UNIT_P4_B, phoneIp: "10.48.12.1", boardIp: "10.48.12.2" },
      { linkId: "u4", serial: P4_SERIALS[3], name: "RC32 C", nodeId: UNIT_P4_C, phoneIp: "10.48.13.1", boardIp: "10.48.13.2" },
    ],
    router: {
      bootAt: now - 7 * HOUR - MIN,
      memAvailMB: 21,
      flashFreeKB: 1480,
      storage: { path: "/sd", freeMB: 28_904, totalMB: 29_810, state: "READY", error: null },
      radios: [
        { name: "radio0", id: "radio0", band: "2g", channel: 1, sharedWithUplink: false, up: true, chip: "ESP32-C6", fw: "2.13.1", bands: ["2g"], nets: 1 },
        { name: "wifi:u2", id: "wifi:u2", band: "2g", channel: 3, sharedWithUplink: false, up: true },
        { name: "wifi:u3", id: "wifi:u3", band: "2g", channel: 9, sharedWithUplink: false, up: false },
      ],
    },
    uplinks: [
      { name: "usb.u1", link: "u1", label: "XIAO", device: null, up: true, gateway: "192.168.171.1", metric: 10, internet: true, ip: "192.168.171.2",
        state: "ACTIVE", current: true, pinned: false, rttMs: 31, sinceS: 6 * 3600 },
      { name: "eth", label: "Ethernet", device: null, up: true, gateway: "192.168.1.1", metric: 20, internet: true, ip: "192.168.1.40",
        state: "STANDBY", current: false, pinned: false, rttMs: 9, sinceS: 7 * 3600 },
      { name: "wifi", label: "Wi-Fi", device: null, up: false, gateway: null, metric: 30, internet: null, ip: null,
        state: "DOWN", current: false, pinned: false, rttMs: null, sinceS: 7 * 3600 },
    ],
    tsAutoLogin: true,
    tsLoginPaused: [],
    esp32: {
      caps: [...ROUTER_CAPS, CAP_ESP32, CAP_AUTO24, CAP_NODE_SIGN, CAP_CONSOLE, CAP_COREDUMP, CAP_INSTALL, CAP_TRIAL, CAP_CARRIERS, CAP_UPLINK_USE, CAP_TS_ROUTES,
        CAP_LOGIN_ASK, CAP_USB_APPLY, CAP_GPS, CAP_STORAGE, CAP_UPGRADE, CAP_MQTT, CAP_RTL433],
      segments: [
        home("radio0", "10.192.40.0/24", "10.192.40.1", { channel: 1, first: true, clients: 2 }),
        home("wifi:u2", "10.192.47.192/26", "10.192.47.193", { channel: 3, clients: 2 }),
        home("wifi:u3", "10.192.47.128/26", "10.192.47.129", { channel: 9, up: false, problem: waiting }),
        home("halow:u2", "10.192.47.64/26", "10.192.47.65", { ssid: "WORKSHOP-HaLow", channel: 44, clients: 1 }),
        home("halow:u3", "10.192.47.0/26", "10.192.47.1", { ssid: "WORKSHOP-MESH", channel: 40, up: false, problem: waiting }),
        { group: "g2", on: "halow:u4", cidr: "10.192.41.0/24", gateway: "10.192.41.1", ssid: "WORKSHOP Yard cams-HaLow", channel: 28, up: true, first: true, clients: 2,
          problem: null },
      ],
      ports: [
        { name: "eth", model: "W5500", present: true, up: true, role: "wan", mbit: 100, mac: "0E:5E:A1:00:01:10", error: null },
        { name: "usbeth", model: null, present: false, up: false, role: "off", error: null },
        { name: "usbport", model: null, present: true, up: null, role: "off", use: "boards", error: null },
      ],
      gps: { state: "none" },
      safeMode: 0,
      crash: null,
      boards: {
        u1: { where: "hub 1", owns: ["usb", "halow"], login: "ok", pending: false, failed: null, factoryLogin: false },
        u2: { where: "hub 2", owns: ["usb", "wifi", "halow"], login: "ok", pending: false, failed: null, factoryLogin: false },
        u3: { where: "hub 3", owns: ["usb", "wifi", "halow"], login: "asked", pending: true, failed: null, factoryLogin: false },
        u4: { where: "main", owns: ["usb", "halow"], login: "ok", pending: false, failed: "HaLow power 30 dBm: the board allows at most 24 dBm in US", factoryLogin: false },
      },
      boardLogins: false,
      loginRequests: [{ id: "1", deviceId: DEVICE_P4, nodeId: UNIT_P4_B, serial: P4_SERIALS[2], unit: "RC32 B", paired: true, at: new Date(now - 3 * MIN).toISOString() }],
      autoUpdate: {
        checkedAt: new Date(now - 38 * MIN).toISOString(),
        lastTry: { at: new Date(now - 22 * HOUR).toISOString(), version: "0.3.1-1", from: "0.3.0-1", outcome: "rolled-back",
          message: "SegAP 0.3.1-1 did not prove itself: 0.3.0-1 runs again" },
        rolledBack: ["0.3.1-1"],
      },
      releases: [
        { version: "0.3.2-1", name: "SegAP for ESP32-P4 0.3.2-1", prerelease: false, published: new Date(now - 5 * HOUR).toISOString() },
        { version: "0.3.1-1", name: "SegAP for ESP32-P4 0.3.1-1", prerelease: false, published: new Date(now - 2 * DAY).toISOString() },
        { version: "0.3.0-1", name: "SegAP for ESP32-P4 0.3.0-1", prerelease: true, published: "2027-01-01T12:00:00Z" },
      ],
    },
  };
}

export function p4Units(now: number, unitBase: UnitBase, link: Link): UnitModel[] {
  const place = offset(RIVER, 420, 250);
  const common = { fw: "1.11.0", siteId: null, phoneId: DEVICE_P4, bootAt: now - 7 * HOUR,
    mgmt: { paired: true, kid: "7d20c4b8e1935fa6", pairedAt: now - 2 * DAY, parentOpen: false, pending: null, restartPending: false } } as const;
  const near = { ...place, source: "phone", from: "Workshop P4", at: now - 12_000 } as const;
  return [
    unitBase({
      ...common, id: UNIT_P4_LINK, name: "XIAO", hostname: "halow-yard", board: "xiao", backend: "morse", halowMode: "sta", ip: "192.168.165.30",
      serial: P4_SERIALS[0], parentId: UNIT_DEPOT, ...link("halow", -68, -70, 14, 0), temperatureC: 43.1,
      position: { ...near, source: "shared", from: "DEPOT" }, ifs: [["halow", "sta", true], ["usb", "lan", true]], halowSsid: "DEPOT-HALOW", halowChannel: 40,
    }),
    unitBase({
      ...common, id: UNIT_P4_A, name: "RC32 A", hostname: "halow-bench-a", halowMode: "ap", ip: "10.192.47.65", serial: P4_SERIALS[1], temperatureC: 39.2,
      position: near, ifs: [["halow", "ap", true], ["wifi", "ap", true], ["usb", "wan", true]], halowSsid: "WORKSHOP-HaLow", halowChannel: 44, wifiSsid: "WORKSHOP",
      devices: [
        dev("bench-tablet", "wifi", "10.192.47.202", -52, 4), dev("scanner", "wifi", "10.192.47.203", -66, 7), dev("gate-sensor", "halow", "10.192.47.74", -77, 24),
      ],
    }),
    unitBase({
      ...common, id: UNIT_P4_B, name: "RC32 B", hostname: "halow-bench-b", halowMode: "ap", ip: "192.168.150.1", serial: P4_SERIALS[2], temperatureC: 38.6,
      position: near, ifs: [["halow", "ap", true], ["usb", "wan", true]], halowSsid: "RC32-NEW", halowChannel: 44,
    }),
    unitBase({
      ...common, id: UNIT_P4_C, name: "RC32 C", hostname: "halow-bench-c", halowMode: "ap", ip: "10.192.41.1", serial: P4_SERIALS[3], temperatureC: 40.9,
      position: { ...place, source: "gps", at: now - 9000 }, gps: { state: "fix", sats: 10 }, ifs: [["halow", "ap", true], ["usb", "wan", true]],
      halowSsid: "WORKSHOP Yard cams-HaLow", halowChannel: 28,
      devices: [dev("cam-door", "halow", "10.192.41.100", -64, 11), dev("cam-roof", "halow", "10.192.41.101", -73, 19)],
    }),
  ];
}

/** The boards' own configurations, as SegAP set them (RC32 B's: as it came). */
export function p4UnitConfigs(): Record<string, Record<string, unknown>> {
  const lan = (iface: string, ip: string) => ({ iface, ip, dhcp: true, nat: false });
  const base = { eth: "off", battery: false } as const;
  return {
    [UNIT_P4_LINK]: unitConfig({ ...base, hostname: "halow-yard", mode: "sta", ssid: "DEPOT-HALOW", channel: 40, wifi: null, wan: ["halow"], lans: [{ ...lan("usb", "192.168.171.1"), nat: true }], gps: false }),
    [UNIT_P4_A]: unitConfig({ ...base, hostname: "halow-bench-a", mode: "ap", ssid: "WORKSHOP-HaLow", channel: 44, wifi: { mode: "ap", ssid: "WORKSHOP", channel: 3 }, wan: ["usb"], lans: [lan("halow", "10.192.47.65"), lan("wifi", "10.192.47.193")], gps: false }),
    [UNIT_P4_B]: unitConfig({ ...base, hostname: "halow-bench-b", mode: "ap", ssid: "RC32-NEW", channel: 44, wifi: null, wan: ["usb"], lans: [{ ...lan("halow", "192.168.150.1"), nat: true }], gps: false }),
    [UNIT_P4_C]: unitConfig({ ...base, hostname: "halow-bench-c", mode: "ap", ssid: "WORKSHOP Yard cams-HaLow", channel: 28, wifi: null, wan: ["usb"], lans: [lan("halow", "10.192.41.1")], gps: true }),
  };
}
