/*
 * The made-up things around the pretend Pi (pi.ts): its networks, radios, devices, HaLow boards, Tailscale and log. The
 * shapes are segapd's (src/types.ts); every name and address is invented.
 */
import type { Client, HalowDevice, HalowUnit, Json, LogLine, MgmtStatus, NetInfo, PlatformInfo, Radio, Releases, TsInfo, TsNode, UsbStatus } from "../src/types";

/** The state the pretend Pi starts in. */
export const SCENARIOS = {
  normal: "Everything works",
  new: "First visit: set the password (code 1234-5678)",
  login: "Logged out (password: mock-password)",
  first: "First steps: no country yet",
  nocountry: "First steps, on a Pi where no country was ever set",
  firstradio: "First steps, without a suitable radio",
  noradio: "No radio that can be an access point",
  builtin: "Only the built-in Wi-Fi, for several networks",
  suspended: "A network whose addresses are used at home",
  stopped: "SegAP is stopped",
  failed: "SegAP can't start",
  refused: "The next change fails, the old settings come back",
  unsure: "The next change runs with an error: keep it or go back",
  undone: "The connection check undoes the next change",
  lost: "The Pi can't be reached for 12 seconds after a change",
  gone: "The Pi can't be reached after a change until it went back",
  conflict: "The management server changes the settings while you save",
  empty: "No devices, no boards",
  many: "60 devices with long names",
  trouble: "Deaf adapter, too little USB power",
  usbport: "A board with a USB port for a computer",
  manual: "For the manual's pictures (pictures.sh): no strange device names",
} as const;
export type Scenario = keyof typeof SCENARIOS;
export const isScenario = (x: unknown): x is Scenario => typeof x === "string" && x in SCENARIOS;

/** Nobody was here yet: no country, the default networks. */
export const isFresh = (s: Scenario): boolean => s === "new" || s === "first" || s === "nocountry" || s === "firstradio";

export const LONG = "Grandmother's living room television with the very long name";
/** A device can call itself anything: it must show as text. */
export const NASTY = "<img src=x onerror=alert(1)>";

const network = (id: string, name: string, net: string, more: Json = {}): Json => ({
  id, name, password: `${name.toLowerCase()}-mock-1234`, gateway: `${net}.1`, prefix: 24, dhcpStart: `${net}.100`, dhcpEnd: `${net}.200`, leaseHours: 12,
  internet: true, devicesSeeEachOther: true, dns1: `${net}.1`, dns2: "", tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "",
  shareSubnet: false, enabled: true, ...more,
});

const RADIO = { ssid: "SegAP-Pi", channel: 6, hidden: false, maxClients: 10, strictIsolation: true, band5: false, channel5: 36, txPower: 0, bandwidth40: false, bands: ["5g"] };

export function config(s: Scenario): Json {
  const long = s === "many";
  const groups = [
    network("g1", long ? "Family and everybody else in the house" : "Family", "10.77.1", { canReach: ["g3"], exitNodeIp: "100.64.0.9", exitNodeName: "office-server", dns1: "1.1.1.1" }),
    network("g2", "Guests", "10.77.2", { uplinkLan: false, devicesSeeEachOther: false, leaseHours: 2, dns1: "1.1.1.1", dns2: "8.8.8.8" }),
    network("g3", "Cameras", "10.77.3", { internet: false, devicesSeeEachOther: false, shareSubnet: true }),
    network("g4", "Field", "10.77.4", { uplink: "usb:u1", uplinkStrict: true, enabled: false }),
  ];
  if (isFresh(s)) {
    // config.Default: what a Pi has before anybody was here
    const fresh = { ...RADIO, ssid: "SegAP", channel5: 0, bands: undefined, profiles: [], activeProfile: "", staticLeases: [], blockedMacs: [], usbLinks: [] };
    return JSON.parse(JSON.stringify({ ...fresh, groups: [network("g1", "Home", "192.168.10"), network("g2", "Guest", "192.168.20", { devicesSeeEachOther: false, leaseHours: 2 })] })) as Json;
  }
  return {
    ...RADIO,
    ...(s === "builtin" ? { bands: ["2g"] } : {}),
    groups,
    staticLeases: [{ mac: "02:00:00:00:00:01", groupId: "g3", ip: "10.77.3.20", label: "Door camera" }],
    blockedMacs: ["02:00:00:00:00:99"],
    profiles: [{ id: "p1", name: "Default", ...RADIO }, { id: "p2", name: "Garden", ...RADIO, bands: ["2g"], ssid: "SegAP-Garden", channel: 0 }],
    activeProfile: "p1",
    usbLinks: s === "empty" ? [] : [
      { id: "u1", name: "HaLow gateway", serial: "020000000001", mode: "RC32_ROUTER", enabled: true, gateway: "10.48.1.1", prefix: 24, peerIp: "10.48.1.2",
        dns1: "1.1.1.1", dns2: "8.8.8.8", internet: true, tailscale: false, canReach: [], remoteSubnets: ["192.168.150.0/24"], internetSource: true, otherAppsMayReach: false },
    ],
  };
}

/* ---------------------------------------------------------------- the Pi */

const HOME = "HomeNet";
export const ADAPTER = "02:00:00:00:01:01";
export const BUILT_IN = "02:00:00:00:01:00";

function radios(s: Scenario): Radio[] {
  const builtIn: Radio = {
    netdev: "wlan0", phy: "phy0", driver: "brcmfmac", permMac: BUILT_IN, bus: "sdio", bands: { "2g": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
    apVlan: false, clientLimit: 7, twoChannels: true, inUse: s === "builtin" ? "" : HOME, ap: true, hwBands: ["2g"],
    widths: { "2g": [20] }, ...(s === "builtin" ? {} : { channel: 11 }),
  };
  const adapter: Radio = {
    netdev: "wlan1", phy: "phy1", driver: "rtw88_8822cu", permMac: ADAPTER, bus: "usb",
    bands: { "2g": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], "5g": [36, 40, 44, 48] }, apVlan: true, clientLimit: 0, twoChannels: false, inUse: "", ap: true, hwBands: ["2g", "5g"],
    widths: { "2g": [20, 40], "5g": [20, 40, 80] },
  };
  const noAp: Radio = { ...builtIn, ap: false, bands: {}, widths: undefined, channel: undefined, hwBands: ["2g"], driver: "mt7601u", bus: "usb", permMac: "02:00:00:00:01:02", netdev: "wlan1", phy: "phy1", inUse: "" };
  if (s === "noradio" || s === "firstradio") return [{ ...builtIn, ap: false, bands: {}, widths: undefined }, noAp];
  return s === "builtin" ? [builtIn] : [builtIn, adapter];
}

/** What a radio may use before any country is set: the kernel's rules for the whole world allow no access point on 5 GHz. */
export const worldwide = (list: Radio[]): Radio[] => list.map((r) => ({ ...r, bands: r.bands["2g"] ? { "2g": r.bands["2g"].filter((c) => c <= 11) } : {}, widths: r.widths?.["2g"] ? { "2g": r.widths["2g"] } : undefined }));

const NO_POWER =
  'The USB device "802.11ac NIC" (02aa:0001) got too little power and was not started: it asks for 500 mA, which its hub can\'t give without a power supply of its own. ' +
  "Use a USB hub with its own plain 5 V supply (3 A), or feed the hub from a USB-A charger with an A-to-C cable. A USB-C laptop charger may give such a hub nothing";
export const NO_RADIO = "No Wi-Fi radio that can be an access point was found: plug in a USB Wi-Fi adapter";

export function platformInfo(s: Scenario): PlatformInfo {
  const none = s === "noradio" || s === "firstradio";
  return {
    platform: { country: isFresh(s) ? "" : "DE", radios: s === "builtin" ? { "2g": BUILT_IN } : {} },
    radios: radios(s),
    countries: ["AT", "BE", "CH", "CZ", "DE", "DK", "ES", "FR", "GB", "IL", "IT", "JP", "NL", "PL", "SE", "US"],
    warnings: [
      ...(s === "trouble" ? [NO_POWER] : []),
      ...(none ? ["The Wi-Fi radio wlan1 (mt7601u) can't be an access point: SegAP can't use it", NO_RADIO] : []),
    ],
    systemCountry: s === "nocountry" ? "" : "DE",
    usb: s === "trouble" ? [{ dev: "1-1.3", id: "02aa:0001", name: "802.11ac NIC", kind: "no-power", needMa: 500, text: NO_POWER }] : [],
  };
}

export const netInfo = (s: Scenario): NetInfo => ({
  hostname: s === "many" ? "raspberrypi-in-the-attic-of-the-summer-house" : "raspberrypi",
  uplinks: [
    { name: "eth0", up: true, device: "eth0", gateway: "192.168.1.1", default: true, addrs: ["192.168.1.50/24"], metric: 100 },
    { name: "wlan0", up: true, device: "wlan0", gateway: "192.168.1.1", default: true, addrs: ["192.168.1.51/24"], metric: 600 },
  ],
  subnets: s === "suspended" ? ["192.168.1.0/24", "10.77.3.0/24"] : ["192.168.1.0/24"],
});

/* ---------------------------------------------------------------- devices */

const mac = (n: number) => `02:00:00:00:0${(n >> 8).toString(16)}:${(n & 255).toString(16).padStart(2, "0")}`;
const NAMES = ["Anna-Phone", "living-room-tv", "", "Bens-Laptop", "printer", "tablet", "esp-lamp", NASTY];

/** [n] devices in the networks [ids] (id, first three octets), connected for a while already. */
export function clients(n: number, ids: [string, string][], long: boolean, band: string): Client[] {
  return Array.from({ length: ids.length === 0 ? 0 : n }, (_, i) => {
    const [group, net] = ids[i % ids.length]!;
    const fresh = i === 2;
    return {
      mac: mac(16 + i), group, ip: fresh ? "" : `${net}.${100 + i}`, hostname: long && i % 5 === 0 ? `${LONG} ${i + 1}` : (NAMES[i % NAMES.length] ?? "") && `${NAMES[i % NAMES.length]}${i < NAMES.length ? "" : `-${i}`}`,
      band, rssi: fresh ? null : -40 - ((i * 7) % 45), txRate: fresh ? null : 72_200 + i * 13_000, rxRate: fresh ? null : 24_000 + i * 5000,
      txBytes: 1_000_000 * (i + 1) ** 3, rxBytes: 90_000 * (i + 1) ** 2, connectedSec: 20 + i * 977,
    };
  });
}

/* ---------------------------------------------------------------- HaLow boards */

const UNITS: HalowUnit[] = [
  { name: "gateway", ip: "192.168.150.1", mac: "02:00:00:00:aa:01", fw: "1.9.1", self: true, uptimeS: 90_000, hasIfs: true },
  { name: "barn", ip: "192.168.150.2", mac: "02:00:00:00:aa:02", parent: "gateway", fw: "1.9.1", self: false, upRssi: -61, upRttMs: 14, battery: 83, uptimeS: 40_000, gps: { state: "fix", sats: 9 }, hasIfs: true },
  { name: "pond", ip: "192.168.150.3", mac: "02:00:00:00:aa:03", parent: "barn", fw: "1.8.2", self: false, upRssi: -88, upRttMs: 60, uptimeS: 1200, hasIfs: true },
];
const HALOW_DEVICES: HalowDevice[] = [
  { linkId: "u1", mac: "02:00:00:00:bb:01", ip: "192.168.150.20", host: "water-sensor", iface: "halow", unit: "pond", rssi: -70, router: false, active: true, lastSeenS: 3, local: false },
  { linkId: "u1", mac: "02:00:00:00:bb:02", ip: "192.168.150.21", host: "gate-camera", iface: "eth", unit: "barn", router: false, active: false, lastSeenS: 4000, local: false },
];

/** The boards for the config's links; `running`: SegAP runs. */
export function usbStatus(s: Scenario, links: Json[], running: boolean): UsbStatus {
  if (s === "empty") return { running, links: [], boards: [], devices: [], watching: false };
  const known = new Set(links.map((l) => String(l["serial"])));
  const linkOf = (serial: string) => links.find((l) => l["serial"] === serial)?.["id"] as string | undefined;
  const summary = {
    hostname: "gateway", fw: "1.9.1", board: "rc32", usbMode: "lan", uplinkMode: true, defaultPass: true, halowMode: "ap", halowSsid: "HaLow-Mock", halowConnected: true,
    halowRssi: -61, lanSubnets: ["192.168.150.0/24"], halowModes: ["off", "ap", "sta", "mesh_gw", "mesh_point"], regions: ["EU", "US", "JP"], uptimeS: 90_000,
  };
  return {
    running,
    watching: true,
    links: links.map((l) => {
      const base = { id: String(l["id"]), name: String(l["name"]), serial: String(l["serial"]), mode: String(l["mode"]), enabled: l["enabled"] === true, inet: null };
      if (!running || !base.enabled) return { ...base, state: "stopped" as const };
      if (base.serial !== "020000000001") return base.serial === "020000000002" ? { ...base, state: "up" as const, iface: "eth2", ip: "192.168.171.2", prefix: 24, peer: "192.168.171.1", fw: "1.8.2" } : { ...base, state: "absent" as const };
      return {
        ...base, state: "up" as const, iface: "eth1", ip: "192.168.170.2", prefix: 24, peer: "192.168.170.1", subnet: "192.168.170.0/24", remotes: ["192.168.150.0/24"], inet: true, fw: "1.9.1",
        board: { summary, units: UNITS, devices: HALOW_DEVICES.length, statusAt: 1 },
      };
    }),
    boards: [
      { serial: "020000000001", product: "4071", fw: "1.9.1", iface: "eth1", tty: "ttyACM0", dev: "1-1.2", networking: true, ...(known.has("020000000001") ? { linkId: linkOf("020000000001") } : {}) },
      { serial: "020000000002", product: "4071", fw: "1.8.2", iface: "eth2", tty: "ttyACM1", dev: "1-1.3", networking: true, ...(known.has("020000000002") ? { linkId: linkOf("020000000002") } : {}),
        probe: { summary: { ...summary, hostname: "spare", fw: "1.8.2", halowMode: "sta", halowConnected: false, halowRssi: undefined, lanSubnets: ["192.168.151.0/24"] } } },
      { serial: "020000000003", product: "1001", tty: "ttyACM2", dev: "1-1.4", networking: false, probe: { busy: true } },
    ],
    devices: running && known.has("020000000001") ? HALOW_DEVICES : [],
  };
}

export const boardConfig = (): Json => ({
  sys: { hostname: "gateway", admin_user: "admin" },
  halow: { mode: "ap", ssid: "HaLow-Mock", pass: "halow-mock-1234", region: "EU" },
  wifi: { mode: "ap", ap_ssid: "gateway-setup", ap_pass: "" },
});

/* ---------------------------------------------------------------- Tailscale, management, releases, log */

export const LOGIN_LINK = "https://login.tailscale.com/a/0123456789abcdef";

export const tsNode = (g: Json, signedIn: boolean): TsNode => {
  const hostname = `segap-${String(g["name"]).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  if (!signedIn) return { state: "NeedsLogin", hostname, authUrl: LOGIN_LINK };
  const exit = String(g["exitNodeIp"] ?? "");
  return {
    state: "Running", hostname, dnsName: `${hostname}.example.ts.net`, ip: "100.64.0.21", version: "1.92.3", memMB: 31.5,
    ...(exit ? { exit: { ip: exit, name: String(g["exitNodeName"]), online: true, active: true } } : {}),
    ...(g["shareSubnet"] ? { subnet: { cidr: String(g["gateway"]).replace(/\.\d+$/, ".0/24"), approved: false } } : {}),
  };
};

export const tsInfo = (nodes: number): TsInfo => ({
  pinned: "1.92.3", arch: "arm64", binary: { source: "storage", version: "1.92.3" }, storage: { path: "/var/lib/segap", freeMB: 21_000 }, routerUp: true,
  memAvailableMB: 190, swapFreeMB: 0, swapCreditMB: 0, memEffectiveMB: 190, nodeMB: 45, reserveMB: 60, canStartNode: nodes < 3, nodes,
});
export const exitNodes = () => ({
  nodes: [
    { name: "office-server", ip: "100.64.0.9", online: true, os: "linux", inUse: true },
    { name: "holiday-house", ip: "100.64.0.12", online: false, os: "linux" },
  ],
});

export const mgmtStatus = (t: number): MgmtStatus => ({
  enrolled: true, serverUrl: "https://segap-mgmt.example.ts.net", serverName: "Example server", deviceId: "dev_mock01", deviceName: "raspberrypi", enabled: true,
  phase: "connected", since: t - 3_700_000, buffered: 0, lastTelAt: t - 20_000, running: true,
});

const release = (version: string, published: string, prerelease = false) => ({ version, name: `SegAP for Linux ${version}`, prerelease, published, url: "https://example.com/release" });
export const releases = (current: string): Releases => {
  const list = [release("1.1.0-1", "2026-12-20T10:00:00Z", true), release("1.0.1-1", "2026-12-01T10:00:00Z"), release("1.0.0-1", "2026-11-01T10:00:00Z")];
  return { current, edition: "linux", releases: list, ...(current < "1.1.0-1" ? { newer: "1.1.0-1" } : {}) };
};

const LOG = [
  "started: reloaded segap-5g, firewall reloaded",
  "usb u1: up, 192.168.170.2/24 on eth1",
  "network g3 is suspended: its subnet 10.77.3.0/24 overlaps the network on eth0 (192.168.1.50/24)",
  "mgmt: connected to segap-mgmt.example.ts.net",
  "wifi segap-5g: a device joined with the password of g2",
  "ts g1: signed in as segap-family",
  "usb u1: can't reach the board (timeout)",
  "apply confirmed",
  `dhcp: 10.77.2.103 for ${NASTY}`,
];
export const logLines = (t: number): LogLine[] =>
  Array.from({ length: 400 }, (_, i) => `${new Date(t - (400 - i) * 47_000).toISOString().slice(0, 19).replace("T", " ")} ${LOG[(i * 5) % LOG.length]}`);
