/*
 * The demo's fictional world: sites, users, four phones, a SegAP router, a Linux board and nine HaLowRouter units in two parks, an ESP32
 * device with four more on its USB (esp32.ts), the devices behind them, configurations with history, enrollment codes and the audit log. Everything is made up (names,
 * addresses, positions) and built from `now`, so times read "a minute ago" whenever the page is opened.
 *
 * This is the store the mock backend (backend.ts) reads and writes, and the simulation (live.ts) moves.
 */
import type {
  AuditEntry, DeviceSummary, Enrollment, FirmwareImage, JobKind, PositionSource, RouterRadioTelemetry, RouterTelemetry, SegapImagesAnswer, Settings, Site, UplinkTelemetry,
  User,
} from "@segap/shared";
import { demoSegapImages } from "./updates";
import { type Esp32Model, p4Config, p4Device, p4UnitConfigs, p4Units } from "./esp32";
import { clientMacOf, hash32, macOf, offset, revOf } from "./random";

/* ---------------------------------------------------------------- the model */

export interface HotspotClientModel {
  mac: string;
  groupId: string;
  ip: string;
  hostname: string | null;
  rssi: number;
  linkDownKbps: number;
  linkUpKbps: number;
  uploadBytes: number;
  downloadBytes: number;
  uploadRate: number;
  downloadRate: number;
  connectedSince: number;
  /** ESP32 devices: the radio or port it is on. */
  on?: string;
}

export interface Revision {
  /** The stored row (history/:key, rollback). */
  id: string;
  /** The content (repeats after a rollback). */
  rev: string;
  config: Record<string, unknown>;
  source: "device" | "server";
  createdAt: number;
  user: { id: string; username: string } | null;
  comment: string | null;
  summary: string;
}

export interface UsbLinkModel {
  linkId: string;
  serial: string;
  name: string;
  nodeId: string;
  phoneIp: string;
  boardIp: string;
}

export interface PhoneModel {
  id: string;
  name: string;
  siteId: string | null;
  online: boolean;
  model: string;
  android: string;
  root: boolean;
  appVersion: string;
  /** A router's last upgrade from a release (the demo's software card). */
  lastUpgrade?: { ok: boolean; from: string; to: string; message: string };
  enrolledAt: number;
  connectedAt: number | null;
  lastSeenAt: number;
  engine: { state: "RUNNING" | "STOPPED" | "STARTING" | "FAILED"; backend: string; iface: string; upstream: string } | null;
  battery: { pct: number; charging: boolean; tempC: number } | null;
  /** `source`, `from`: an ESP32 device's (absent: a phone's fix, a router's fixed place). */
  location: { lat: number; lon: number; accM: number; at: number; source?: string; from?: string } | null;
  tailnetIp: string | null;
  notes: string;
  clients: HotspotClientModel[];
  /** The configuration with its real passwords; history[0] holds the same content. */
  config: Record<string, unknown>;
  history: Revision[];
  usb: UsbLinkModel[];
  /** "openwrt": a SegAP router (segapd); absent: a phone. */
  platform?: "android" | "openwrt";
  os?: string | null;
  arch?: string | null;
  /** Routers: what segapd reports about the router itself. */
  router?: RouterModel | null;
  uplinks?: UplinkTelemetry[];
  /** Routers: each network's own Tailscale node. */
  ts?: TsNodeModel[];
  tsAutoLogin?: boolean;
  /** Gets the logins of HaLow boards (an admin's switch). */
  boardLogins?: boolean;
  tsLoginPaused?: string[];
  /** An ESP32 device (cap esp32). */
  esp32?: Esp32Model;
}

export interface RouterModel {
  bootAt: number;
  memAvailMB: number;
  flashFreeKB: number;
  storage: NonNullable<RouterTelemetry["storage"]> | null;
  radios: RouterRadioTelemetry[];
}

export interface TsNodeModel {
  group: string;
  state: string;
  hostname: string;
  ip: string | null;
  authUrl: string | null;
  exit: { ip: string; name: string; online: boolean; active: boolean } | null;
  subnet: { cidr: string; approved: boolean } | null;
  version: string;
}

export interface UnitDeviceModel {
  mac: string;
  ip: string;
  name: string;
  iface: "halow" | "wifi" | "eth" | "usb";
  rssi: number | null;
  kind: string;
  active: boolean;
  lastSeenS: number;
  rttMs: number | null;
  loss: number | null;
}

export interface LinkModel {
  kind: string;
  upRssi: number | null;
  apRssi: number | null;
  rttMs: number | null;
  loss: number | null;
  at: number;
}

export interface UnitModel {
  id: string;
  name: string;
  hostname: string;
  factoryMac: string;
  halowMac: string;
  board: string | null;
  backend: string | null;
  fw: string;
  halowMode: string;
  siteId: string | null;
  online: boolean;
  lastSeenAt: number;
  phoneId: string;
  /** Set for the unit on its phone's USB. */
  serial: string | null;
  manageable: boolean;
  approved: boolean;
  parentId: string | null;
  ip: string;
  link: LinkModel | null;
  /** What the simulation moves the link values around. */
  linkBase: { upRssi: number | null; apRssi: number | null; rttMs: number | null; loss: number | null } | null;
  battery: { pct: number; voltage: number } | null;
  temperatureC: number | null;
  position: { lat: number; lon: number; source: PositionSource; at: number; from?: string } | null;
  fixedPosition: { lat: number; lon: number } | null;
  /** HaLowRouter 1.8.1+: its interfaces as [iface, role, up]; null on older firmware (no details). */
  ifs: [string, string, boolean][] | null;
  gps: { state: "no receiver" | "no fix" | "fix"; sats: number | null } | null;
  bootAt: number;
  /** When it last reported its details (1.8.1+). */
  detailsAt: number;
  devices: UnitDeviceModel[];
  /** Its HaLowRouter configuration with real passwords (null: read-only, never read). */
  config: Record<string, unknown> | null;
  history: Revision[];
  /** Moves around a loop in the park (its GPS track). */
  moving: boolean;
  halowSsid: string;
  halowChannel: number;
  wifiSsid: string | null;
  /** HaLowRouter 1.9 signed management (absent: firmware before 1.9). */
  mgmt?: DemoMgmt;
}

/** A demo unit's signed management: paired or not, and a change waiting for its confirm. */
export interface DemoMgmt {
  paired: boolean;
  kid: string | null;
  pairedAt: number | null;
  /** Pairing over HaLow is open (30 minutes after a boot). */
  parentOpen: boolean;
  pending: DemoPending | null;
  restartPending: boolean;
}
export interface DemoPending {
  id: string;
  state: "verifying" | "confirmed" | "reverted";
  autoConfirm: boolean;
  confirmS: number;
  deadline: number;
  paths: string[];
  createdAt: number;
  finishedAt: number | null;
  message: string | null;
  verified: boolean;
  /** The configuration before the change (a revert restores it). */
  before: Record<string, unknown>;
}

const isObjRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export interface World {
  /** The config set a device follows, as its summary shows it (set by the demo's config sets). */
  configSetOf?: (p: PhoneModel) => DeviceSummary["configSet"];
  /** When it was built (ms). */
  t0: number;
  signedIn: boolean;
  me: User;
  users: User[];
  sites: Site[];
  phones: PhoneModel[];
  units: UnitModel[];
  enrollments: Enrollment[];
  audit: AuditEntry[];
  settings: Settings;
  /** The next row id of a stored configuration. */
  nextRow: number;
  nextAudit: number;
  /** Firmware images on the server (fictional: no bytes; uploads, imports and installs are refused in the demo). */
  images: FirmwareImage[];
  /** Firmware for ESP32 devices on the server (fictional too), and what it offers. */
  segap: SegapImagesAnswer;
  /** The running job a unit is in (the backend's jobs, jobs.ts), for NodeSummary.job. */
  jobOf?: (unitId: string) => { id: string; kind: JobKind; state: "running" | "done" | "failed" | "cancelled" } | null;
}

/* ---------------------------------------------------------------- fixed ids and places */

export const SITE_NORTH = "5e000000-0000-4000-8000-000000000001";
export const SITE_RIVER = "5e000000-0000-4000-8000-000000000002";

export const PHONE_FIELD = "d0000000-0000-4000-8000-000000000001";
export const PHONE_VAN = "d0000000-0000-4000-8000-000000000002";
export const PHONE_CAR = "d0000000-0000-4000-8000-000000000003";
export const PHONE_SPARE = "d0000000-0000-4000-8000-000000000004";
/** The SegAP router (segapd on a GL-MT1300) at the river depot. */
export const ROUTER_DEPOT = "d0000000-0000-4000-8000-000000000005";
/** The ESP32 device (SegAP for ESP32-P4) in the workshop. */
export const DEVICE_P4 = "d0000000-0000-4000-8000-000000000006";
/** The Linux board (segapd on a Raspberry Pi) in the workshop: on the wire a router, with SegAP's two accounts. */
export const BOARD_PI = "d0000000-0000-4000-8000-000000000007";

/**
 * The devices on a SegAP new enough to enforce the access policy and to number new networks from their address
 * plan block (capabilities acl and addressing): all but the spare phone (app 1.4) and the ESP32 device.
 */
export const NEWER_SEGAP: ReadonlySet<string> = new Set([PHONE_FIELD, PHONE_VAN, PHONE_CAR, ROUTER_DEPOT, BOARD_PI]);

export const UNIT_BASE = "a0000000-0000-4000-8000-000000000001";
export const UNIT_OLD = "a0000000-0000-4000-8000-000000000002";
export const UNIT_PATROL = "a0000000-0000-4000-8000-000000000003";
export const UNIT_BASE2 = "a0000000-0000-4000-8000-000000000004";
export const UNIT_GATE = "a0000000-0000-4000-8000-000000000005";
export const UNIT_MESH_A = "a0000000-0000-4000-8000-000000000006";
export const UNIT_MESH_B = "a0000000-0000-4000-8000-000000000007";
export const UNIT_PIER = "a0000000-0000-4000-8000-000000000008";
export const UNIT_DEPOT = "a0000000-0000-4000-8000-000000000009";
/** The boards on the ESP32 device's USB: its internet, two access points, the cameras'. */
export const UNIT_P4_LINK = "a0000000-0000-4000-8000-00000000000a";
export const UNIT_P4_A = "a0000000-0000-4000-8000-00000000000b";
export const UNIT_P4_B = "a0000000-0000-4000-8000-00000000000c";
export const UNIT_P4_C = "a0000000-0000-4000-8000-00000000000d";

export const USER_DEMO = "c0000000-0000-4000-8000-000000000001";
const USER_OLGA = "c0000000-0000-4000-8000-000000000002";
const USER_VICTOR = "c0000000-0000-4000-8000-000000000003";
const USER_SAM = "c0000000-0000-4000-8000-000000000004";

/** A park with two masts (site North field) and, 3 km north, a second one by the river (site River depot). */
export const PARK = { lat: 52.3581, lon: 4.869 };
export const RIVER = { lat: 52.3865, lon: 4.876 };

/** The Patrol unit drives this loop: an ellipse along the park, one lap every 15 minutes. */
export const PATROL_LOOP = { centre: PARK, rx: 640, ry: 170, periodMs: 15 * 60_000 };

export function patrolPosition(t: number): { lat: number; lon: number } {
  const a = ((t % PATROL_LOOP.periodMs) / PATROL_LOOP.periodMs) * 2 * Math.PI;
  return offset(PATROL_LOOP.centre, PATROL_LOOP.rx * Math.cos(a), PATROL_LOOP.ry * Math.sin(a));
}

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/* ---------------------------------------------------------------- configurations */

interface GroupSpec {
  id: string;
  name: string;
  password: string;
  /** The /24's first three octets (10.192.16: the address plan's block of the device, ADDRESS-PLAN.md). */
  net: string;
  internet?: boolean;
  seeEachOther?: boolean;
  leaseHours?: number;
  canReach?: string[];
}

export function group(g: GroupSpec) {
  return {
    id: g.id,
    name: g.name,
    password: g.password,
    gateway: `${g.net}.1`,
    prefix: 24,
    dhcpStart: `${g.net}.100`,
    dhcpEnd: `${g.net}.200`,
    leaseHours: g.leaseHours ?? 12,
    internet: g.internet ?? true,
    devicesSeeEachOther: g.seeEachOther ?? true,
    dns1: "1.1.1.1",
    dns2: "9.9.9.9",
    tailscale: false,
    canReach: g.canReach ?? [],
    exitNodeIp: "",
    exitNodeName: "",
    shareSubnet: false,
    enabled: true,
  };
}

export function profile(id: string, name: string, ssid: string, channel: number, engineMode: string, over: Record<string, unknown> = {}) {
  return {
    id,
    name,
    ssid,
    channel,
    hidden: false,
    maxClients: 10,
    bssid: macOf(`bssid:${ssid}`),
    iface: "swlan0",
    wifiMode: "KEEP",
    strictIsolation: true,
    band5: false,
    channel5: 0,
    txPower: 0,
    bandwidth40: false,
    macMode: "RANDOM",
    engineMode,
    ...over,
  };
}

export function phoneConfig(opts: {
  profiles: ReturnType<typeof profile>[];
  /** Routers add their per-network fields (uplink, uplinkStrict). */
  groups: (ReturnType<typeof group> & Record<string, unknown>)[];
  usbLinks: Record<string, unknown>[];
  staticLeases?: Record<string, unknown>[];
  blockedMacs?: string[];
}): Record<string, unknown> {
  const p = opts.profiles[0]!;
  const { id: _id, name: _name, ...radio } = p;
  return {
    ...radio,
    groups: opts.groups,
    staticLeases: opts.staticLeases ?? [],
    blockedMacs: opts.blockedMacs ?? [],
    profiles: opts.profiles,
    activeProfile: p.id,
    usbLinks: opts.usbLinks,
  };
}

export function usbLink(id: string, name: string, serial: string, net: number, remote: string[]) {
  return {
    id,
    name,
    serial,
    mode: "PHONE_ROUTER",
    enabled: true,
    gateway: `10.48.${net}.1`,
    prefix: 24,
    peerIp: `10.48.${net}.2`,
    dns1: "1.1.1.1",
    dns2: "9.9.9.9",
    internet: true,
    tailscale: false,
    canReach: [],
    remoteSubnets: remote,
    internetSource: false,
    otherAppsMayReach: false,
  };
}

const clone = <T>(v: T): T => structuredClone(v);

/** A HaLowRouter configuration as the board's /api/config gives it (passwords in clear here). */
export function unitConfig(o: {
  hostname: string;
  mode: string;
  ssid: string;
  channel: number;
  bases?: string[];
  wifi: { mode: string; ssid?: string; channel?: number } | null;
  eth: string;
  wan: string[];
  lans: { iface: string; ip: string; dhcp: boolean; nat: boolean }[];
  battery: boolean;
  gps: boolean;
}): Record<string, unknown> {
  return {
    sys: { hostname: o.hostname, admin_user: "admin", admin_pass: `demo-${o.hostname.slice(-4)}-pass`, remote_admin: true, tz: "Europe/Amsterdam", led: true },
    halow: {
      mode: o.mode,
      ssid: o.ssid,
      pass: "halow-demo-secret",
      region: "US",
      channel: o.channel,
      bw: 2,
      tx_power: 24,
      bases: o.bases ?? [],
      ...(o.mode.startsWith("mesh") ? { mesh_id: o.ssid, mesh_fwding: true } : {}),
    },
    wifi: o.wifi
      ? { mode: o.wifi.mode, ap_ssid: o.wifi.ssid ?? "", ap_pass: "wifi-demo-pass", ap_channel: o.wifi.channel ?? 6, sta_ssid: "", sta_pass: "" }
      : { mode: "off", ap_ssid: "", ap_pass: "", ap_channel: 6, sta_ssid: "", sta_pass: "" },
    eth: { mode: o.eth },
    wan: { order: o.wan, ping_target: "1.1.1.1" },
    lans: o.lans.map((l) => ({ ...l, mask: "255.255.255.0" })),
    battery: { enabled: o.battery, sense_pin: o.battery ? 1 : -1 },
    gps: { enabled: o.gps, baud: 9600 },
    telemetry: { interval_s: 60 },
  };
}

/* ---------------------------------------------------------------- building it */

function rev(w: World, config: Record<string, unknown>, at: number, source: "device" | "server", by: User | null, comment: string | null, summary: string): Revision {
  return {
    id: String(w.nextRow++),
    rev: revOf(config),
    config: clone(config),
    source,
    createdAt: at,
    user: by ? { id: by.id, username: by.username } : null,
    comment,
    summary,
  };
}

/** The field crew's printer (a fixed IP on Crew): the access policy's demo rules name it by this MAC. */
export const PRINTER_MAC = "0E:5E:A1:00:00:10";

export function client(key: string, groupId: string, ip: string, hostname: string | null, rssi: number, since: number, down: number): HotspotClientModel {
  return {
    mac: key === "printer" ? PRINTER_MAC : clientMacOf(`client:${key}`),
    groupId,
    ip,
    hostname,
    rssi,
    linkDownKbps: down,
    linkUpKbps: Math.round(down * 0.85),
    uploadBytes: Math.round(down * 900),
    downloadBytes: Math.round(down * 9500),
    uploadRate: Math.round(down * 0.04),
    downloadRate: Math.round(down * 0.6),
    connectedSince: since,
  };
}

export function dev(name: string, iface: UnitDeviceModel["iface"], ip: string, rssi: number | null, rttMs: number | null, over: Partial<UnitDeviceModel> = {}): UnitDeviceModel {
  return { mac: macOf(`dev:${name}`), ip, name, iface, rssi, kind: "client", active: true, lastSeenS: 2, rttMs, loss: rttMs === null ? null : 0, ...over };
}

/** Fictional firmware images: two from a HaLowRouter release, one bench build. Their hashes are made up. */
function demoImages(now: number, olga: User): FirmwareImage[] {
  const hash = (seed: string) => Array.from({ length: 8 }, (_, i) => (hash32(`${seed}:${i}`) >>> 0).toString(16).padStart(8, "0")).join("");
  const by = (u: User) => ({ id: u.id, username: u.username });
  const release = (board: "rc32" | "xiao", size: number, ago: number): FirmwareImage => ({
    id: `f1000000-0000-4000-8000-00000000000${board === "rc32" ? 1 : 2}`, filename: board === "rc32" ? "HaLowRouter-v1.10.1.bin" : "HaLowRouter-xiao-v1.10.1.bin",
    version: "1.10.1", board, halow: board === "rc32" ? "heltec" : "morse", tagged: true, size, sha256: hash(`img:${board}`), notes: "HaLowRouter v1.10.1 release",
    source: "github", sourceUrl: `https://github.com/oshri-almog/HaLowRouter/releases/download/v1.10.1/${board === "rc32" ? "HaLowRouter-v1.10.1.bin" : "HaLowRouter-xiao-v1.10.1.bin"}`,
    createdAt: new Date(now - ago).toISOString(), user: by(olga), inUse: 0,
  });
  return [
    release("rc32", 2_912_448, 6 * DAY),
    release("xiao", 2_781_232, 6 * DAY),
    { id: "f1000000-0000-4000-8000-000000000003", filename: "HaLowRouter-v1.10.1-bench.bin", version: "1.10.1-bench", board: "rc32", halow: "heltec", tagged: true,
      size: 2_913_104, sha256: hash("img:bench"), notes: "Bench build with verbose HaLow logging: for the test rig only", source: "upload", sourceUrl: null,
      createdAt: new Date(now - 2 * DAY).toISOString(), user: by(olga), inUse: 0 },
  ];
}

export function createWorld(now: number = Date.now()): World {
  const me: User = {
    id: USER_DEMO,
    username: "demo",
    displayName: "Demo Admin",
    role: "admin",
    disabled: false,
    createdAt: new Date(now - 40 * DAY).toISOString(),
    lastLoginAt: new Date(now - 2 * MIN).toISOString(),
  };
  const users: User[] = [
    me,
    { id: USER_OLGA, username: "olga", displayName: "Olga Operator", role: "operator", disabled: false, createdAt: new Date(now - 32 * DAY).toISOString(), lastLoginAt: new Date(now - 5 * HOUR).toISOString() },
    { id: USER_VICTOR, username: "victor", displayName: "Victor Viewer", role: "viewer", disabled: false, createdAt: new Date(now - 20 * DAY).toISOString(), lastLoginAt: new Date(now - 3 * DAY).toISOString() },
    { id: USER_SAM, username: "sam", displayName: "Sam (seasonal)", role: "operator", disabled: true, createdAt: new Date(now - 90 * DAY).toISOString(), lastLoginAt: new Date(now - 45 * DAY).toISOString() },
  ];
  const olga = users[1]!;

  const w: World = {
    t0: now,
    signedIn: true,
    me,
    users,
    sites: [
      { id: SITE_NORTH, name: "North field", notes: "The park: BASE by the pavilion, BASE 2 by the east gate.", deviceCount: 0, nodeCount: 0 },
      { id: SITE_RIVER, name: "River depot", notes: "Van at the depot; mesh along the river to the pier.", deviceCount: 0, nodeCount: 0 },
    ],
    phones: [],
    units: [],
    enrollments: [],
    audit: [],
    settings: { retention: { rawDays: 30, fiveMinDays: 180, hourDays: 1095 }, telemetry: { intervalS: 60, watchIntervalS: 5, location: true } },
    nextRow: 101,
    nextAudit: 1,
    images: demoImages(now, olga),
    segap: demoSegapImages(now, olga),
  };

  /* ------------------------------------------------ phones */

  const fieldUsb = usbLink("u1", "RC32 BASE", "7C9EBD3A5E10", 2, ["192.168.150.0/24"]);
  let fieldCfg = phoneConfig({
    profiles: [
      profile("p1", "Default", "FIELD-NET", 6, "AUTO"),
      profile("p2", "Event day", "FIELD-EVENT", 11, "ROOT", { maxClients: 16, txPower: 14 }),
    ],
    groups: [
      group({ id: "g1", name: "Crew", password: "crew-demo-1234", net: "10.192.16", canReach: ["g2"] }),
      group({ id: "g2", name: "Guests", password: "guest-demo-5678", net: "10.192.17", seeEachOther: false, leaseHours: 4 }),
    ],
    usbLinks: [fieldUsb],
    staticLeases: [{ mac: PRINTER_MAC, groupId: "g1", ip: "10.192.16.60", label: "printer" }],
  });
  const field: PhoneModel = {
    id: PHONE_FIELD,
    name: "Field S10",
    siteId: SITE_NORTH,
    online: true,
    model: "SM-G973F",
    android: "12",
    root: true,
    appVersion: "1.5",
    enrolledAt: now - 38 * DAY,
    connectedAt: now - 3 * HOUR - 12 * MIN,
    lastSeenAt: now - 3000,
    engine: { state: "RUNNING", backend: "ROOT", iface: "swlan0", upstream: "rmnet_data0" },
    battery: { pct: 82, charging: false, tempC: 33.1 },
    location: { ...offset(PARK, 22, -14), accM: 9, at: now - 20_000 },
    tailnetIp: "100.64.0.10",
    notes: "Lives in the pavilion; BASE is on its USB.",
    clients: [
      client("crew-laptop", "g1", "10.192.16.104", "crew-laptop", -52, now - 2 * HOUR, 72_200),
      client("printer", "g1", "10.192.16.60", "printer", -61, now - 3 * HOUR, 24_000),
      client("guest-phone", "g2", "10.192.17.117", null, -74, now - 25 * MIN, 39_000),
    ],
    config: fieldCfg,
    history: [],
    usb: [{ linkId: "u1", serial: fieldUsb.serial, name: fieldUsb.name, nodeId: UNIT_BASE, phoneIp: "10.48.2.1", boardIp: "10.48.2.2" }],
  };
  // its history, oldest first, then newest first
  {
    const v1 = clone(fieldCfg);
    (v1["staticLeases"] as unknown[]).length = 0;
    ((v1["groups"] as Record<string, unknown>[])[1]!)["leaseHours"] = 12;
    ((v1["profiles"] as Record<string, unknown>[])[1]!)["maxClients"] = 10;
    const v2 = clone(v1);
    v2["staticLeases"] = clone(fieldCfg["staticLeases"]);
    const v3 = clone(v2);
    ((v3["profiles"] as Record<string, unknown>[])[1]!)["maxClients"] = 16;
    const h = [
      rev(w, v1, now - 38 * DAY, "device", null, null, "first revision"),
      rev(w, v2, now - 6 * DAY, "server", olga, "Static lease for the printer", "staticLeases"),
      rev(w, v3, now - 26 * HOUR, "device", null, null, "profiles[p2].maxClients"),
      rev(w, fieldCfg, now - 2 * HOUR, "server", me, "Guests: shorter leases", "groups[g2].leaseHours"),
    ];
    field.history = h.reverse();
  }

  const vanUsb = usbLink("u1", "RC32 GATE", "7C9EBD3A6F20", 3, ["192.168.160.0/24"]);
  const vanCfg = phoneConfig({
    profiles: [profile("p1", "Depot", "VAN-NET", 11, "SHIZUKU")],
    groups: [group({ id: "g1", name: "Van", password: "van-demo-2468", net: "10.192.32" })],
    usbLinks: [vanUsb],
  });
  const van: PhoneModel = {
    id: PHONE_VAN,
    name: "Van Tab S8",
    siteId: SITE_RIVER,
    online: true,
    model: "SM-X906B",
    android: "14",
    root: false,
    appVersion: "1.5",
    enrolledAt: now - 21 * DAY,
    connectedAt: now - 3 * HOUR - 5 * MIN,
    lastSeenAt: now - 4000,
    engine: { state: "RUNNING", backend: "SHIZUKU", iface: "swlan0", upstream: "wlan0" },
    battery: { pct: 64, charging: true, tempC: 30.4 },
    location: { ...offset(RIVER, 8, 6), accM: 14, at: now - 30_000 },
    tailnetIp: "100.64.0.11",
    notes: "",
    clients: [
      client("van-tablet", "g1", "10.192.32.112", "van-tablet", -45, now - 3 * HOUR, 86_700),
      client("dashcam", "g1", "10.192.32.121", "dashcam", -58, now - 3 * HOUR, 26_000),
    ],
    config: vanCfg,
    history: [],
    usb: [{ linkId: "u1", serial: vanUsb.serial, name: vanUsb.name, nodeId: UNIT_GATE, phoneIp: "10.48.3.1", boardIp: "10.48.3.2" }],
  };
  {
    const v1 = clone(vanCfg);
    ((v1["groups"] as Record<string, unknown>[])[0]!)["dns2"] = "";
    van.history = [rev(w, v1, now - 21 * DAY, "device", null, null, "first revision"), rev(w, vanCfg, now - 4 * DAY, "server", olga, "Second DNS server", "groups[g1].dns2")].reverse();
  }

  const carCfg = phoneConfig({
    profiles: [profile("p1", "Car", "CAR-WIFI", 1, "ROOT", { maxClients: 4 })],
    groups: [group({ id: "g1", name: "Car", password: "car-demo-1357", net: "10.192.0" })],
    usbLinks: [],
  });
  const car: PhoneModel = {
    id: PHONE_CAR,
    name: "Car head unit",
    siteId: null,
    online: true,
    model: "T10-Pro",
    android: "13",
    root: true,
    appVersion: "1.5",
    enrolledAt: now - 12 * DAY,
    connectedAt: now - 47 * MIN,
    lastSeenAt: now - 6000,
    engine: { state: "RUNNING", backend: "ROOT", iface: "swlan0", upstream: "wlan0" },
    battery: null,
    location: { ...offset(PARK, -760, 260), accM: 6, at: now - 45_000 },
    tailnetIp: "100.64.0.12",
    notes: "Parked by the west entrance.",
    clients: [client("rear-screen", "g1", "10.192.0.110", "rear-screen", -40, now - 40 * MIN, 144_400)],
    config: carCfg,
    history: [],
    usb: [],
  };
  car.history = [rev(w, carCfg, now - 12 * DAY, "device", null, null, "first revision")];

  const spareCfg = phoneConfig({
    profiles: [profile("p1", "Default", "SPARE-NET", 6, "SHIZUKU")],
    // still the app's own subnet: offline since before the address plan was turned on (it moves when it connects)
    groups: [group({ id: "g1", name: "Spare", password: "spare-demo-9753", net: "192.168.50" })],
    usbLinks: [],
  });
  const spare: PhoneModel = {
    id: PHONE_SPARE,
    name: "Spare A52",
    siteId: SITE_NORTH,
    online: false,
    model: "SM-A525F",
    android: "13",
    root: false,
    appVersion: "1.4",
    enrolledAt: now - 30 * DAY,
    connectedAt: null,
    lastSeenAt: now - 2 * HOUR - 10 * MIN,
    engine: null,
    battery: { pct: 41, charging: false, tempC: 29.0 },
    location: { ...offset(PARK, 110, 70), accM: 18, at: now - 2 * HOUR - 12 * MIN },
    tailnetIp: null,
    notes: "Backup phone, kept in the site box.",
    clients: [],
    config: spareCfg,
    history: [],
    usb: [],
  };
  spare.history = [rev(w, spareCfg, now - 30 * DAY, "device", null, null, "first revision")];

  /* ------------------------------------------------ the SegAP router */

  const depotPos = offset(RIVER, 230, 170);
  const depotUsb = usbLink("u1", "RC32 DEPOT", "7C9EBD3A7A30", 5, ["192.168.165.0/24"]);
  const routerRadio = { bands: ["2g", "5g"], width5: 80, channel5: 36 };
  const depotProfile = { ...profile("p1", "Default", "DEPOT-NET", 6, "AUTO"), ...routerRadio };
  delete (depotProfile as Record<string, unknown>)["engineMode"];
  const depotCfg = phoneConfig({
    profiles: [depotProfile],
    groups: [
      { ...group({ id: "g1", name: "Staff", password: "staff-demo-2468", net: "10.192.8", canReach: ["g2"] }), uplink: "auto" },
      { ...group({ id: "g2", name: "Cameras", password: "cams-demo-1357", net: "10.192.9", seeEachOther: false }), shareSubnet: true, uplink: "wan", uplinkStrict: false },
    ],
    usbLinks: [depotUsb],
  });
  Object.assign(depotCfg, { location: { lat: Math.round(depotPos.lat * 1e6) / 1e6, lon: Math.round(depotPos.lon * 1e6) / 1e6 }, tailscaleStorage: "/mnt/sda1" });
  const depot: PhoneModel = {
    id: ROUTER_DEPOT,
    name: "Depot router",
    siteId: SITE_RIVER,
    online: true,
    model: "GL.iNet GL-MT1300",
    android: "",
    root: false,
    appVersion: "0.9.4-1",
    platform: "openwrt",
    os: "OpenWrt 22.03.4 r20123 / GL 4.3.31",
    arch: "mipsel_24kc",
    enrolledAt: now - 9 * DAY,
    connectedAt: now - 2 * DAY - 3 * HOUR,
    lastSeenAt: now - 5000,
    engine: { state: "RUNNING", backend: "segapd", iface: "br-sg-g1", upstream: "wan" },
    battery: null,
    location: { ...(depotCfg["location"] as { lat: number; lon: number }), accM: 0, at: now - 60_000 },
    tailnetIp: "100.64.0.14",
    notes: "On the depot shelf; DEPOT is on its USB, the dock cameras on its Cameras network.",
    clients: [
      client("dock-laptop", "g1", "10.192.8.110", "dock-laptop", -50, now - 5 * HOUR, 144_400),
      client("cam-gate", "g2", "10.192.9.120", "cam-gate", -63, now - 2 * DAY, 39_000),
      client("cam-yard", "g2", "10.192.9.121", "cam-yard", -71, now - 2 * DAY, 26_000),
    ],
    config: depotCfg,
    history: [],
    usb: [{ linkId: "u1", serial: depotUsb.serial, name: depotUsb.name, nodeId: UNIT_DEPOT, phoneIp: "10.48.5.1", boardIp: "10.48.5.2" }],
    router: {
      bootAt: now - 3 * DAY - 2 * HOUR,
      memAvailMB: 138,
      flashFreeKB: 2944,
      storage: { path: "/mnt/sda1", freeMB: 28_904 },
      radios: [
        { name: "radio0", band: "2g", channel: 6, sharedWithUplink: false, up: true },
        { name: "radio1", band: "5g", channel: 36, sharedWithUplink: false, up: true },
      ],
    },
    uplinks: [
      { name: "wan", device: "eth0.2", up: true, gateway: "192.168.1.1", metric: 10, internet: true, ip: "192.168.1.23" },
      { name: "wwan", device: "apclix0", up: false, gateway: null, metric: 20, internet: null, ip: null },
      { name: "tethering", device: "usb1", up: false, gateway: null, metric: 30, internet: null, ip: null },
    ],
    ts: [{
      group: "g2", state: "Running", hostname: "segap-depot-router-0e5e-cameras", ip: "100.64.0.21", authUrl: null, exit: null,
      subnet: { cidr: "10.192.9.0/24", approved: true }, version: "1.106.6",
    }],
    tsAutoLogin: true,
    tsLoginPaused: [],
  };
  depot.history = [rev(w, depotCfg, now - 9 * DAY, "device", null, null, "first revision")];

  /* ------------------------------------------------ the Linux board */

  const piProfile = { ...profile("p1", "Default", "WORKSHOP-NET", 11, "AUTO"), bands: ["2g"], width5: 80, channel5: 36 };
  delete (piProfile as Record<string, unknown>)["engineMode"];
  const piCfg = phoneConfig({
    profiles: [piProfile],
    groups: [{ ...group({ id: "g1", name: "Workshop", password: "tools-demo-8642", net: "10.192.48" }), uplink: "auto" }],
    usbLinks: [],
  });
  const pi: PhoneModel = {
    id: BOARD_PI,
    name: "Workshop Pi",
    siteId: null,
    online: true,
    model: "Raspberry Pi 5 Model B",
    android: "",
    root: false,
    appVersion: "0.9.2-1",
    platform: "openwrt",
    os: "Debian GNU/Linux 13 (trixie)",
    arch: "arm64",
    enrolledAt: now - 5 * DAY,
    connectedAt: now - 3 * DAY - 2 * HOUR,
    lastSeenAt: now - 5000,
    engine: { state: "RUNNING", backend: "segapd", iface: "br-sg-g1", upstream: "eth0" },
    battery: null,
    location: null,
    tailnetIp: null,
    notes: "In the workshop; it also runs a small management server of its own.",
    clients: [client("cad-laptop", "g1", "10.192.48.110", "cad-laptop", -47, now - 4 * HOUR, 72_200)],
    config: piCfg,
    history: [],
    usb: [],
    router: { bootAt: now - 3 * DAY - 2 * HOUR, memAvailMB: 6_120, flashFreeKB: 21_400_000, storage: null,
      radios: [{ name: "wlan0", band: "2g", channel: 11, sharedWithUplink: false, up: true }] },
    uplinks: [{ name: "eth0", device: "eth0", up: true, gateway: "192.168.1.1", metric: 100, internet: true, ip: "192.168.1.40" }],
    ts: [],
    tsAutoLogin: true,
    tsLoginPaused: [],
  };
  pi.history = [rev(w, piCfg, now - 5 * DAY, "device", null, null, "first revision")];

  /* ------------------------------------------------ the ESP32 device */

  const p4 = p4Device(now, p4Config());
  {
    const v1 = clone(p4.config);
    (v1["esp32"] as Record<string, unknown>)["uplinks"] = ["usb:u1", "wifi"];
    p4.history = [rev(w, v1, now - 2 * DAY, "device", null, null, "first revision"), rev(w, p4.config, now - 8 * HOUR, "server", me, "Ethernet as second uplink", "esp32.uplinks")].reverse();
  }

  w.phones = [field, van, car, spare, depot, p4, pi];

  /* ------------------------------------------------ units */

  const basePos = PARK;
  const base2Pos = offset(PARK, 560, 70);
  const oldPos = offset(PARK, -520, -40);
  const gatePos = offset(RIVER, 8, 6);
  const meshAPos = offset(RIVER, -330, 95);
  const meshBPos = offset(RIVER, -660, 170);
  const pierPos = offset(RIVER, 290, -215);
  const patrolPos = patrolPosition(now);

  const halowBssid = macOf("halow:halow-base");

  const unitBase = (o: Pick<UnitModel, "id" | "name" | "hostname" | "fw" | "halowMode" | "siteId" | "phoneId" | "ip"> & Partial<UnitModel>): UnitModel => ({
    factoryMac: macOf(`factory:${o.hostname}`).replace(/^../, "24"),
    halowMac: macOf(`halow:${o.hostname}`),
    board: "rc32",
    backend: "heltec",
    online: true,
    lastSeenAt: now - 4000,
    serial: null,
    manageable: true,
    approved: true,
    parentId: null,
    link: null,
    linkBase: null,
    battery: null,
    temperatureC: 40,
    position: null,
    fixedPosition: null,
    ifs: [],
    gps: null,
    bootAt: now - DAY,
    detailsAt: now - 8000,
    devices: [],
    config: null,
    history: [],
    moving: false,
    halowSsid: "PARK-HALOW",
    halowChannel: 44,
    wifiSsid: null,
    ...o,
  });

  const link = (kind: string, up: number | null, ap: number | null, rtt: number | null, loss: number | null, at = now - 6000): Pick<UnitModel, "link" | "linkBase"> => ({
    link: { kind, upRssi: up, apRssi: ap, rttMs: rtt, loss, at },
    linkBase: { upRssi: up, apRssi: ap, rttMs: rtt, loss },
  });

  const units: UnitModel[] = [
    unitBase({
      id: UNIT_BASE,
      name: "BASE",
      hostname: "halow-base",
      fw: "1.8.1",
      halowMode: "ap",
      siteId: SITE_NORTH,
      phoneId: PHONE_FIELD,
      ip: "192.168.150.1",
      serial: fieldUsb.serial,
      battery: { pct: 100, voltage: 4.18 },
      temperatureC: 41.5,
      position: { ...basePos, source: "gps", at: now - 10_000 },
      ifs: [
        ["halow", "ap", true],
        ["wifi", "ap", true],
        ["eth", "lan", true],
        ["usb", "wan", true],
      ],
      gps: { state: "fix", sats: 9 },
      bootAt: now - 2 * DAY - 5 * HOUR,
      wifiSsid: "BASE-WIFI",
      devices: [
        dev("field-tablet", "wifi", "192.168.4.2", -48, 3),
        dev("halow-cam-1", "halow", "192.168.150.101", -63, 6),
        dev("spare-sensor", "wifi", "192.168.4.7", null, null, { active: false, lastSeenS: 5400 }),
      ],
    }),
    unitBase({
      id: UNIT_OLD,
      name: "Old relay",
      hostname: "halow-relay-w",
      fw: "1.7.2",
      board: null,
      backend: null,
      halowMode: "sta",
      siteId: SITE_NORTH,
      phoneId: PHONE_FIELD,
      ip: "192.168.150.20",
      manageable: false,
      parentId: UNIT_BASE,
      ...link("halow", -71, -69, 35, 2),
      temperatureC: null,
      position: { ...oldPos, source: "fixed", at: now - 9 * DAY },
      fixedPosition: oldPos,
      ifs: null,
      lastSeenAt: now - 9000,
      devices: [dev("kiosk", "wifi", "192.168.5.2", -80, null, { loss: 100, lastSeenS: 40 })],
    }),
    unitBase({
      id: UNIT_PATROL,
      name: "Patrol",
      hostname: "halow-patrol",
      fw: "1.9.0",
      mgmt: { paired: true, kid: "5e1f0c2ab7d94e31", pairedAt: now - 2 * DAY - 3 * HOUR, parentOpen: false, pending: null, restartPending: false },
      halowMode: "sta",
      siteId: SITE_NORTH,
      phoneId: PHONE_FIELD,
      ip: "192.168.150.21",
      parentId: UNIT_BASE,
      ...link("halow", -79, -77, 46, 0),
      battery: { pct: 8, voltage: 3.46 },
      temperatureC: 44.2,
      position: { ...patrolPos, source: "gps", at: now - 5000 },
      ifs: [
        ["halow", "sta", true],
        ["wifi", "ap", true],
      ],
      gps: { state: "fix", sats: 7 },
      bootAt: now - 6 * HOUR - 20 * MIN,
      moving: true,
      wifiSsid: "PATROL-WIFI",
      devices: [dev("bodycam", "wifi", "192.168.6.2", -55, 4)],
    }),
    unitBase({
      id: UNIT_BASE2,
      name: "BASE 2",
      hostname: "halow-base2",
      fw: "1.9.0",
      mgmt: { paired: false, kid: null, pairedAt: null, parentOpen: true, pending: null, restartPending: false },
      halowMode: "ap",
      siteId: SITE_NORTH,
      phoneId: PHONE_FIELD,
      ip: "192.168.150.2",
      parentId: UNIT_BASE,
      ...link("eth", null, null, 1, 0),
      temperatureC: 38.0,
      position: { ...base2Pos, source: "fixed", at: now - 12 * DAY },
      fixedPosition: base2Pos,
      ifs: [
        ["halow", "ap", true],
        ["eth", "wan", true],
      ],
      bootAt: now - 12 * DAY - 3 * HOUR,
      halowSsid: "PARK-HALOW",
      halowChannel: 40,
      devices: [dev("east-cam", "eth", "192.168.150.140", null, 1)],
    }),
    unitBase({
      id: UNIT_GATE,
      name: "GATE",
      hostname: "halow-gate",
      fw: "1.8.1",
      halowMode: "mesh_gw",
      siteId: SITE_RIVER,
      phoneId: PHONE_VAN,
      ip: "192.168.160.1",
      serial: vanUsb.serial,
      battery: { pct: 100, voltage: 4.2 },
      temperatureC: 36.8,
      position: { ...gatePos, source: "phone", at: now - 30_000 },
      ifs: [
        ["halow", "gate", true],
        ["wifi", "ap", true],
        ["usb", "wan", true],
      ],
      gps: { state: "no fix", sats: null },
      bootAt: now - 3 * HOUR - 5 * MIN,
      halowSsid: "RIVER-MESH",
      halowChannel: 36,
      wifiSsid: "GATE-WIFI",
      devices: [dev("van-laptop", "wifi", "192.168.4.2", -42, 2)],
    }),
    unitBase({
      id: UNIT_MESH_A,
      name: "Mesh A",
      hostname: "halow-mesh-a",
      fw: "1.8.1",
      halowMode: "mesh_point",
      siteId: SITE_RIVER,
      phoneId: PHONE_VAN,
      ip: "192.168.160.10",
      parentId: UNIT_GATE,
      ...link("halow", -61, -63, 9, 0),
      battery: { pct: 64, voltage: 3.86 },
      temperatureC: 39.9,
      position: { ...meshAPos, source: "gps", at: now - 12_000 },
      ifs: [
        ["halow", "mesh", true],
        ["wifi", "ap", true],
        ["eth", "lan", true],
      ],
      gps: { state: "fix", sats: 8 },
      bootAt: now - 5 * DAY - 2 * HOUR,
      halowSsid: "RIVER-MESH",
      halowChannel: 36,
      wifiSsid: "MESH-A",
      devices: [dev("gate-cam", "eth", "192.168.160.120", null, 1), dev("sensor-hub", "wifi", "192.168.7.2", -66, 5)],
    }),
    unitBase({
      id: UNIT_MESH_B,
      name: "Mesh B",
      hostname: "halow-mesh-b",
      fw: "1.8.1",
      halowMode: "mesh_point",
      siteId: SITE_RIVER,
      phoneId: PHONE_VAN,
      ip: "192.168.160.11",
      parentId: UNIT_MESH_A,
      ...link("halow", -74, -72, 28, 0.5),
      battery: { pct: 31, voltage: 3.62 },
      temperatureC: 40.3,
      position: { ...meshBPos, source: "gps", at: now - 2 * HOUR },
      ifs: [
        ["halow", "mesh", true],
        ["wifi", "ap", true],
        ["eth", "lan", false],
      ],
      gps: { state: "no fix", sats: 3 },
      bootAt: now - 18 * HOUR,
      halowSsid: "RIVER-MESH",
      halowChannel: 36,
      wifiSsid: "MESH-B",
      devices: [dev("weather-01", "wifi", "192.168.8.2", -71, 9)],
    }),
    unitBase({
      id: UNIT_PIER,
      name: "Pier",
      hostname: "halow-pier",
      fw: "1.9.0",
      mgmt: { paired: true, kid: "c03a9be1d2f46a07", pairedAt: now - 6 * DAY, parentOpen: false, pending: null, restartPending: false },
      halowMode: "mesh_point",
      siteId: SITE_RIVER,
      phoneId: PHONE_VAN,
      ip: "192.168.160.12",
      parentId: UNIT_GATE,
      online: false,
      lastSeenAt: now - 3 * HOUR - 4 * MIN,
      ...link("halow", -78, -77, 41, 5, now - 3 * HOUR - 4 * MIN),
      battery: { pct: 12, voltage: 3.5 },
      temperatureC: 35.2,
      position: { ...pierPos, source: "fixed", at: now - 20 * DAY },
      fixedPosition: pierPos,
      ifs: [
        ["halow", "mesh", true],
        ["eth", "lan", true],
      ],
      gps: { state: "no receiver", sats: null },
      bootAt: now - 4 * DAY - 3 * HOUR,
      detailsAt: now - 3 * HOUR - 4 * MIN,
      halowSsid: "RIVER-MESH",
      halowChannel: 36,
      devices: [],
    }),
    unitBase({
      id: UNIT_DEPOT,
      name: "DEPOT",
      hostname: "halow-depot",
      fw: "1.8.1",
      halowMode: "ap",
      siteId: SITE_RIVER,
      phoneId: ROUTER_DEPOT,
      ip: "192.168.165.1",
      serial: depotUsb.serial,
      temperatureC: 37.4,
      position: { ...depotPos, source: "phone", at: now - 60_000 },
      ifs: [
        ["halow", "ap", true],
        ["wifi", "ap", true],
        ["usb", "wan", true],
      ],
      bootAt: now - 3 * DAY - HOUR,
      halowSsid: "DEPOT-HALOW",
      halowChannel: 40,
      wifiSsid: "DEPOT-WIFI",
      devices: [dev("dock-cam", "wifi", "192.168.4.3", -57, 3)],
    }),
    ...p4Units(now, unitBase, link),
  ];

  /* ------------------------------------------------ unit configurations */

  const lan = (iface: string, ip: string, dhcp = true, nat = true) => ({ iface, ip, dhcp, nat });
  const cfgs: Record<string, Record<string, unknown>> = {
    [UNIT_BASE]: unitConfig({ hostname: "halow-base", mode: "ap", ssid: "PARK-HALOW", channel: 44, wifi: { mode: "ap", ssid: "BASE-WIFI", channel: 6 }, eth: "lan", wan: ["usb", "eth"], lans: [lan("halow", "192.168.150.1"), lan("wifi", "192.168.4.1"), lan("eth", "192.168.151.1")], battery: true, gps: true }),
    [UNIT_PATROL]: unitConfig({ hostname: "halow-patrol", mode: "sta", ssid: "PARK-HALOW", channel: 44, bases: [halowBssid], wifi: { mode: "ap", ssid: "PATROL-WIFI", channel: 1 }, eth: "off", wan: ["halow"], lans: [lan("wifi", "192.168.6.1")], battery: true, gps: true }),
    [UNIT_BASE2]: unitConfig({ hostname: "halow-base2", mode: "ap", ssid: "PARK-HALOW", channel: 40, wifi: null, eth: "wan", wan: ["eth"], lans: [lan("halow", "192.168.150.2", false, false)], battery: false, gps: false }),
    [UNIT_GATE]: unitConfig({ hostname: "halow-gate", mode: "mesh_gw", ssid: "RIVER-MESH", channel: 36, wifi: { mode: "ap", ssid: "GATE-WIFI", channel: 11 }, eth: "off", wan: ["usb"], lans: [lan("halow", "192.168.160.1"), lan("wifi", "192.168.4.1")], battery: true, gps: true }),
    [UNIT_MESH_A]: unitConfig({ hostname: "halow-mesh-a", mode: "mesh_point", ssid: "RIVER-MESH", channel: 36, wifi: { mode: "ap", ssid: "MESH-A", channel: 6 }, eth: "lan", wan: ["halow"], lans: [lan("wifi", "192.168.7.1"), lan("eth", "192.168.160.1", false, false)], battery: true, gps: true }),
    [UNIT_MESH_B]: unitConfig({ hostname: "halow-mesh-b", mode: "mesh_point", ssid: "RIVER-MESH", channel: 36, wifi: { mode: "ap", ssid: "MESH-B", channel: 1 }, eth: "lan", wan: ["halow"], lans: [lan("wifi", "192.168.8.1")], battery: true, gps: true }),
    [UNIT_DEPOT]: unitConfig({ hostname: "halow-depot", mode: "ap", ssid: "DEPOT-HALOW", channel: 40, wifi: { mode: "ap", ssid: "DEPOT-WIFI", channel: 1 }, eth: "off", wan: ["usb"], lans: [lan("halow", "192.168.165.1"), lan("wifi", "192.168.4.1")], battery: false, gps: false }),
    [UNIT_PIER]: unitConfig({ hostname: "halow-pier", mode: "mesh_point", ssid: "RIVER-MESH", channel: 36, wifi: null, eth: "lan", wan: ["halow"], lans: [lan("eth", "192.168.9.1")], battery: true, gps: false }),
    ...p4UnitConfigs(),
  };
  for (const u of units) {
    const c = cfgs[u.id];
    if (!c) continue;
    if (u.mgmt) {
      // HaLowRouter 1.9: open networks are explicit
      (c["halow"] as Record<string, unknown>)["open"] = false;
      if (isObjRec(c["wifi"])) (c["wifi"] as Record<string, unknown>)["ap_open"] = false;
    }
    u.config = c;
    if (u.id === UNIT_BASE) {
      // two older revisions: the Wi-Fi channel was 11, and before that the HaLow channel 40
      const v1 = clone(c);
      (v1["halow"] as Record<string, unknown>)["channel"] = 40;
      (v1["wifi"] as Record<string, unknown>)["ap_channel"] = 11;
      const v2 = clone(c);
      (v2["wifi"] as Record<string, unknown>)["ap_channel"] = 11;
      u.history = [
        rev(w, v1, now - 9 * DAY, "device", null, null, "first revision"),
        rev(w, v2, now - 5 * DAY, "server", olga, "HaLow channel 44: less noise", "halow"),
        rev(w, c, now - 2 * DAY, "server", me, "Wi-Fi channel 6", "wifi"),
      ].reverse();
    } else if (u.id === UNIT_PATROL) {
      const v1 = clone(c);
      (v1["wifi"] as Record<string, unknown>)["ap_ssid"] = "PATROL";
      u.history = [rev(w, v1, now - 8 * DAY, "device", null, null, "first revision"), rev(w, c, now - 3 * DAY, "server", olga, "Clearer Wi-Fi name", "wifi")].reverse();
    } else {
      u.history = [rev(w, c, u.bootAt - HOUR, "device", null, null, "first revision")];
    }
  }
  w.units = units;

  /* ------------------------------------------------ enrollment codes */

  w.enrollments = [
    { id: "e0000000-0000-4000-8000-000000000001", kind: "device", name: "Second van tablet", siteId: SITE_RIVER, createdAt: new Date(now - 3 * HOUR).toISOString(), expiresAt: new Date(now + 21 * HOUR).toISOString(), usedAt: null, deviceId: null, createdBy: "demo" },
    { id: "e0000000-0000-4000-8000-000000000002", kind: "device", name: "Car head unit", siteId: null, createdAt: new Date(now - 12 * DAY - HOUR).toISOString(), expiresAt: new Date(now - 11 * DAY).toISOString(), usedAt: new Date(now - 12 * DAY).toISOString(), deviceId: PHONE_CAR, createdBy: "olga" },
    { id: "e0000000-0000-4000-8000-000000000003", kind: "device", name: null, siteId: SITE_NORTH, createdAt: new Date(now - 9 * DAY).toISOString(), expiresAt: new Date(now - 8 * DAY).toISOString(), usedAt: null, deviceId: null, createdBy: "demo" },
  ];

  /* ------------------------------------------------ the audit log, newest first */

  const ev = (ago: number, by: User | null, action: string, targetType: string | null, targetId: string | null, summary: string, details: unknown = null) => {
    w.audit.push({ id: String(w.nextAudit++), at: new Date(now - ago).toISOString(), user: by ? { id: by.id, username: by.username } : null, action, targetType, targetId, summary, details });
  };
  ev(40 * DAY, me, "setup", "user", me.id, "created the first admin, demo");
  ev(38 * DAY, null, "device.enroll", "device", PHONE_FIELD, "Field S10 enrolled");
  ev(32 * DAY, me, "user.create", "user", USER_OLGA, "created olga (operator)");
  ev(30 * DAY, null, "device.enroll", "device", PHONE_SPARE, "Spare A52 enrolled");
  ev(21 * DAY, null, "device.enroll", "device", PHONE_VAN, "Van Tab S8 enrolled");
  ev(20 * DAY, me, "user.create", "user", USER_VICTOR, "created victor (viewer)");
  ev(12 * DAY - HOUR, olga, "enrollment.create", "enrollment", "e0000000-0000-4000-8000-000000000002", "created an enrollment code for Car head unit");
  ev(12 * DAY, null, "device.enroll", "device", PHONE_CAR, "Car head unit enrolled");
  ev(9 * DAY + HOUR, null, "device.enroll", "device", ROUTER_DEPOT, "Depot router enrolled");
  ev(9 * DAY, me, "enrollment.create", "enrollment", "e0000000-0000-4000-8000-000000000003", "created an enrollment code");
  ev(6 * DAY, olga, "device.config.put", "device", PHONE_FIELD, "changed the configuration of Field S10: Static lease for the printer", { comment: "Static lease for the printer" });
  ev(5 * DAY + 2 * MIN, null, "device.enroll", "device", BOARD_PI, "Workshop Pi enrolled");
  ev(5 * DAY + MIN, me, "device.linux.password.set", "device", BOARD_PI, "Workshop Pi: the board has the new password of segapduser", { user: "segapduser", kind: "generated", ok: true });
  ev(5 * DAY, olga, "node.config.put", "node", UNIT_BASE, "changed the configuration of BASE: HaLow channel 44: less noise");
  ev(4 * DAY, olga, "device.config.put", "device", PHONE_VAN, "changed the configuration of Van Tab S8: Second DNS server");
  ev(3 * DAY + MIN, null, "device.linux.password.local", "device", BOARD_PI, "Workshop Pi: the password of segapmanaguser was changed on the board", { user: "segapmanaguser", by: "board", state: "set" });
  ev(3 * DAY, olga, "node.config.put", "node", UNIT_PATROL, "changed the configuration of Patrol: Clearer Wi-Fi name");
  ev(2 * DAY, me, "node.config.put", "node", UNIT_BASE, "changed the configuration of BASE: Wi-Fi channel 6");
  ev(2 * DAY, null, "device.enroll", "device", DEVICE_P4, "Workshop P4 enrolled");
  ev(2 * DAY - HOUR, me, "node.patch", "node", UNIT_BASE2, "set the fixed position of BASE 2");
  ev(30 * HOUR, me, "settings.put", null, null, "changed the settings (retention, telemetry)");
  ev(26 * HOUR, olga, "node.scan", "node", UNIT_PATROL, "scan on Patrol");
  ev(20 * HOUR, me, "tailscale.device.approve", "tailscale", "nLaptop7CNTRL", "approved ops-laptop-new on the tailnet");
  ev(5 * HOUR, olga, "auth.login", "user", USER_OLGA, "olga signed in");
  ev(3 * HOUR, me, "enrollment.create", "enrollment", "e0000000-0000-4000-8000-000000000001", "created an enrollment code for Second van tablet");
  ev(2 * HOUR, me, "device.config.put", "device", PHONE_FIELD, "changed the configuration of Field S10: Guests: shorter leases", { comment: "Guests: shorter leases" });
  ev(70 * MIN, olga, "node.ping", "node", UNIT_MESH_B, "ping on Mesh B", { host: "192.168.160.1" });
  ev(25 * MIN, olga, "device.hotspot", "device", PHONE_CAR, "started the hotspot of Car head unit");
  ev(2 * MIN, me, "auth.login", "user", me.id, "demo signed in");
  w.audit.reverse();

  countSites(w);
  return w;
}

/** Each site's phone and unit counts. */
export function countSites(w: World): void {
  for (const s of w.sites) {
    s.deviceCount = w.phones.filter((p) => p.siteId === s.id).length;
    s.nodeCount = w.units.filter((u) => u.siteId === s.id).length;
  }
}

/** Adds an audit entry (newest first) and returns it. */
export function addAudit(w: World, action: string, targetType: string | null, targetId: string | null, summary: string, details: unknown = null, by: User | null = w.me): AuditEntry {
  const e: AuditEntry = {
    id: String(w.nextAudit++),
    at: new Date().toISOString(),
    user: by ? { id: by.id, username: by.username } : null,
    action,
    targetType,
    targetId,
    summary,
    details,
  };
  w.audit.unshift(e);
  if (w.audit.length > 400) w.audit.length = 400;
  return e;
}

/** Stores [config] as the newest revision of a phone or unit. */
export function storeRevision(
  w: World,
  owner: { config: Record<string, unknown> | null; history: Revision[] },
  config: Record<string, unknown>,
  source: "device" | "server",
  comment: string | null,
  summary: string,
): Revision {
  owner.config = clone(config);
  const r = rev(w, config, Date.now(), source, source === "server" ? w.me : null, comment, summary);
  owner.history.unshift(r);
  return r;
}

export { clone };
