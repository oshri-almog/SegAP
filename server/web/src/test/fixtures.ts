/* API answers for the render smoke tests (shapes from API.md and @segap/shared). */
import type { ApRecommendation, BestApCell, CoverageCell, DeviceSummary, GeoMap, NodeMgmt, NodeSummary, Overview, Site, Topology, TopologyNode, TrackPoint, UnitDetails, User } from "@segap/shared";
import { SECRET_MASK, type MachinesView, type TsCredentials, type TsDevice, type TsDevicesResponse, type TsFunnelStatus, type TsStatus } from "@segap/shared";
import type { AclShare, AddressPlanView, Policy, PolicyCheckResult, PolicyRevisionSummary, PolicyTargetOption, PolicyView } from "@segap/shared";

const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();

export const admin: User = {
  id: "u-admin",
  username: "admin",
  displayName: "Ada Admin",
  role: "admin",
  disabled: false,
  createdAt: iso(86_400_000 * 30),
  lastLoginAt: iso(60_000),
};

export const sites: Site[] = [{ id: "s1", name: "North field", notes: "Masts A-C", deviceCount: 1, nodeCount: 2 }];

export const device: DeviceSummary = {
  pageUrl: null,
  id: "d1",
  name: "Field S10",
  siteId: "s1",
  online: true,
  connectedAt: iso(3_600_000),
  lastSeenAt: iso(5_000),
  appVersion: "1.5",
  model: "SM-G973F",
  android: "12",
  root: true,
  engine: { state: "RUNNING", backend: "ROOT", profileId: "p1", profileName: "Default", ssid: "WH", channel: 6 },
  clientCount: 2,
  rc32Count: 1,
  battery: { pct: 87, charging: true, tempC: 31.2 },
  location: { lat: 32.1, lon: 34.8, accM: 12, at: iso(60_000) },
  configRev: "9f2c00112233445566778899",
  enrolledAt: iso(86_400_000 * 10),
  notes: "",
  platform: "android",
  os: null,
  arch: null,
  tsAutoLogin: true,
  tsLoginPaused: [],
  profiles: [{ id: "p1", name: "Default", fromSet: false }, { id: "p2", name: "Field", fromSet: false }],
  activeProfileId: "p1",
  configSet: null,
  auto24: true,
  board: null,
  remote: [],
  boardLogins: false,
  loginRequests: [],
};

export const offlineDevice: DeviceSummary = { ...device, id: "d2", name: "Spare A52", online: false, engine: null, clientCount: 0, rc32Count: 0, battery: null, location: null, lastSeenAt: iso(7_200_000) };

/** A SegAP router (P5): segapd on a GL-MT1300, no battery, a fixed position. */
export const routerDevice: DeviceSummary = {
  ...device,
  id: "r1",
  name: "Depot router",
  model: "GL.iNet GL-MT1300",
  android: null,
  root: null,
  appVersion: "0.5.0",
  platform: "openwrt",
  os: "OpenWrt 22.03.4 r20123 / GL 4.3.31",
  arch: "mipsel_24kc",
  engine: { state: "RUNNING", backend: "segapd", profileId: "p1", profileName: "Default", ssid: "DEPOT", channel: 6 },
  battery: null,
  location: { lat: 32.0861, lon: 34.7795, accM: null, at: iso(60_000) },
  rc32Count: 0,
  clientCount: 1,
};

export const rawStatus = {
  sys: { hostname: "rc32-dd60", fw: "1.8.1", board: "rc32", halow_backend: "heltec", uptime: 93_784, heap_free: 81_234, heap_min: 40_000, temp_c: 41.5, reset_reason: "poweron" },
  wan: { iface: "usb", up: true, ip: "10.48.2.2", mask: "255.255.255.0", gw: "10.48.2.1", dns1: "1.1.1.1", dns2: "8.8.8.8", proto: "static" },
  halow: { mode: "ap", started: true, connected: true, ssid: "WH-HaLow", channel: 44, bw: 2, rssi: null, clients: [{ mac: "x" }] },
  wifi: { mode: "ap", ap_ssid: "RC32", ap_ip: "192.168.4.1", ap_channel: 6, clients: [] },
  battery: { enabled: true, state: "ok", percent: 76, voltage: 3.95 },
  gps: { enabled: true, state: "running", fix: true, fix_type: "3d", lat: 32.1, lon: 34.8, sats_used: 7, sats_view: 11 },
  lans: [{ iface: "halow", ip: "192.168.150.1", mask: "255.255.255.0", up: true, dhcp: true, nat: true }],
};

export const phoneConfig = {
  ssid: "WH",
  channel: 6,
  hidden: false,
  maxClients: 10,
  bssid: "02:11:22:33:44:55",
  iface: "swlan0",
  wifiMode: "KEEP",
  strictIsolation: true,
  groups: [
    { id: "g1", name: "Home", password: "••••••", gateway: "192.168.10.1", prefix: 24, dhcpStart: "192.168.10.100", dhcpEnd: "192.168.10.200", leaseHours: 12, internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "8.8.8.8", tailscale: false, canReach: ["g2"], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true },
    { id: "g2", name: "Guest", password: "••••••", gateway: "192.168.20.1", prefix: 24, dhcpStart: "192.168.20.100", dhcpEnd: "192.168.20.200", leaseHours: 2, internet: true, devicesSeeEachOther: false, dns1: "1.1.1.1", dns2: "", tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true },
  ],
  staticLeases: [{ mac: "aa:bb:cc:dd:ee:01", groupId: "g1", ip: "192.168.10.50", label: "printer" }],
  blockedMacs: ["aa:bb:cc:dd:ee:99"],
  band5: false,
  channel5: 0,
  txPower: 0,
  bandwidth40: false,
  macMode: "RANDOM",
  engineMode: "AUTO",
  profiles: [
    { id: "p1", name: "Default", ssid: "WH", channel: 6, hidden: false, maxClients: 10, bssid: "02:11:22:33:44:55", iface: "swlan0", wifiMode: "KEEP", strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false, macMode: "RANDOM", engineMode: "AUTO" },
    { id: "p2", name: "Field", ssid: "FIELD", channel: 11, hidden: false, maxClients: 8, bssid: "02:11:22:33:44:66", iface: "swlan0", wifiMode: "OFF", strictIsolation: true, band5: false, channel5: 0, txPower: 14, bandwidth40: false, macMode: "RANDOM", engineMode: "ROOT" },
  ],
  activeProfile: "p1",
  usbLinks: [
    { id: "u1", name: "RC32 DD60", serial: "0E5EA100DD60", mode: "PHONE_ROUTER", enabled: true, gateway: "10.48.2.1", prefix: 24, peerIp: "10.48.2.2", dns1: "1.1.1.1", dns2: "8.8.8.8", internet: true, tailscale: false, canReach: [], remoteSubnets: ["192.168.150.0/24"], internetSource: false, otherAppsMayReach: false },
  ],
};

/** A router's config: the phone's plus the router fields. */
export const routerConfig = {
  ...phoneConfig,
  ssid: "DEPOT",
  bands: ["2g", "5g"],
  width5: 80,
  channel5: 36,
  location: { lat: 32.0861, lon: 34.7795 },
  tailscaleStorage: "/mnt/sda1",
  groups: [
    { ...phoneConfig.groups[0]!, uplink: "auto" },
    { ...phoneConfig.groups[1]!, uplink: "wwan", uplinkStrict: true, shareSubnet: true },
  ],
  profiles: phoneConfig.profiles.map((p) => ({ ...p, ssid: p.id === "p1" ? "DEPOT" : p.ssid, bands: ["2g", "5g"], width5: 80, channel5: 36 })),
  usbLinks: [],
};

export const routerTelemetry = {
  phone: {
    profileName: "Default",
    groupNames: { g1: "Home", g2: "Guest" },
    engine: { state: "RUNNING", backend: "segapd", profileId: "p1", ssid: "DEPOT", channel: 6, iface: "br-sg-g1", upstream: "wan" },
    clients: [{ mac: "AA:BB:CC:DD:EE:31", groupId: "g1", ip: "192.168.10.120", hostname: "depot-laptop", rssi: -48, connectedSince: now - 900_000 }],
    battery: null,
    location: { lat: 32.0861, lon: 34.7795, source: "fixed" },
  },
  rc32: [],
  router: {
    uptimeS: 302_400, memAvailMB: 142, flashFreeKB: 3112, storage: { path: "/mnt/sda1", freeMB: 28_904 },
    radios: [{ name: "radio0", band: "2g", channel: 6, sharedWithUplink: false, up: true }, { name: "radio1", band: "5g", channel: 36, sharedWithUplink: true, up: true }],
    warnings: ["Guest: its devices are not kept apart: install the package kmod-sched-core"],
  },
  uplinks: [
    { name: "wan", device: "eth0.2", up: true, gateway: "192.168.1.1", metric: 10, internet: true, ip: "192.168.1.23" },
    { name: "wwan", device: "apcli0", up: true, gateway: "192.168.8.1", metric: 20, internet: true, ip: "192.168.8.140" },
  ],
  ts: [{ group: "g2", state: "NeedsLogin", hostname: "segap-guest", ip: null, authUrl: null, exit: null,
    subnet: { cidr: "192.168.20.0/24", approved: false }, version: "1.106.6" }],
};

export const telemetry = {
  phone: {
    profileName: "Default",
    groupNames: { g1: "Home", g2: "Guest" },
    engine: { state: "RUNNING", backend: "ROOT", profileId: "p1", ssid: "WH", channel: 6, iface: "wlan1", upstream: "wlan0" },
    clients: [
      { mac: "AA:BB:CC:DD:EE:01", groupId: "g1", ip: "192.168.10.50", hostname: "printer", rssi: -52, linkDownKbps: 72_200, linkUpKbps: 65_000, uploadBytes: 1200, downloadBytes: 54_000, uploadRate: 10, downloadRate: 2000, connectedSince: now - 600_000 },
      { mac: "AA:BB:CC:DD:EE:02", groupId: "g2", ip: "192.168.20.101", hostname: null, rssi: -78, linkDownKbps: null, linkUpKbps: null, uploadBytes: 0, downloadBytes: null, uploadRate: 0, downloadRate: 0, connectedSince: now - 60_000 },
    ],
    battery: { pct: 87, charging: true, tempC: 31.2 },
    location: { lat: 32.1, lon: 34.8, accM: 12, time: now - 30_000 },
  },
  rc32: [{ linkId: "u1", serial: "0E5EA100DD60", name: "RC32 DD60", mode: "PHONE_ROUTER", iface: "usb0", ip: "10.48.2.2", phoneIp: "10.48.2.1", up: true, error: null, nodeId: "n1", statusAt: iso(4000), status: rawStatus, clientsAt: iso(4000), clients: null }],
};

const link = (up: number | null, ap: number | null, rtt: number | null, loss: number | null) => ({ kind: "halow", upRssi: up, apRssi: ap, rttMs: rtt, loss, at: iso(10_000) });

/** What a HaLowRouter 1.8.1 unit reports about itself in its clients list (`ifs` as [iface, role, up]). */
const details = (ifs: [string, string, boolean][], over: Partial<UnitDetails> = {}): UnitDetails => ({
  ifs: ifs.map(([iface, role, up]) => ({ iface, role, up })),
  batteryPct: null,
  gps: null,
  uptimeS: null,
  at: iso(10_000),
  ...over,
});

/** The USB unit: HaLow and Wi-Fi APs, an Ethernet LAN without a cable (down), its uplink over USB; 48 minutes up. */
export const baseDetails = details(
  [
    ["halow", "ap", true],
    ["wifi", "ap", true],
    ["eth", "lan", false],
    ["usb", "wan", true],
  ],
  { batteryPct: 100, gps: { state: "no fix", sats: null }, uptimeS: 2880 },
);
/** A station on a low battery with a GPS fix, up 22 h 2 min. */
export const remote2Details = details(
  [
    ["halow", "sta", true],
    ["wifi", "ap", true],
  ],
  { batteryPct: 8, gps: { state: "fix", sats: 9 }, uptimeS: 79_320, at: iso(20_000) },
);

/** A unit without signed management (firmware before 1.9), as NodeSummary.mgmt shows it. */
export const mgmtNone: NodeMgmt = {
  capable: false, caps: null, paired: false, kid: null, pairedAt: null, unit: null, parentPair: null, authFail: null, defaultPass: null,
  restartPending: false, pending: null, fwup: null,
};

export const nodes: NodeSummary[] = [
  {
    id: "n1",
    name: "BASE",
    factoryMac: "0E:5E:A1:00:DD:60",
    halowMac: "aa:bb:cc:00:11:22",
    board: "rc32",
    backend: "heltec",
    fw: "1.8.1",
    halowMode: "ap",
    siteId: "s1",
    online: true,
    lastSeenAt: iso(4000),
    via: { deviceId: "d1", deviceName: "Field S10", serial: "0E5EA100DD60", approved: true },
    usbAttached: true,
    manageable: true,
    parentId: null,
    ip: "192.168.150.1",
    link: null,
    battery: { pct: 76, voltage: 3.95 },
    temperatureC: 41.5,
    position: { lat: 32.1, lon: 34.8, source: "gps", at: iso(10_000) },
    fixedPosition: null,
    details: baseDetails,
    manage: { path: "basic", reason: null, message: null },
    mgmt: mgmtNone,
  },
  {
    id: "n2",
    name: "remote-1",
    factoryMac: null,
    halowMac: "aa:bb:cc:00:11:33",
    board: null,
    backend: null,
    fw: "1.7.2",
    halowMode: "sta",
    siteId: null,
    online: true,
    lastSeenAt: iso(8000),
    via: { deviceId: "d1", deviceName: "Field S10", serial: null, approved: true },
    usbAttached: false,
    manageable: false,
    parentId: "n1",
    ip: "192.168.150.20",
    link: link(-71, -69, 35, 12.5),
    battery: null,
    temperatureC: null,
    position: { lat: 32.11, lon: 34.81, source: "fixed", at: iso(10_000) },
    fixedPosition: { lat: 32.11, lon: 34.81 },
    // HaLowRouter before 1.8.1: no details
    details: null,
    manage: { path: null, reason: "fw_unsupported", message: "This unit runs firmware before HaLowRouter 1.9, which accepts admin calls from its uplink side only with remote admin on (meant for bench units). Update it to 1.9 (signed management) to manage it from here." },
    mgmt: mgmtNone,
  },
];

nodes.push({
  ...nodes[1]!,
  id: "n4",
  name: "remote-2",
  halowMac: "aa:bb:cc:00:11:44",
  manageable: true,
  manage: { path: "basic", reason: null, message: null },
  ip: "192.168.150.21",
  link: link(-75, -74, 20, 0),
  position: null,
  fixedPosition: null,
  fw: "1.8.1",
  details: remote2Details,
});

export const overview: Overview = {
  devices: { total: 2, online: 1 },
  nodes: { total: 2, online: 2 },
  clients: 2,
  weakLinks: [{ nodeId: "n2", name: "remote-1", upRssi: -71, apRssi: -69, rttMs: 35, loss: 12.5 }],
  recentEvents: [{ id: "a1", at: iso(120_000), user: { id: "u-admin", username: "admin" }, action: "device.config.put", targetType: "device", targetId: "d1", summary: "Changed groups[g2].password", details: { rev: "r2" } }],
};

/** A topology node with nothing known (the fields each kind fills are given). */
const topoNode = (over: Partial<TopologyNode> & Pick<TopologyNode, "id" | "kind" | "label">): TopologyNode => ({
  sub: null,
  refId: null,
  online: null,
  ip: null,
  mac: null,
  siteId: null,
  lastSeenAt: null,
  viaPhone: null,
  unit: null,
  phone: null,
  device: null,
  ...over,
});

/**
 * The phone, its USB unit BASE (1.8.1 details), two stations behind it (remote-1 on old firmware, remote-2 weak
 * and slow with 20 % loss), a laptop on BASE's HaLow, the printer on the phone's hotspot, a camera on remote-2's
 * Ethernet (inactive), and a device on remote-1 that does not reply.
 */
export const topology: Topology = {
  nodes: [
    topoNode({ id: "internet", kind: "internet", label: "Internet" }),
    topoNode({
      id: "phone:d1",
      kind: "phone",
      label: "Field S10",
      sub: "online",
      refId: "d1",
      online: true,
      ip: "100.64.0.10",
      siteId: "s1",
      lastSeenAt: iso(5000),
      phone: { batteryPct: 87, charging: true, appVersion: "1.5", model: "SM-G973F", platform: "android" },
    }),
    topoNode({
      id: "node:n1",
      kind: "unit",
      label: "BASE",
      sub: "192.168.150.1",
      refId: "n1",
      online: true,
      ip: "192.168.150.1",
      mac: "aa:bb:cc:00:11:22",
      siteId: "s1",
      lastSeenAt: iso(4000),
      viaPhone: "Field S10",
      unit: { halowMode: "ap", fw: "1.8.1", board: "rc32", usbAttached: true, details: baseDetails, batteryPct: 100, hasPosition: true },
    }),
    topoNode({
      id: "node:n2",
      kind: "unit",
      label: "remote-1",
      sub: "192.168.150.20",
      refId: "n2",
      online: true,
      ip: "192.168.150.20",
      mac: "aa:bb:cc:00:11:33",
      lastSeenAt: iso(8000),
      viaPhone: "Field S10",
      unit: { halowMode: "sta", fw: "1.7.2", board: null, usbAttached: false, details: null, batteryPct: null, hasPosition: true },
    }),
    topoNode({
      id: "node:n4",
      kind: "unit",
      label: "remote-2",
      sub: "192.168.150.21",
      refId: "n4",
      online: true,
      ip: "192.168.150.21",
      mac: "aa:bb:cc:00:11:44",
      lastSeenAt: iso(8000),
      viaPhone: "Field S10",
      unit: { halowMode: "sta", fw: "1.8.1", board: "rc32", usbAttached: false, details: remote2Details, batteryPct: 8, hasPosition: false },
    }),
    topoNode({
      id: "client:d1:AA:BB:CC:DD:EE:01",
      kind: "device",
      label: "printer",
      sub: "192.168.10.50",
      online: true,
      ip: "192.168.10.50",
      mac: "AA:BB:CC:DD:EE:01",
      siteId: "s1",
      viaPhone: "Field S10",
      device: { iface: "wifi", on: "Field S10", lastSeenS: null },
    }),
    topoNode({
      id: "dev:cc:cc:cc:cc:cc:01",
      kind: "device",
      label: "laptop",
      sub: "192.168.150.101",
      online: true,
      ip: "192.168.150.101",
      mac: "cc:cc:cc:cc:cc:01",
      viaPhone: "Field S10",
      lastSeenAt: iso(2000),
      device: { iface: "halow", on: "BASE", lastSeenS: 2 },
    }),
    topoNode({
      id: "dev:cc:cc:cc:cc:cc:02",
      kind: "device",
      label: "tablet",
      sub: "192.168.4.2",
      online: true,
      ip: "192.168.4.2",
      mac: "cc:cc:cc:cc:cc:02",
      viaPhone: "Field S10",
      device: { iface: "wifi", on: "remote-1", lastSeenS: null },
    }),
    topoNode({
      id: "dev:cc:cc:cc:cc:cc:03",
      kind: "device",
      label: "camera",
      sub: "192.168.150.140",
      online: false,
      ip: "192.168.150.140",
      mac: "cc:cc:cc:cc:cc:03",
      viaPhone: "Field S10",
      lastSeenAt: iso(3 * 3_600_000),
      device: { iface: "eth", on: "remote-2", lastSeenS: 10_800 },
    }),
  ],
  edges: [
    { from: "internet", to: "phone:d1", kind: "uplink", upRssi: null, apRssi: null, rttMs: null, loss: null, at: null },
    { from: "phone:d1", to: "client:d1:AA:BB:CC:DD:EE:01", kind: "wifi", upRssi: null, apRssi: -52, rttMs: null, loss: null, at: iso(5000) },
    { from: "phone:d1", to: "node:n1", kind: "usb", upRssi: null, apRssi: null, rttMs: 1, loss: 0, at: iso(4000) },
    { from: "node:n1", to: "node:n2", kind: "halow", upRssi: -61, apRssi: -58, rttMs: 12, loss: 0, at: iso(10_000) },
    { from: "node:n1", to: "node:n4", kind: "halow", upRssi: -82, apRssi: -79, rttMs: 240, loss: 20, at: iso(10_000) },
    { from: "node:n1", to: "dev:cc:cc:cc:cc:cc:01", kind: "halow", upRssi: null, apRssi: -58, rttMs: 4, loss: 0, at: iso(4000) },
    { from: "node:n2", to: "dev:cc:cc:cc:cc:cc:02", kind: "wifi", upRssi: null, apRssi: -80, rttMs: null, loss: 100, at: iso(8000) },
    { from: "node:n4", to: "dev:cc:cc:cc:cc:cc:03", kind: "eth", upRssi: null, apRssi: null, rttMs: null, loss: null, at: null },
  ],
};

export const revisions = [
  { id: "12", rev: "9f2c00112233445566778899", source: "server", createdAt: iso(120_000), user: { id: "u-admin", username: "admin" }, comment: "guest password", summary: "groups[g2].password" },
  { id: "11", rev: "1a2b00112233445566778899", source: "device", createdAt: iso(86_400_000), user: null, comment: null, summary: "first" },
];

/** The unit's configuration (row 7); rows 7 and 5 hold the same content (`rev`): 7 is a rollback to 5. */
export const nodeConfig = {
  id: "7",
  rev: "c0ffee001122",
  config: { sys: { hostname: "rc32-dd60", admin_pass: "••••••" }, halow: { mode: "ap", ssid: "WH-HaLow", channel: 44 } },
  source: "device",
  createdAt: iso(60_000),
  user: null,
  comment: null,
};

export const nodeRevisions = [
  { id: "7", rev: "c0ffee001122", source: "server", createdAt: iso(60_000), user: { id: "u-admin", username: "admin" }, comment: "Rollback to c0ffee00", summary: "halow" },
  { id: "6", rev: "beefbeef0011", source: "device", createdAt: iso(3_600_000), user: null, comment: null, summary: "halow" },
  { id: "5", rev: "c0ffee001122", source: "device", createdAt: iso(7_200_000), user: null, comment: null, summary: "first revision" },
];

/** A stored node revision by row id (history/:key). */
function nodeRevision(key: string) {
  const r = nodeRevisions.find((x) => x.id === key);
  if (!r) return null;
  const channel = r.rev === nodeConfig.rev ? 44 : 40;
  return { ...r, config: { ...nodeConfig.config, halow: { ...nodeConfig.config.halow, channel } } };
}

const hex = (lon: number, lat: number) => ({
  type: "Polygon" as const,
  coordinates: [[[lon, lat], [lon + 0.0004, lat], [lon + 0.0006, lat + 0.0003], [lon + 0.0004, lat + 0.0006], [lon, lat + 0.0006], [lon - 0.0002, lat + 0.0003], [lon, lat]]],
});

export const geoMap: GeoMap = {
  nodes: [
    { id: "n1", name: "BASE", lat: 32.1, lon: 34.8, source: "gps", parentId: null, link: null, halowMode: "ap", online: true, fixed: false },
    { id: "n2", name: "remote-1", lat: 32.11, lon: 34.81, source: "fixed", parentId: "n1", link: nodes[1]!.link, halowMode: "sta", online: true, fixed: true },
  ],
  phones: [
    { id: "d1", name: "Field S10", lat: 32.1001, lon: 34.8001, online: true, at: iso(30_000), platform: "android" },
    { id: "r1", name: "Depot router", lat: 32.0861, lon: 34.7795, online: true, at: iso(60_000), platform: "openwrt" },
  ],
};

export const coverage: CoverageCell[] = [
  { geometry: hex(34.8, 32.1), ap: "n1", apName: "BASE", n: 14, rssiMed: -61, rssiP10: -68, rssiP90: -55, rttMed: 8, lossAvg: 0 },
  { geometry: hex(34.801, 32.101), ap: "n1", apName: "BASE", n: 4, rssiMed: -79, rssiP10: -84, rssiP90: -74, rttMed: 40, lossAvg: 5 },
];

export const bestAp: BestApCell[] = [
  { geometry: hex(34.8, 32.1), ap: "n1", apName: "BASE", rssiMed: -61, n: 14, runnerUp: { ap: "n3", apName: "BASE 2", rssiMed: -75, n: 6 } },
];

export const recommendations: ApRecommendation[] = [
  {
    nodeId: "n4",
    name: "remote-2",
    position: { lat: 32.11, lon: 34.81 },
    current: { ap: "n1", apName: "BASE", rssiMed: -74 },
    candidates: [
      { ap: "n1", apName: "BASE", bssid: "aa:bb:cc:00:11:22", rssiMed: -74, n: 30, lossAvg: 2 },
      { ap: "n3", apName: "BASE 2", bssid: "aa:bb:cc:00:44:55", rssiMed: -62, n: 18, lossAvg: 0 },
    ],
    best: { ap: "n3", apName: "BASE 2", bssid: "aa:bb:cc:00:44:55", rssiMed: -62, gainDb: 12 },
    proposedBases: ["aa:bb:cc:00:44:55", "aa:bb:cc:00:11:22"],
    currentBases: ["aa:bb:cc:00:11:22"],
    reason: "BASE 2 is 12 dB stronger here (18 samples within 75 m)",
    manageable: true,
    online: true,
  },
  {
    // A read-only unit: its BASE order can't be applied from here.
    nodeId: "n2",
    name: "remote-1",
    position: { lat: 32.11, lon: 34.81 },
    current: { ap: "n1", apName: "BASE", rssiMed: -71 },
    candidates: [{ ap: "n3", apName: "BASE 2", bssid: "aa:bb:cc:00:44:55", rssiMed: -63, n: 9, lossAvg: 0 }],
    best: { ap: "n3", apName: "BASE 2", bssid: "aa:bb:cc:00:44:55", rssiMed: -63, gainDb: 8 },
    proposedBases: ["aa:bb:cc:00:44:55"],
    currentBases: null,
    reason: "BASE 2 is 8 dB stronger here",
    manageable: false,
    online: true,
  },
];

/** A unit's track: 20 minutes apart, as with the telemetry interval its answer carries (10 minutes). */
export const trackIntervalS = 600;
export const track: TrackPoint[] = [0, 1, 2, 3].map((i) => ({
  t: iso((4 - i) * 20 * 60_000),
  lat: 32.11 + i * 0.0005,
  lon: 34.81,
  upRssi: -60 - i * 5,
  apRssi: -58 - i * 5,
  rttMs: 10 + i,
  loss: i === 3 ? 25 : 0,
  apId: "n1",
}));

/* ---------------------------------------------------------------- Admin → Tailscale (synthetic tailnet) */

const TAILNET_SUFFIX = "tail0e1d2c.ts.net";

/** This server: connected, tagged, key expiry off; the OAuth client can act and mint keys. */
export const tsStatus: TsStatus = {
  state: "Running",
  checkedAt: iso(2000),
  version: "1.90.6",
  unavailable: null,
  loginUrl: null,
  self: {
    nodeId: "nSelf1CNTRL",
    machineName: "segap-mgmt",
    dnsName: `segap-mgmt.${TAILNET_SUFFIX}.`,
    hostName: "segap-mgmt",
    httpsUrl: `https://segap-mgmt.${TAILNET_SUFFIX}`,
    ips: ["100.64.0.1", "fd7a:115c:a1e0::1"],
    keyExpiry: null,
    keyExpiryDisabled: true,
    online: true,
    tags: ["tag:segap-mgmt"],
    createdAt: iso(86_400_000 * 40),
  },
  tailnet: "example.org",
  health: [],
  restartLoop: false,
  publicUrl: `https://segap-mgmt.${TAILNET_SUFFIX}`,
  publicUrlMatches: true,
  api: { configured: true, canRead: true, canAct: true, canMint: true, tags: ["tag:segap-mgmt"] },
  selfTagged: true,
  deauthorized: false,
  reclaim: null,
  relogin: { enabled: true, paused: null, method: null, cause: null, lastAttemptAt: null, lastResult: null, nextAttemptAt: null, blocked: null, holdUntil: null },
};

/** A tailnet machine with the defaults of an online, user-owned, authorized one. */
export function tsDevice(over: Partial<TsDevice> & Pick<TsDevice, "nodeId" | "name">): TsDevice {
  return {
    fqdn: `${over.name}.${TAILNET_SUFFIX}.`,
    hostname: over.name,
    os: "linux",
    ips: [],
    online: true,
    lastSeen: null,
    createdAt: iso(86_400_000 * 20),
    authorized: true,
    keyExpiry: new Date(now + 86_400_000 * 120).toISOString(),
    keyExpiryOriginal: new Date(now + 86_400_000 * 120).toISOString(),
    keyExpiryDisabled: false,
    expired: false,
    tags: [],
    owner: "ada@example.org",
    external: false,
    ephemeral: false,
    clientVersion: "1.90.6",
    updateAvailable: false,
    isSelf: false,
    isYou: false,
    path: null,
    phone: null,
    phoneCandidates: [],
    ...over,
  };
}

/** Five machines: this server, a phone (by node), the car head unit (by IP, offline), one waiting, a SegAP network. */
export const tsDevices: TsDevicesResponse = {
  source: "api",
  fetchedAt: iso(5000),
  selfKnown: true,
  apiError: null,
  unmatchedPhones: [{ deviceId: "d2", name: "Spare A52", online: false, tailnetIp: null }],
  devices: [
    tsDevice({
      nodeId: "nSelf1CNTRL",
      name: "segap-mgmt",
      ips: ["100.64.0.1", "fd7a:115c:a1e0::1"],
      keyExpiry: null,
      keyExpiryOriginal: null,
      keyExpiryDisabled: true,
      tags: ["tag:segap-mgmt"],
      owner: null,
      isSelf: true,
    }),
    tsDevice({
      nodeId: "nPhone1CNTRL",
      name: "field-s10",
      hostname: "SM-G973F",
      os: "android",
      ips: ["100.64.0.10"],
      path: { kind: "direct", via: null },
      phone: { deviceId: "d1", name: "Field S10", online: true, deleted: false, match: "node", network: null },
    }),
    tsDevice({
      nodeId: "nCar1CNTRL",
      name: "car-headunit",
      os: "android",
      ips: ["100.64.0.11"],
      online: false,
      lastSeen: iso(3 * 3_600_000),
      updateAvailable: true,
      phone: { deviceId: "d3", name: "Car head unit", online: false, deleted: false, match: "ip", network: null },
    }),
    tsDevice({
      nodeId: "nLaptop1CNTRL",
      name: "laptop-new",
      os: "windows",
      ips: ["100.64.0.12"],
      authorized: false,
      owner: "olga@example.org",
      createdAt: iso(600_000),
      clientVersion: "1.88.1",
    }),
    tsDevice({
      nodeId: "nCarWifi1CNTRL",
      name: "segap-car-wi-fi",
      os: "android",
      ips: ["100.64.0.13"],
      tags: [],
      path: { kind: "derp", via: "fra" },
      phone: { deviceId: "d1", name: "Field S10", online: true, deleted: false, match: "network", network: "Car Wi-Fi" },
    }),
  ],
};

/** OAuth client stored (it can read, act and mint); no auth key; automatic re-login on. */
export const tsCredentials: TsCredentials = {
  api: {
    kind: "oauth",
    id: "kOauth1CNTRL",
    secret: SECRET_MASK,
    scopes: ["devices:core", "auth_keys"],
    tags: ["tag:segap-mgmt"],
    expiresAt: null,
    savedAt: iso(86_400_000 * 3),
    savedBy: "admin",
    lastOkAt: iso(60_000),
    lastError: null,
    canRead: true,
    canAct: true,
    canMint: true,
    canReadKeys: true,
    // the access policy: it reads the tailnet policy file but can't write it (no Policy File: Write)
    canReadPolicy: true,
    canWritePolicy: false,
  },
  authKey: null,
  settings: { autoRelogin: true, reclaimName: true, nodeTag: "tag:segap-node" },
  nodeKeys: { tag: "tag:segap-node", source: "setting", canMint: true,
    reason: "tag:segap-node is not one of the OAuth client's tags (tag:segap-mgmt): Tailscale accepts it only when one of them owns it (tagOwners in the access policy)" },
};

/** Public enrollment (Tailscale Funnel): automatic, closed (no router code open). */
export const tsFunnel: TsFunnelStatus = {
  mode: "auto", enabled: false, auto: { open: false, until: null, code: null }, state: "off", publicUrl: null, error: null, checkedAt: iso(5000), changedAt: null, changedBy: null, port: 8443, path: "/api/v1/agent/enroll",
  stats: { since: iso(3_600_000), requests: 0, enrolled: 0, failed: 0, rateLimited: 0, lastFailureAt: null },
};

/* ---------------------------------------------------------------- the access policy */

/** The fleet-wide access policy, revision 4 saved and applied: two rules, a set, the tailnet block managed. */
export const policy: Policy = {
  rules: [
    { id: "r1", name: "Kids may print", enabled: true, action: "allow", src: ["network:Kids"], dst: ["set:printers"], ports: ["tcp:631", "tcp:9100"], comment: "" },
    { id: "r2", name: "No IoT to the tailnet", enabled: true, action: "deny", src: ["network:IoT"], dst: ["tailnet"], ports: ["*"], comment: "" },
  ],
  sets: { printers: ["client:0e:5e:a1:00:00:10"] },
  tailnet: { manage: true },
};

export const policyView: PolicyView = {
  rev: 4,
  policy,
  savedAt: iso(3_600_000),
  savedBy: "admin",
  comment: "Printing for the kids",
  appliedRev: 4,
  appliedAt: iso(3_000_000),
  tailnet: { canRead: true, canWrite: false, writtenAt: null, writtenRev: null, lastError: null, canRollback: false },
};

export const policyTargets: PolicyTargetOption[] = [
  { value: "internet", label: "The internet", group: "General" },
  { value: "tailnet", label: "The whole tailnet", group: "General", detail: "100.64.0.0/10" },
  { value: "network:Kids", label: "Kids", group: "Networks (every device)", detail: "Field S10" },
  { value: "network:IoT", label: "IoT", group: "Networks (every device)", detail: "Depot router" },
  { value: "network:d1/g1", label: "Kids on Field S10", group: "Networks (one device)", detail: "192.168.10.0/24" },
  { value: "client:0e:5e:a1:00:00:10", label: "printer", group: "Devices on SegAP networks", detail: "0e:5e:a1:00:00:10 · fixed 192.168.10.50 on Field S10" },
  { value: "segap:r1", label: "Depot router", group: "SegAP phones and routers", detail: "router" },
  { value: "tag:infra", label: "tag:infra", group: "Tailnet tags" },
  { value: "group:family", label: "group:family", group: "Tailnet groups", detail: "ada@example.org" },
  { value: "user:ada@example.org", label: "ada@example.org", group: "Tailnet users" },
];

export const policyRevisions: PolicyRevisionSummary[] = [
  { rev: 4, savedAt: iso(3_600_000), savedBy: "admin", comment: "Printing for the kids", rules: 2, applied: true },
  { rev: 3, savedAt: iso(86_400_000), savedBy: "admin", comment: null, rules: 1, applied: false },
];

/** The field phone's share of revision 4 (Kids may print, to its fixed-IP printer). */
export const fieldShare: AclShare = {
  rev: "3f2a9c01b7de",
  rules: [{ id: "r1", action: "allow", src: [{ group: "g1" }], dst: [{ group: "g1", mac: "0e:5e:a1:00:00:10" }], proto: "tcp", ports: ["631", "9100"] }],
};

/** A check of [policy]: a warning, the field phone enforcing, the router without the capability, and the block. */
export const policyCheck: PolicyCheckResult = {
  problems: [],
  warnings: [{ rule: "r2", message: "No IoT to the tailnet: Tailscale's policy can't deny; SegAP devices enforce this rule where they forward the traffic" }],
  devices: [
    { deviceId: "d1", name: "Field S10", platform: "android", online: true, enforcement: "yes", share: fieldShare, changed: true,
      status: { rev: "aaaaaaaaaaaa", rules: 1, applied: true, skipped: ["r1#2: no fixed IP or lease for 0e:5e:a1:00:00:20 yet"], error: "" } },
    { deviceId: "d2", name: "Spare A52", platform: "android", online: false, enforcement: "nothing", share: null, changed: false, status: null },
    { deviceId: "r1", name: "Depot router", platform: "openwrt", online: true, enforcement: "no-cap", share: { rev: "bbbbbbbbbbbb", rules: [] }, changed: true, status: null },
  ],
  tailnet: {
    managed: true,
    canRead: true,
    canWrite: false,
    grants: [{ src: ["group:family"], dst: ["192.168.10.0/24"], ip: ["*"] }],
    block: '// >>> SegAP access policy rev 5 (managed by the SegAP server: changes here are replaced)\n{"src":["group:family"],"dst":["192.168.10.0/24"],"ip":["*"]}, // Family reaches home\n// <<< SegAP access policy',
    current: "// >>> SegAP access policy rev 4 (managed by the SegAP server: changes here are replaced)\n// (no grants)\n// <<< SegAP access policy",
    error: null,
  },
};

/* ---------------------------------------------------------------- the address plan */

/** The plan on: the field phone's Home is still outside its block (the issue), the router's networks are in place. */
export const addressPlan: AddressPlanView = {
  settings: { enabled: true, pool: "10.192.0.0/12", blockPrefix: 21 },
  devices: [
    { deviceId: "r1", name: "Depot router", platform: "openwrt", online: true, block: "10.192.0.0/21", managesItself: true,
      networks: [{ id: "g1", name: "Staff", cidr: "10.192.0.0/24", enabled: true, issues: [] }, { id: "g2", name: "Cameras", cidr: "10.192.1.0/24", enabled: false, issues: [] }] },
    { deviceId: "d1", name: "Field S10", platform: "android", online: true, block: "10.192.8.0/21", managesItself: false,
      networks: [
        { id: "g1", name: "Home", cidr: "192.168.10.0/24", enabled: true, issues: ["Home on Field S10 (192.168.10.0/24) is outside the device's block 10.192.8.0/21"] },
        { id: "g2", name: "Guest", cidr: "10.192.9.0/24", enabled: true, issues: [] },
      ] },
    { deviceId: "d2", name: "Spare A52", platform: "android", online: false, block: null, managesItself: false, networks: [] },
  ],
  issues: 1,
};

/* ---------------------------------------------------------------- SegAP's Tailscale machines (NODE-NAMING.md) */

const machineRow = (over: Partial<MachinesView["rows"][number]> & Pick<MachinesView["rows"][number], "nodeId" | "name" | "status">): MachinesView["rows"][number] => ({
  expectedName: null, deviceId: null, deviceName: null, network: null, kind: null, online: true, lastSeen: null, owner: null, tagged: true, unapproved: [], ...over,
});

/** The router's own node and its Guest node to rename (one with a route to approve), a stale and a waiting node, two old ones of Ada's account, the phone's own app. */
export const segapMachines: MachinesView = {
  available: true,
  canAct: true,
  canWritePolicy: false,
  pool: "10.192.0.0/12",
  autoApprover: null,
  error: null,
  rows: [
    machineRow({ nodeId: "nR1", name: "depot-router", status: "rename", expectedName: "segap-depot-router-7c33", deviceId: "r1", deviceName: "Depot router", kind: "device" }),
    machineRow({ nodeId: "nR1g2", name: "segap-guest", status: "rename", expectedName: "segap-depot-router-7c33-guest", deviceId: "r1", deviceName: "Depot router",
      kind: "network", network: "Guest", unapproved: ["10.192.1.0/24"] }),
    machineRow({ nodeId: "nOld1", name: "segap-depot-router-7c33-staff", status: "stale", online: false, lastSeen: iso(3 * 86_400_000) }),
    machineRow({ nodeId: "nOld2", name: "segap-depot-router-7c33-iot", status: "waiting", online: false, lastSeen: iso(2 * 3_600_000) }),
    machineRow({ nodeId: "nLeg1", name: "segap-home", status: "legacy", tagged: false, owner: "ada@example.org", online: false, lastSeen: iso(86_400_000) }),
    machineRow({ nodeId: "nLeg2", name: "segap-guest-1", status: "legacy", tagged: false, owner: "ada@example.org" }),
    machineRow({ nodeId: "nF1", name: "field-s10", status: "ok", tagged: false, owner: "ada@example.org", deviceId: "d1", deviceName: "Field S10", kind: "device" }),
  ],
};

export function respond(method: string, path: string): { status: number; body: unknown } {
  const p = path.replace(/\?.*$/, "");
  const ok = (body: unknown) => ({ status: 200, body });
  if (p === "/api/v1/setup/status") return ok({ needsSetup: false });
  if (p === "/api/v1/auth/me") return ok({ user: admin });
  if (p === "/api/v1/overview") return ok(overview);
  if (p === "/api/v1/sites") return ok({ sites });
  if (p === "/api/v1/users") return ok({ users: [admin, { ...admin, id: "u2", username: "olga", displayName: "Olga", role: "operator", lastLoginAt: null }] });
  if (p === "/api/v1/devices") return ok({ devices: [device, offlineDevice, routerDevice] });
  if (p === "/api/v1/devices/r1") return ok({ device: routerDevice, telemetry: routerTelemetry, telemetryAt: iso(4000) });
  if (p === "/api/v1/devices/r1/config") return ok({ rev: "r0r0r0r0r0r0", config: routerConfig, source: "device", createdAt: iso(120_000), user: null, comment: null });
  if (p === "/api/v1/devices/r1/config/history") return ok({ revisions: [] });
  if (p === "/api/v1/devices/r1/ts") {
    return ok({ nodeKeys: tsCredentials.nodeKeys, autoLogin: true, paused: [], attempts: [], mintsLastHour: 1, mintsPerHour: 6,
      links: [{ group: "g2", authUrl: "https://login.tailscale.com/a/f4k3r0u73r", at: iso(5000) }] });
  }
  if (p === "/api/v1/devices/d1") return ok({ device, telemetry, telemetryAt: iso(4000) });
  if (p === "/api/v1/devices/d1/config") return ok({ rev: device.configRev, config: phoneConfig, source: "device", createdAt: iso(120_000), user: null, comment: null });
  if (p === "/api/v1/devices/d1/config/history") return ok({ revisions });
  if (p.startsWith("/api/v1/devices/d1/config/history/")) {
    const r = revisions.find((x) => x.id === p.split("/").pop());
    return ok({ id: r?.id ?? "0", rev: r?.rev ?? "?", config: phoneConfig, source: "device", createdAt: iso(1000), user: null, comment: null });
  }
  if (p.endsWith("/series")) return ok({ points: [{ t: iso(120_000), count: 2, rx: 2000, tx: 300, pct: 80, tempC: 30 }, { t: iso(60_000), count: 3, rx: 2500, tx: 400, pct: 81, tempC: 31 }] });
  if (p === "/api/v1/nodes") return ok({ nodes });
  if (p === "/api/v1/nodes/n1") return ok({ node: nodes[0], status: rawStatus, statusAt: iso(4000), devices: [{ mac: "cc:cc:cc:cc:cc:01", ip: "192.168.150.101", iface: "halow", host: "laptop", rssi: -58, unit: "BASE", rtt_ms: 4, loss: 0, last_seen_s: 2 }] });
  if (p === "/api/v1/nodes/n2") return ok({ node: nodes[1], status: null, statusAt: null, devices: [] });
  if (p === "/api/v1/nodes/n1/config") return ok(nodeConfig);
  if (p === "/api/v1/nodes/n1/config/history") return ok({ revisions: nodeRevisions });
  if (p.startsWith("/api/v1/nodes/n1/config/history/")) {
    const r = nodeRevision(decodeURIComponent(p.split("/").pop()!));
    return r ? ok(r) : { status: 404, body: { error: { code: "not_found", message: "no such revision" } } };
  }
  if (p === "/api/v1/nodes/n4") return ok({ node: nodes[2], status: null, statusAt: null, devices: [] });
  if (p === "/api/v1/nodes/n4/config") return ok({ id: "40", rev: "a4a4a4a4a4a4", config: { halow: { mode: "sta", bases: ["aa:bb:cc:00:11:22"] } }, source: "device", createdAt: iso(30_000), user: null, comment: null });
  if (p === "/api/v1/topology") return ok(topology);
  if (p === "/api/v1/geo/map") return ok(geoMap);
  if (p === "/api/v1/geo/coverage") return ok({ cells: coverage });
  if (p === "/api/v1/geo/best-ap") return ok({ cells: bestAp });
  if (p === "/api/v1/geo/recommendations") return ok({ recommendations });
  if (p.endsWith("/track")) return ok({ points: track, telemetryIntervalS: trackIntervalS });
  if (p === "/api/v1/enrollments") return ok({ enrollments: [{ id: "e1", kind: "device", name: "New phone", siteId: "s1", createdAt: iso(3_600_000), expiresAt: new Date(now + 3_600_000).toISOString(), usedAt: null, deviceId: null, createdBy: "admin" }] });
  if (p === "/api/v1/audit") return ok({ entries: overview.recentEvents });
  if (p === "/api/v1/settings") return ok({ retention: { rawDays: 30, fiveMinDays: 180, hourDays: 1095 }, telemetry: { intervalS: 60, watchIntervalS: 5, location: true } });
  if (p === "/api/v1/tailscale/status") return ok(tsStatus);
  if (p === "/api/v1/tailscale/devices") return ok(tsDevices);
  if (p === "/api/v1/tailscale/credentials") return ok(tsCredentials);
  if (p === "/api/v1/tailscale/funnel") return ok(tsFunnel);
  if (p === "/api/v1/tailscale/segap-machines") return ok(segapMachines);
  if (p === "/api/v1/addressing") return ok(addressPlan);
  if (p === "/api/v1/policy") return ok(policyView);
  if (p === "/api/v1/policy/targets") return ok({ targets: policyTargets });
  if (p === "/api/v1/policy/revisions") return ok({ revisions: policyRevisions });
  if (p === "/api/v1/policy/revisions/4") return ok({ rev: 4, policy, savedAt: iso(3_600_000), savedBy: "admin", comment: "Printing for the kids" });
  if (p === "/api/v1/policy/revisions/3") return ok({ rev: 3, policy: { ...policy, rules: policy.rules.slice(1) }, savedAt: iso(86_400_000), savedBy: "admin", comment: null });
  if (p === "/api/v1/linux-passwords") return ok({ boards: [] });
  if (p.endsWith("/linux-passwords")) return ok({ board: null });
  if (p === "/api/v1/devices/d1/acl") {
    return ok({ share: fieldShare, pushedRev: fieldShare.rev, pushedAt: iso(3_000_000), pushError: null, capable: true, statusAt: iso(120_000),
      status: { rev: fieldShare.rev, rules: 1, applied: true, skipped: ["r1#2: no fixed IP or lease for 0e:5e:a1:00:00:20 yet"], error: "" } });
  }
  if (p === "/api/v1/devices/r1/acl") return ok({ share: null, pushedRev: null, pushedAt: null, pushError: null, status: null, statusAt: null, capable: false });
  if (p === "/api/v1/devices/d2/acl") return ok({ share: null, pushedRev: null, pushedAt: null, pushError: null, status: null, statusAt: null, capable: true });
  return { status: 404, body: { error: { code: "not_found", message: `no fixture for ${method} ${p}` } } };
}
