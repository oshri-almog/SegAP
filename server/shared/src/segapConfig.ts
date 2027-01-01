/*
 * The SegAP app's configuration (config.json), as ConfigStore.toJson writes it, with the app's defaults
 * (ConfigStore.fromJson), its editing rules (HotspotController, UsbOps, Models.kt) and its validation
 * (model/Validation.kt). The phone stays the final validator: these checks only catch mistakes early.
 *
 * Unknown keys are kept (the format grows): objects are copied with spread and only known fields are touched.
 *
 * A SegAP router (segapd on OpenWrt, P5) uses the same config.json plus router fields: `bands`, `width5`, per
 * network `uplink`, `uplinkStrict` and `uplinkLan`, `location` and `tailscaleStorage`; it ignores the Android-only ones
 * (iface, wifiMode, macMode, bssid, engineMode). Its checks are segapd's (validateRouterConfig, allProblems with "openwrt").
 * What an ESP32 device adds from 0.3 on (`on`, `radios`, `halow`, `esp32`): esp32Config.ts.
 *
 * Shared by the web UI (its editors) and the server (config sets: configsets/merge.ts checks a merged configuration
 * with the same rules). Moved here from web/src/lib/phoneConfig.ts.
 */
import { SECRET_MASK } from "./api.js";
import { esp32Problems, parseCarrier, uplinkName, type Esp32Config, type Esp32Facts, type LinkHalow, type ProfileRadio } from "./esp32Config.js";
import {
  addressingBlock,
  broadcastOf,
  formatIpv4,
  generatePassword,
  inSubnet,
  isPrivate,
  isPublic,
  isValidIpv4,
  networkCidr,
  networkOf,
  nextFreeSubnet,
  normalizeMac,
  normalizeSerial,
  overlaps,
  parseCidr,
  parseIpv4,
} from "./segapIpv4.js";

type Json = Record<string, unknown>;

function isObj(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export type WifiMode = "KEEP" | "OFF";
export type MacMode = "RANDOM" | "HARDWARE";
export type EngineMode = "AUTO" | "ROOT" | "SHIZUKU";
export type UsbLinkMode = "PHONE_ROUTER" | "RC32_ROUTER";

export interface PhoneGroup {
  id: string;
  name: string;
  password: string;
  gateway: string;
  prefix: number;
  dhcpStart: string;
  dhcpEnd: string;
  leaseHours: number;
  internet: boolean;
  devicesSeeEachOther: boolean;
  dns1: string;
  dns2: string;
  tailscale: boolean;
  canReach: string[];
  exitNodeIp: string;
  exitNodeName: string;
  shareSubnet: boolean;
  enabled: boolean;
  /** Router: "auto" (the router's main route), a netifd uplink (wan, wwan, tethering, modem_*) or "usb:<linkId>". */
  uplink?: string;
  /** Router: with a pinned uplink down, no internet (true) instead of the router's main route (false). */
  uplinkStrict?: boolean;
  /**
   * Router: whether devices here may reach the private networks behind the uplink (at home: the home network). Absent:
   * yes. Only segapd on Linux (a Raspberry Pi) can close it; there a closed network stays closed until this says true.
   */
  uplinkLan?: boolean;
  /** ESP32 0.3: the radios and ports it is on (esp32Config.ts, carriersOf); absent: the device's own radio. */
  on?: string[];
  /** ESP32 0.3: a Wi-Fi name of its own; "" or absent: the profile's. */
  ssid?: string;
  [key: string]: unknown;
}

export interface StaticLease {
  mac: string;
  groupId: string;
  ip: string;
  label: string;
  [key: string]: unknown;
}

/** The hotspot settings a profile holds (the networks are shared by all profiles). */
export interface HotspotSettings {
  ssid: string;
  channel: number;
  hidden: boolean;
  maxClients: number;
  bssid: string;
  iface: string;
  wifiMode: WifiMode;
  strictIsolation: boolean;
  band5: boolean;
  channel5: number;
  txPower: number;
  bandwidth40: boolean;
  macMode: MacMode;
  /** Absent only in configs from before 1.3 (the app then uses the old app-wide choice). */
  engineMode?: EngineMode;
  /** Router: the bands the SSID runs on, ["2g"], ["5g"] or both (absent: 5 GHz when band5, else 2.4). */
  bands?: string[];
  /** Router: the 5 GHz channel width, 20, 40 or 80 MHz (absent: the radio's current width). */
  width5?: number;
  /** The 2.4 GHz width as the radio is set (`bandwidth40` is then not used); absent: 20 or 40 MHz by bandwidth40. */
  keepWidth24?: boolean;
}

export interface HotspotProfile extends HotspotSettings {
  id: string;
  name: string;
  /** ESP32 0.3: the boards' Wi-Fi radios ("wifi:<linkId>") while this profile is in use; never at the top level. */
  radios?: Record<string, ProfileRadio>;
  [key: string]: unknown;
}

export interface UsbLink {
  id: string;
  name: string;
  serial: string;
  mode: UsbLinkMode;
  enabled: boolean;
  gateway: string;
  prefix: number;
  peerIp: string;
  dns1: string;
  dns2: string;
  internet: boolean;
  tailscale: boolean;
  canReach: string[];
  remoteSubnets: string[];
  internetSource: boolean;
  otherAppsMayReach: boolean;
  /** ESP32 0.3: the board's own page and API can be reached from the tailnet. */
  shareBoard?: boolean;
  /** ESP32 0.3: the board's HaLow settings; absent or null: the device leaves them alone. */
  halow?: LinkHalow | null;
  [key: string]: unknown;
}

export interface PhoneConfig extends HotspotSettings {
  groups: PhoneGroup[];
  staticLeases: StaticLease[];
  blockedMacs: string[];
  profiles: HotspotProfile[];
  activeProfile: string;
  usbLinks: UsbLink[];
  /** Router: its fixed position (sent as its telemetry's location), or null. */
  location?: { lat: number; lon: number } | null;
  /** Router: the SD card or USB drive holding SegAP's storage ("" or absent: found under /mnt by itself). */
  tailscaleStorage?: string;
  /** ESP32 devices (read it with readEsp32). */
  esp32?: Esp32Config;
  [key: string]: unknown;
}

/** Router: the bands a config runs on (segapd's EffectiveBands). */
export function effectiveBands(c: Pick<HotspotSettings, "bands" | "band5">): string[] {
  if (Array.isArray(c.bands)) return c.bands;
  return c.band5 ? ["5g"] : ["2g"];
}

/** Router: the uplink names a network may pick ("usb:<id>" for a USB link that is an internet source). */
export function usbUplinks(c: PhoneConfig): { value: string; label: string }[] {
  return c.usbLinks.filter((l) => l.mode !== "PHONE_ROUTER" && l.internetSource).map((l) => ({ value: `usb:${l.id}`, label: `${linkLabel(l)} (USB)` }));
}

export const CHANNELS_24GHZ = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
/** Non-DFS 5 GHz channels (DFS channels make the hotspot wait for radar checks or move). */
export const CHANNELS_5GHZ = [36, 40, 44, 48, 149, 153, 157, 161, 165];
/** Transmit power limits offered (dBm); 0 = no limit. */
export const TX_POWERS = [17, 14, 11, 8, 5];
export const MAX_GROUPS = 8;
export const MAX_CLIENTS = 10;
export const MAX_USB_LINKS = 4;
export const MAGIC_DNS = "100.100.100.100";

/**
 * Third octets of the 192.168.x.0/24 subnets HaLowRouter uses for its own networks by default (Ethernet LAN 110,
 * Wi-Fi AP 4, HaLow 150, USB LAN 170..249): SegAP's own subnets stay out of them.
 */
export const RC32_LAN_OCTETS: ReadonlySet<number> = new Set([4, 110, 150, ...Array.from({ length: 80 }, (_, i) => 170 + i)]);

export const ENGINE_MODES: { value: EngineMode; label: string; description: string }[] = [
  { value: "AUTO", label: "Automatic", description: "Root when available, Shizuku otherwise." },
  { value: "ROOT", label: "Root only", description: "Never fall back to Shizuku." },
  { value: "SHIZUKU", label: "Shizuku only", description: "The phone's own hotspot, even when root is available." },
];

/* ---------------------------------------------------------------- reading (ConfigStore.fromJson defaults) */

function s(o: Record<string, unknown>, k: string, def: string): string {
  const v = o[k];
  return typeof v === "string" ? v : def;
}
function n(o: Record<string, unknown>, k: string, def: number): number {
  const v = o[k];
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : def;
}
function b(o: Record<string, unknown>, k: string, def: boolean): boolean {
  const v = o[k];
  return typeof v === "boolean" ? v : def;
}
function strings(o: Record<string, unknown>, k: string): string[] {
  const v = o[k];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], def: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : def;
}
function objects(o: Record<string, unknown>, k: string): Record<string, unknown>[] {
  const v = o[k];
  return Array.isArray(v) ? v.filter(isObj) : [];
}

function readSettings(o: Record<string, unknown>): HotspotSettings {
  const engine = o["engineMode"];
  const settings: HotspotSettings = {
    ssid: s(o, "ssid", ""),
    channel: n(o, "channel", 6),
    hidden: b(o, "hidden", false),
    maxClients: n(o, "maxClients", 10),
    bssid: s(o, "bssid", ""),
    iface: s(o, "iface", "swlan0"),
    wifiMode: oneOf(o["wifiMode"], ["KEEP", "OFF"] as const, "KEEP"),
    strictIsolation: b(o, "strictIsolation", true),
    band5: b(o, "band5", false),
    channel5: n(o, "channel5", 0),
    txPower: n(o, "txPower", 0),
    bandwidth40: b(o, "bandwidth40", false),
    macMode: oneOf(o["macMode"], ["RANDOM", "HARDWARE"] as const, "RANDOM"),
  };
  if (engine === "AUTO" || engine === "ROOT" || engine === "SHIZUKU") settings.engineMode = engine;
  // router fields, only when present with their type (otherwise the raw value stays, for the checks to name)
  if (Array.isArray(o["bands"])) settings.bands = strings(o, "bands");
  if (typeof o["width5"] === "number") settings.width5 = n(o, "width5", 0);
  if (o["keepWidth24"] === true) settings.keepWidth24 = true;
  return settings;
}

export function readGroup(g: Record<string, unknown>): PhoneGroup {
  const router: Partial<PhoneGroup> = {};
  if (typeof g["uplink"] === "string") router.uplink = g["uplink"];
  if (typeof g["uplinkStrict"] === "boolean") router.uplinkStrict = g["uplinkStrict"];
  if (typeof g["uplinkLan"] === "boolean") router.uplinkLan = g["uplinkLan"];
  if (Array.isArray(g["on"])) router.on = strings(g, "on");
  if (typeof g["ssid"] === "string") router.ssid = g["ssid"];
  return {
    ...g,
    id: s(g, "id", ""),
    name: s(g, "name", ""),
    password: s(g, "password", ""),
    gateway: s(g, "gateway", ""),
    prefix: n(g, "prefix", 24),
    dhcpStart: s(g, "dhcpStart", ""),
    dhcpEnd: s(g, "dhcpEnd", ""),
    leaseHours: n(g, "leaseHours", 12),
    internet: b(g, "internet", true),
    devicesSeeEachOther: b(g, "devicesSeeEachOther", true),
    dns1: s(g, "dns1", "1.1.1.1"),
    dns2: s(g, "dns2", ""),
    tailscale: b(g, "tailscale", false),
    canReach: strings(g, "canReach"),
    exitNodeIp: s(g, "exitNodeIp", ""),
    exitNodeName: s(g, "exitNodeName", ""),
    shareSubnet: b(g, "shareSubnet", false),
    enabled: b(g, "enabled", true),
    ...router,
  };
}

export function readUsbLink(l: Record<string, unknown>): UsbLink {
  const id = s(l, "id", "").trim();
  return {
    ...l,
    id,
    name: s(l, "name", id),
    serial: s(l, "serial", ""),
    mode: oneOf(l["mode"], ["PHONE_ROUTER", "RC32_ROUTER"] as const, "RC32_ROUTER"),
    enabled: b(l, "enabled", true),
    gateway: s(l, "gateway", ""),
    prefix: n(l, "prefix", 24),
    peerIp: s(l, "peerIp", ""),
    dns1: s(l, "dns1", "1.1.1.1"),
    dns2: s(l, "dns2", "8.8.8.8"),
    internet: b(l, "internet", true),
    tailscale: b(l, "tailscale", false),
    canReach: strings(l, "canReach").filter((x) => x.trim() !== ""),
    remoteSubnets: strings(l, "remoteSubnets").filter((x) => x.trim() !== ""),
    internetSource: b(l, "internetSource", false),
    otherAppsMayReach: b(l, "otherAppsMayReach", false),
  };
}

/** The config as the app reads it: every known field present, with the app's defaults. */
export function readPhoneConfig(raw: Record<string, unknown>): PhoneConfig {
  return {
    ...raw,
    ...readSettings(raw),
    groups: objects(raw, "groups").map(readGroup),
    staticLeases: objects(raw, "staticLeases").map((l) => ({
      ...l,
      mac: s(l, "mac", ""),
      groupId: s(l, "groupId", ""),
      ip: s(l, "ip", ""),
      label: s(l, "label", ""),
    })),
    blockedMacs: strings(raw, "blockedMacs"),
    profiles: objects(raw, "profiles").map((p) => ({
      ...p,
      ...readSettings(p),
      id: s(p, "id", ""),
      name: s(p, "name", ""),
    })),
    activeProfile: s(raw, "activeProfile", ""),
    // A bad link must never cost the whole config: entries without an id are dropped, as the app does.
    usbLinks: objects(raw, "usbLinks").map(readUsbLink).filter((l) => l.id !== ""),
  };
}

/* ---------------------------------------------------------------- secrets */

export function isMasked(v: unknown): boolean {
  return v === SECRET_MASK;
}

/* ---------------------------------------------------------------- profiles (Models.kt, HotspotController) */

const SETTING_KEYS: (keyof HotspotSettings)[] = [
  "ssid", "channel", "hidden", "maxClients", "bssid", "iface", "wifiMode", "strictIsolation", "band5", "channel5",
  "txPower", "bandwidth40", "macMode", "engineMode", "bands", "width5", "keepWidth24",
];
/** Settings a profile holds only when they are set (left out otherwise, as the app and segapd write them). */
const OPTIONAL_KEYS = ["engineMode", "bands", "width5", "keepWidth24"] as const;

function settingsOf(src: HotspotSettings): HotspotSettings {
  const out = {} as Record<string, unknown>;
  for (const k of SETTING_KEYS) if (src[k] !== undefined) out[k] = src[k];
  return out as unknown as HotspotSettings;
}

/** The current hotspot settings as profile `id` / `name`. */
export function asProfile(c: PhoneConfig, id: string, name: string, base?: HotspotProfile): HotspotProfile {
  const p: HotspotProfile = { ...(base ?? {}), id, name, ...settingsOf(c) };
  for (const k of OPTIONAL_KEYS) if (c[k] === undefined) delete p[k];
  return p;
}

/** The config with `p`'s hotspot settings in effect and `p` as the profile in use. */
export function withSettingsOf(c: PhoneConfig, p: HotspotProfile): PhoneConfig {
  const next: PhoneConfig = { ...c, ...settingsOf(p), activeProfile: p.id };
  for (const k of OPTIONAL_KEYS) if (p[k] === undefined) delete next[k];
  return next;
}

/**
 * The profile list made consistent, as the app does on every save: at least one profile ("Default" for a config
 * from before profiles), a valid profile in use, and that profile holding the current hotspot settings.
 */
export function syncedProfiles(c: PhoneConfig): PhoneConfig {
  if (c.profiles.length === 0) return { ...c, profiles: [asProfile(c, "p1", "Default")], activeProfile: "p1" };
  const active = c.profiles.find((p) => p.id === c.activeProfile) ?? c.profiles[0]!;
  return {
    ...c,
    profiles: c.profiles.map((p) => (p.id === active.id ? asProfile(c, p.id, p.name, p) : p)),
    activeProfile: active.id,
  };
}

export function nextProfileId(c: PhoneConfig): string {
  let i = c.profiles.length + 1;
  while (c.profiles.some((p) => p.id === `p${i}`)) i++;
  return `p${i}`;
}

/** Saves an edited profile; the profile in use also becomes the hotspot settings in effect. */
export function saveProfile(c: PhoneConfig, p: HotspotProfile): PhoneConfig {
  const synced = syncedProfiles(c);
  const profiles = synced.profiles.map((x) => (x.id === p.id ? p : x));
  const next = { ...synced, profiles };
  return synced.activeProfile === p.id ? withSettingsOf(next, p) : next;
}

export function addProfile(c: PhoneConfig, name: string, fromId: string): { config: PhoneConfig; id: string } {
  const synced = syncedProfiles(c);
  const source = synced.profiles.find((p) => p.id === fromId) ?? synced.profiles[0]!;
  const id = nextProfileId(synced);
  return { config: { ...synced, profiles: [...synced.profiles, { ...source, id, name: name.trim() }] }, id };
}

export function deleteProfile(c: PhoneConfig, id: string): PhoneConfig {
  if (c.activeProfile === id) return c;
  return { ...c, profiles: c.profiles.filter((p) => p.id !== id) };
}

/* ---------------------------------------------------------------- networks and links (UsbOps, Models.kt) */

function idTaken(c: PhoneConfig, id: string): boolean {
  return c.groups.some((g) => g.id === id) || c.usbLinks.some((l) => l.id === id);
}

export function nextGroupId(c: PhoneConfig): string {
  let i = c.groups.length + 1;
  while (idTaken(c, `g${i}`)) i++;
  return `g${i}`;
}

export function nextUsbLinkId(c: PhoneConfig): string {
  // not the id of a link that is gone while something is still named after it: a radio, an uplink or access, which the new board would inherit
  const named = (id: string): boolean => {
    const esp32 = isObj(c.esp32) ? c.esp32 : {};
    const mine = (x: unknown) => typeof x === "string" && (x === id || parseCarrier(x)?.linkId === id || uplinkName(x) === `usb:${id}`);
    return [...c.groups, ...c.usbLinks].some((x) => x.canReach.some(mine)) || c.groups.some((g) => mine(g.uplink) || (g.on ?? []).some(mine))
      || c.profiles.some((p) => isObj(p.radios) && Object.keys(p.radios).some(mine))
      || (Array.isArray(esp32.uplinks) && esp32.uplinks.some(mine)) || (isObj(esp32.uplinkCheck) && Object.keys(esp32.uplinkCheck).some(mine));
  };
  let i = c.usbLinks.length + 1;
  while (idTaken(c, `u${i}`) || named(`u${i}`)) i++;
  return `u${i}`;
}

function usbSubnets(c: PhoneConfig): [number, number][] {
  const out: [number, number][] = [];
  for (const l of c.usbLinks) {
    const gw = parseIpv4(l.gateway);
    if (gw !== null && l.prefix >= 0 && l.prefix <= 32) out.push([gw, l.prefix]);
    for (const r of l.remoteSubnets) {
      const cidr = parseCidr(r);
      if (cidr) out.push(cidr);
    }
  }
  return out;
}

/**
 * A new network's subnet: with the address plan (`addressing` in the configuration), the lowest /24 of the
 * device's block that no network, USB link or board's subnet uses (as the server and the device pick it);
 * otherwise, or with the block full, the next free 192.168.N.0/24 that clashes with nothing (and not an RC32
 * default subnet). Its first three octets.
 */
export function newGroupBase(c: PhoneConfig): string {
  const block = addressingBlock(c);
  const planned = block ? nextFreeSubnet(c, block) : null;
  if (planned) return planned.replace(/\.0\/24$/, "");
  const used = new Set(c.groups.map((g) => parseIpv4(g.gateway)).filter((x): x is number => x !== null).map((x) => (x >>> 8) & 255));
  const links = usbSubnets(c);
  const free = (third: number) =>
    !used.has(third) &&
    !RC32_LAN_OCTETS.has(third) &&
    links.every(([a, p]) => !overlaps(parseIpv4(`192.168.${third}.0`)!, 24, a, p));
  const tens = Array.from({ length: 25 }, (_, i) => 10 + i * 10);
  const any = Array.from({ length: 254 }, (_, i) => i + 1);
  return `192.168.${tens.find(free) ?? any.find(free) ?? 1}`;
}

/** The config with [subnets], which a new network must stay out of, as if they were behind a USB link. */
function withTaken(c: PhoneConfig, subnets: readonly string[]): PhoneConfig {
  return subnets.length === 0 ? c : { ...c, usbLinks: [...c.usbLinks, { ...readUsbLink({}), remoteSubnets: [...subnets] }] };
}

/**
 * A new network in a free /24 (newGroupBase): gateway .1, DHCP .100-.200. [taken]: subnets the device itself is in (its
 * home network), as "a.b.c.d/p".
 */
export function suggestNewGroup(c: PhoneConfig, name: string, taken: readonly string[] = []): PhoneGroup {
  const base = newGroupBase(withTaken(c, taken));
  return {
    id: nextGroupId(c),
    name,
    password: generatePassword(),
    gateway: `${base}.1`,
    prefix: 24,
    dhcpStart: `${base}.100`,
    dhcpEnd: `${base}.200`,
    leaseHours: 12,
    internet: true,
    devicesSeeEachOther: true,
    dns1: "1.1.1.1",
    dns2: "8.8.8.8",
    tailscale: false,
    canReach: [],
    exitNodeIp: "",
    exitNodeName: "",
    shareSubnet: false,
    enabled: true,
  };
}

/** A new USB link for the RC32 with `serial`, addressing pre-filled in the first free 10.48.K.0/24. */
export function suggestUsbLink(c: PhoneConfig, serial: string, name: string, mode: UsbLinkMode = "RC32_ROUTER"): UsbLink {
  const taken: [number, number][] = [
    ...c.groups.map((g) => [parseIpv4(g.gateway), g.prefix] as const).filter((x): x is [number, number] => x[0] !== null),
    ...usbSubnets(c),
  ];
  // from the board's serial number on, as the ESP32 firmware does it (number_links): two devices that share a board each with the tailnet
  // need different addresses for them
  const first = parseInt((normalizeSerial(serial) ?? "").slice(-2), 16) || 0;
  const at = (i: number) => ((first + i + 253) % 254) + 1;
  let k = at(0);
  for (let i = 0; i < 254; i++) {
    if (taken.every(([a, p]) => !overlaps(parseIpv4(`10.48.${at(i)}.0`)!, 24, a, p))) {
      k = at(i);
      break;
    }
  }
  return {
    id: nextUsbLinkId(c),
    name,
    serial: normalizeSerial(serial) ?? serial.trim().toUpperCase(),
    mode,
    enabled: true,
    gateway: `10.48.${k}.1`,
    prefix: 24,
    peerIp: `10.48.${k}.2`,
    dns1: "1.1.1.1",
    dns2: "8.8.8.8",
    internet: true,
    tailscale: false,
    canReach: [],
    remoteSubnets: [],
    internetSource: false,
    otherAppsMayReach: false,
  };
}

/** Without network `id`: its fixed IPs go, and so does access to it from other networks and links. */
export function withoutGroup(c: PhoneConfig, id: string): PhoneConfig {
  return {
    ...c,
    groups: c.groups.filter((g) => g.id !== id).map((g) => ({ ...g, canReach: g.canReach.filter((x) => x !== id) })),
    staticLeases: c.staticLeases.filter((l) => l.groupId !== id),
    usbLinks: c.usbLinks.map((l) => ({ ...l, canReach: l.canReach.filter((x) => x !== id) })),
  };
}

/**
 * Without USB link `id`: networks and other links lose their access to it. On an ESP32 device also everything that is named
 * after it: the networks' radios, a network's uplink, the profiles' radios and the uplinks (none left: "usb", the boards).
 */
export function withoutLink(c: PhoneConfig, id: string): PhoneConfig {
  const mine = (x: string) => parseCarrier(x)?.linkId === id;
  const up = (x: string) => uplinkName(x) === `usb:${id}`;
  const next: PhoneConfig = {
    ...c,
    usbLinks: c.usbLinks.filter((l) => l.id !== id).map((l) => ({ ...l, canReach: l.canReach.filter((x) => x !== id) })),
    groups: c.groups.map((g) => ({
      ...g, canReach: g.canReach.filter((x) => x !== id), ...(g.on ? { on: g.on.filter((x) => !mine(x)) } : {}),
      ...(g.uplink !== undefined && up(g.uplink) ? { uplink: "auto" } : {}),
    })),
    profiles: c.profiles.map((p) => (isObj(p.radios) ? { ...p, radios: Object.fromEntries(Object.entries(p.radios).filter(([x]) => !mine(x))) } : p)),
  };
  if (!isObj(c.esp32)) return next;
  const esp32 = { ...c.esp32 };
  if (Array.isArray(esp32.uplinks) && esp32.uplinks.some(up)) {
    const left = esp32.uplinks.filter((x) => !up(x));
    esp32.uplinks = left.length ? left : ["usb"];
  }
  if (isObj(esp32.uplinkCheck)) esp32.uplinkCheck = Object.fromEntries(Object.entries(esp32.uplinkCheck).filter(([x]) => !up(x)));
  return { ...next, esp32 };
}

/** Keeps the DHCP range inside the subnet when the gateway or prefix changes (GroupEditScreen.syncRange). */
export function syncDhcpRange(gateway: string, prefix: number, dhcpStart: string, dhcpEnd: string): { dhcpStart: string; dhcpEnd: string } {
  const g = parseIpv4(gateway);
  if (g === null || !(prefix >= 16 && prefix <= 30)) return { dhcpStart, dhcpEnd };
  const st = parseIpv4(dhcpStart);
  const en = parseIpv4(dhcpEnd);
  if (st !== null && en !== null && inSubnet(st, g, prefix) && inSubnet(en, g, prefix) && !(g >= st && g <= en)) {
    return { dhcpStart, dhcpEnd };
  }
  const net = networkOf(g, prefix);
  const bc = broadcastOf(g, prefix);
  const size = bc - net - 1;
  let [start, end] = size >= 200 ? [net + 100, Math.min(net + 200, bc - 1)] : [net + 2, bc - 1];
  if (g >= start && g <= end) start = g + 1 <= end ? g + 1 : start;
  return { dhcpStart: formatIpv4(start), dhcpEnd: formatIpv4(end) };
}

/** Name of network or USB link `id` (canReach lists either). */
export function networkName(c: PhoneConfig, id: string): string | null {
  return c.groups.find((g) => g.id === id)?.name ?? c.usbLinks.find((l) => l.id === id)?.name ?? null;
}

export function linkLabel(l: UsbLink): string {
  return l.name.trim() !== "" ? l.name : l.id;
}

export function linkCidr(l: UsbLink): string {
  return l.prefix >= 0 && l.prefix <= 32 ? networkCidr(l.gateway, l.prefix) : "";
}

/* ---------------------------------------------------------------- validation (Validation.kt) */

const ID_RE = /^[a-z0-9]{1,16}$/;
const TAILNET = parseIpv4("100.64.0.0")!;

export function validateSsid(ssid: string): string | null {
  if (ssid === "") return "Network name is empty";
  if (new TextEncoder().encode(ssid).length > 32) return "Network name is longer than 32 bytes";
  return null;
}

export function ssidBytes(ssid: string): number {
  return new TextEncoder().encode(ssid).length;
}

/** Wi-Fi password rules; a masked (unchanged) secret is not checked. */
export function validatePassword(pw: string): string | null {
  if (isMasked(pw)) return null;
  if (pw.length < 8) return "Password must be at least 8 characters";
  if (pw.length > 63) return "Password must be at most 63 characters";
  for (const ch of pw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code > 126) return "Use plain ASCII characters only";
  }
  if (pw.startsWith(" ") || pw.endsWith(" ")) return "Password can't start or end with a space";
  return null;
}

export function validateProfileName(name: string, others: string[]): string | null {
  if (name.trim() === "") return "Give the profile a name";
  if (name.trim().length > 30) return "At most 30 characters";
  if (others.some((o) => o.toLowerCase() === name.trim().toLowerCase())) return "There is already a profile with that name";
  return null;
}

/** The phone's own address and prefix on a subnet it serves (a network, or a "phone is the router" link). */
function gatewayProblems(gateway: string, prefix: number): string[] {
  const errors: string[] = [];
  if (!(prefix >= 16 && prefix <= 30)) errors.push("Prefix must be between /16 and /30");
  const gw = parseIpv4(gateway);
  if (gw === null) return [...errors, "Gateway is not a valid IPv4 address"];
  if (!isPrivate(gw)) errors.push("Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)");
  const p = Math.min(32, Math.max(0, prefix));
  if (gw === networkOf(gw, p) || gw === broadcastOf(gw, p)) errors.push("Gateway can't be the network or broadcast address");
  return errors;
}

/** Field-level problems of one network (empty = valid). */
export function validateGroup(g: PhoneGroup): string[] {
  const errors: string[] = [];
  if (g.name.trim() === "") errors.push("Name is empty");
  const pw = validatePassword(g.password);
  if (pw) errors.push(pw);
  errors.push(...gatewayProblems(g.gateway, g.prefix));
  const gw = parseIpv4(g.gateway);
  if (gw === null) return errors;
  const net = networkOf(gw, g.prefix);
  const bc = broadcastOf(gw, g.prefix);
  const ds = parseIpv4(g.dhcpStart);
  const de = parseIpv4(g.dhcpEnd);
  if (ds === null || de === null) errors.push("DHCP range is not valid");
  else if (!inSubnet(ds, gw, g.prefix) || !inSubnet(de, gw, g.prefix)) errors.push(`DHCP range must be inside ${networkCidr(g.gateway, g.prefix)}`);
  else if (ds > de) errors.push("DHCP start must be before DHCP end");
  else if (ds === net || de === bc) errors.push("DHCP range can't include the network or broadcast address");
  else if (gw >= ds && gw <= de) errors.push("Gateway must be outside the DHCP range");
  if (!(g.leaseHours >= 1 && g.leaseHours <= 168)) errors.push("Lease time must be 1-168 hours");
  if (!isValidIpv4(g.dns1)) errors.push("DNS 1 is not a valid IPv4 address");
  if (g.dns2.trim() !== "" && !isValidIpv4(g.dns2)) errors.push("DNS 2 is not a valid IPv4 address");
  if (g.exitNodeIp.trim() !== "") {
    const ip = parseIpv4(g.exitNodeIp);
    if (ip === null || !inSubnet(ip, TAILNET, 10)) errors.push("Exit node must be a Tailscale address (100.64.0.0/10)");
    if (!g.internet) errors.push("An exit node needs Internet access turned on");
    for (const d of [g.dns1, g.dns2].filter((x) => x.trim() !== "")) {
      const a = parseIpv4(d);
      if (a !== null && !isPublic(a)) errors.push(`With an exit node, use public DNS servers (like 1.1.1.1): ${d} wouldn't go through it`);
    }
  }
  return errors;
}

/**
 * `iface` for a plugged-in USB Wi-Fi adapter: "usb" (any) or "usb:<its MAC, lower case>". The others: "swlan0" (the
 * built-in Wi-Fi) and "wlan0" (the phone's own Wi-Fi interface, with its Wi-Fi off).
 */
export function isUsbIface(iface: string): boolean {
  return /^usb(:[0-9a-f]{2}(:[0-9a-f]{2}){5})?$/.test(iface);
}

/**
 * Whole-config check (Validation.config): human-readable problems, empty = OK. [router]: segapd's version, without
 * the Android-only checks (BSSID, radio interface, wlan0).
 */
export function validateConfig(c: PhoneConfig, router = false): string[] {
  const errors: string[] = [];
  const ss = validateSsid(c.ssid);
  if (ss) errors.push(ss);
  // 0: automatic
  if (c.channel !== 0 && !CHANNELS_24GHZ.includes(c.channel)) errors.push("Channel must be 1-13");
  if (c.channel5 !== 0 && !CHANNELS_5GHZ.includes(c.channel5)) errors.push(`5 GHz channel ${c.channel5} isn't supported`);
  if (c.txPower !== 0 && !TX_POWERS.includes(c.txPower)) errors.push(`Transmit power ${c.txPower} dBm isn't one of the choices`);
  if (!(c.maxClients >= 1 && c.maxClients <= MAX_CLIENTS)) errors.push(`Max devices must be 1-${MAX_CLIENTS}`);
  if (!router) {
    if (normalizeMac(c.bssid) === null) errors.push("Invalid BSSID");
    if (c.iface !== "swlan0" && c.iface !== "wlan0" && !isUsbIface(c.iface)) errors.push(`Unknown radio interface ${c.iface}`);
    if (c.iface === "wlan0" && c.wifiMode !== "OFF") errors.push("Using wlan0 requires turning the phone's Wi-Fi off");
  }
  if (c.groups.length === 0) errors.push("Add at least one network");
  if (c.groups.length > MAX_GROUPS) errors.push(`At most ${MAX_GROUPS} networks`);

  for (const g of c.groups) for (const e of validateGroup(g)) errors.push(`${g.name}: ${e}`);
  for (const g of c.groups) {
    for (const id of g.canReach) {
      if (id === g.id || (!c.groups.some((x) => x.id === id) && !c.usbLinks.some((l) => l.id === id))) {
        errors.push(`${g.name}: allowed to reach a network that no longer exists`);
      }
    }
  }
  const ids = new Map<string, number>();
  for (const g of c.groups) ids.set(g.id, (ids.get(g.id) ?? 0) + 1);
  for (const [id, count] of ids) if (count > 1) errors.push(`Duplicate network id ${id}`);
  for (const g of c.groups) if (!ID_RE.test(g.id)) errors.push(`${g.name}: bad internal id`);
  const byPw = new Map<string, PhoneGroup[]>();
  for (const g of c.groups) {
    if (isMasked(g.password)) continue; // unchanged secrets: the phone checks them
    byPw.set(g.password, [...(byPw.get(g.password) ?? []), g]);
  }
  for (const dup of byPw.values()) {
    if (dup.length > 1) errors.push(`${dup.map((g) => g.name).join(" & ")} use the same password - each network needs its own`);
  }
  for (let i = 0; i < c.groups.length; i++) {
    for (let j = i + 1; j < c.groups.length; j++) {
      const a = c.groups[i]!;
      const bb = c.groups[j]!;
      const ga = parseIpv4(a.gateway);
      const gb = parseIpv4(bb.gateway);
      if (ga === null || gb === null) continue;
      if (overlaps(ga, a.prefix, gb, bb.prefix)) errors.push(`${a.name} and ${bb.name} have overlapping subnets`);
    }
  }

  for (const l of c.staticLeases) {
    const g = c.groups.find((x) => x.id === l.groupId);
    const ip = parseIpv4(l.ip);
    if (normalizeMac(l.mac) === null) errors.push(`Fixed IP: '${l.mac}' is not a MAC address`);
    else if (!g && c.usbLinks.some((x) => x.id === l.groupId)) errors.push(`Fixed IP for ${l.mac}: fixed IPs are only for Wi-Fi networks`);
    else if (!g) errors.push(`Fixed IP for ${l.mac}: its network no longer exists`);
    else if (ip === null) errors.push(`Fixed IP for ${l.mac}: '${l.ip}' is not valid`);
    else if (!inSubnet(ip, parseIpv4(g.gateway) ?? 0, g.prefix)) errors.push(`Fixed IP ${l.ip} is outside ${g.name} (${networkCidr(g.gateway, g.prefix)})`);
    else if (l.ip === g.gateway) errors.push(`Fixed IP ${l.ip} is the gateway of ${g.name}`);
  }
  const ipCount = new Map<string, number>();
  for (const l of c.staticLeases) ipCount.set(l.ip, (ipCount.get(l.ip) ?? 0) + 1);
  for (const [ip, count] of ipCount) if (count > 1) errors.push(`Fixed IP ${ip} is used twice`);
  const macCount = new Map<string, number>();
  for (const l of c.staticLeases) {
    const m = normalizeMac(l.mac);
    if (m) macCount.set(m, (macCount.get(m) ?? 0) + 1);
  }
  for (const [m, count] of macCount) if (count > 1) errors.push(`Device ${m} has more than one fixed IP`);
  for (const m of c.blockedMacs) if (normalizeMac(m) === null) errors.push(`Blocked device '${m}' is not a MAC address`);
  return errors;
}

/** A network behind an RC32: a private subnet, /16../30, written as its network address. */
export function validateRemoteSubnet(text: string): string | null {
  const cidr = parseCidr(text);
  if (!cidr) return `network behind the RC32 '${text}' is not a subnet (like 192.168.150.0/24)`;
  const [ip, p] = cidr;
  if (!(p >= 16 && p <= 30)) return `network behind the RC32 ${text}: prefix must be between /16 and /30`;
  if (!isPrivate(ip)) return `network behind the RC32 ${text} must be private (10.x, 172.16-31.x, 192.168.x)`;
  if (networkOf(ip, p) !== ip) return `network behind the RC32 ${text}: use its network address (${formatIpv4(networkOf(ip, p))}/${p})`;
  return null;
}

function rc32Default(net: number, prefix: number): boolean {
  for (const o of RC32_LAN_OCTETS) if (overlaps(net, prefix, parseIpv4(`192.168.${o}.0`)!, 24)) return true;
  return false;
}

/** USB link problems (Validation.usbLinks): each starts with "<link name>: ". */
export function validateUsbLinks(c: PhoneConfig): string[] {
  const errors: string[] = [];
  const links = c.usbLinks;
  if (links.length > MAX_USB_LINKS) errors.push(`At most ${MAX_USB_LINKS} USB links`);
  const allIds = [...c.groups.map((g) => g.id), ...links.map((l) => l.id)];
  interface Net { link: number; text: string; ip: number; prefix: number }
  const groupNets: Net[] = c.groups.flatMap((g) => {
    const ip = parseIpv4(g.gateway);
    return ip === null ? [] : [{ link: -1, text: g.name, ip, prefix: g.prefix }];
  });
  const phoneNets: Net[] = links.flatMap((l, i) => {
    if (l.mode !== "PHONE_ROUTER" || !(l.prefix >= 16 && l.prefix <= 30)) return [];
    const ip = parseIpv4(l.gateway);
    return ip === null ? [] : [{ link: i, text: linkCidr(l), ip, prefix: l.prefix }];
  });
  const remotes: Net[] = links.flatMap((l, i) =>
    [...new Set(l.remoteSubnets.filter((r) => validateRemoteSubnet(r) === null))].map((r) => {
      const [ip, prefix] = parseCidr(r)!;
      return { link: i, text: r.trim(), ip, prefix };
    }),
  );
  const ov = (a: Net, bb: Net) => overlaps(a.ip, a.prefix, bb.ip, bb.prefix);

  links.forEach((l, i) => {
    const name = linkLabel(l);
    const err = (msg: string) => errors.push(`${name}: ${msg}`);
    if (l.name.trim() === "") err("Name is empty");
    if (!ID_RE.test(l.id)) err("bad internal id");
    if (allIds.filter((x) => x === l.id).length > 1 && links.findIndex((x) => x.id === l.id) === i) err(`internal id ${l.id} is used twice`);
    if (!/^[0-9A-F]{12}$/.test(l.serial)) err(`'${l.serial}' is not an RC32 serial number (12 hex digits)`);
    for (const other of links.slice(i + 1)) {
      if (other.serial === l.serial) err(`is the same RC32 as ${linkLabel(other)} - each RC32 has one USB link`);
    }
    for (const id of l.canReach) if (id === l.id || !allIds.includes(id)) err("allowed to reach a network that no longer exists");
    const seen = new Map<string, number>();
    for (const r of l.remoteSubnets) seen.set(r.trim(), (seen.get(r.trim()) ?? 0) + 1);
    for (const [r, count] of seen) if (count > 1) err(`network behind the RC32 ${r} is listed twice`);
    for (const r of l.remoteSubnets) {
      const p = validateRemoteSubnet(r);
      if (p) err(p);
    }
    for (const r of remotes.filter((x) => x.link === i)) {
      for (const g of groupNets.filter((x) => ov(r, x))) err(`network behind the RC32 ${r.text} overlaps ${g.text}`);
      for (const p of phoneNets.filter((x) => ov(r, x))) {
        err(`network behind the RC32 ${r.text} overlaps ${p.link === i ? "the link's own subnet" : linkLabel(links[p.link]!)}`);
      }
      for (const o of remotes.filter((x) => x.link > i && ov(r, x))) {
        err(`network behind the RC32 ${r.text} overlaps ${o.text} behind ${linkLabel(links[o.link]!)}`);
      }
    }
    if (l.mode !== "PHONE_ROUTER") return;

    for (const e of gatewayProblems(l.gateway, l.prefix)) err(e);
    const gw = parseIpv4(l.gateway);
    const peer = parseIpv4(l.peerIp);
    if (peer === null) err("RC32 address is not a valid IPv4 address");
    if (gw !== null && peer !== null && l.prefix >= 16 && l.prefix <= 30) {
      if (!inSubnet(peer, gw, l.prefix)) err(`RC32 address must be inside ${linkCidr(l)}`);
      else if (peer === gw) err("RC32 address can't be the phone's address (the gateway)");
      else if (peer === networkOf(gw, l.prefix) || peer === broadcastOf(gw, l.prefix)) err("RC32 address can't be the network or broadcast address");
    }
    if (l.dns1.trim() !== "" && !isValidIpv4(l.dns1)) err("DNS 1 is not a valid IPv4 address");
    if (l.dns2.trim() !== "" && !isValidIpv4(l.dns2)) err("DNS 2 is not a valid IPv4 address");
    const own = phoneNets.find((x) => x.link === i);
    if (!own) return;
    for (const g of groupNets.filter((x) => ov(own, x))) err(`subnet ${own.text} overlaps ${g.text}`);
    for (const p of phoneNets.filter((x) => x.link > i && ov(own, x))) err(`subnet ${own.text} overlaps ${linkLabel(links[p.link]!)}`);
    if (rc32Default(own.ip, own.prefix)) {
      err(`${linkCidr(l)} is in a range RC32 boards use for their own networks (192.168.4, 110, 150 and 170-249) - pick another subnet`);
    }
  });
  return errors;
}

/** Not errors: a network in 192.168.170-249.x while an RC32 gives the phone its address (Validation.usbWarnings). */
export function usbWarnings(c: PhoneConfig): string[] {
  if (!c.usbLinks.some((l) => l.enabled && l.mode !== "PHONE_ROUTER")) return [];
  return c.groups
    .filter((g) => {
      const gw = parseIpv4(g.gateway);
      if (gw === null) return false;
      for (let o = 170; o <= 249; o++) if (overlaps(gw, Math.min(32, Math.max(0, g.prefix)), parseIpv4(`192.168.${o}.0`)!, 24)) return true;
      return false;
    })
    .map(
      (g) =>
        `${g.name}: ${networkCidr(g.gateway, g.prefix)} is in the range RC32 boards pick their USB network from (192.168.170-249.x) - if an RC32 picks the same one, its USB link can't work`,
    );
}

/* ---------------------------------------------------------------- router fields (segapd's validateRouter) */

const UPLINK_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/;
const STORAGE_RE = /^\/[A-Za-z0-9._/-]{1,200}$/;
const SYSTEM_ROOTS = ["/etc", "/tmp", "/var", "/proc", "/sys", "/dev", "/overlay", "/rom", "/usr", "/bin", "/sbin", "/lib", "/www", "/root"];

/** A network's uplink choice (segapd's rules): null when fine. */
export function uplinkProblem(c: PhoneConfig, g: Pick<PhoneGroup, "name" | "uplink">): string | null {
  const u = g.uplink;
  if (u === undefined || u === "" || u === "auto") return null;
  // an ESP32 device also writes "usb.<id>"; on OpenWrt that can be an interface
  if (u.startsWith("usb:") || (u.startsWith("usb.") && c.usbLinks.some((x) => x.id === u.slice(4)))) {
    const id = u.slice(4);
    const l = c.usbLinks.find((x) => x.id === id);
    if (!l) return `${g.name}: the uplink USB link ${id} doesn't exist`;
    if (l.mode === "PHONE_ROUTER" || !l.internetSource) {
      return `${g.name}: the USB link ${linkLabel(l)} is not an internet source (the board must be the router, with "Internet source" on)`;
    }
    return null;
  }
  if (!UPLINK_RE.test(u)) return `${g.name}: uplink '${u}' is not an interface name`;
  if (u === "lan" || u === "loopback" || u.startsWith("segap")) return `${g.name}: ${u} can't be an uplink`;
  return null;
}

/** "tailscaleStorage": an absolute path of plain characters, not the router's flash or memory; null when fine. */
export function storageProblem(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return "Tailscale storage must be a folder path such as /mnt/sda1";
  const s = v.trim();
  if (s === "") return null;
  const p = s.replace(/\/+$/, "");
  if (!STORAGE_RE.test(s) || p.includes("/..") || p.includes("/./") || p.includes("//")) {
    return "Tailscale storage must be an absolute folder path of letters, digits and . _ - / (such as /mnt/sda1)";
  }
  if (p === "" || SYSTEM_ROOTS.some((r) => p === r || p.startsWith(`${r}/`))) {
    return "Tailscale storage must be an SD card or USB drive (such as /mnt/sda1), not the router's own flash or memory";
  }
  return null;
}

/**
 * The router fields and what a router can't express (segapd's validateRouter); the config as read (raw types kept).
 * [esp32]: an ESP32 device's, whose bands, width and uplinks esp32Problems checks.
 */
export function validateRouterConfig(c: PhoneConfig, esp32 = false): string[] {
  const errors: string[] = [];
  const bands = c["bands"] as unknown;
  if (bands !== undefined && !Array.isArray(bands)) errors.push('Bands must be a list such as ["2g","5g"]');
  const width = c["width5"] as unknown;
  if (width !== undefined && typeof width !== "number") errors.push("5 GHz width must be 20, 40 or 80 MHz");
  c.groups.forEach((g) => {
    if (g["uplink"] !== undefined && typeof g["uplink"] !== "string") errors.push('Uplink must be "auto" or an interface name');
    if (g["uplinkStrict"] !== undefined && typeof g["uplinkStrict"] !== "boolean") errors.push("uplinkStrict must be true or false");
    if (g["uplinkLan"] !== undefined && typeof g["uplinkLan"] !== "boolean") errors.push("uplinkLan must be true or false");
  });
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(c.ssid)) errors.push("Network name can't contain control characters");
  if (Array.isArray(bands)) {
    const ok = bands.length > 0 && bands.every((b, i) => (b === "2g" || b === "5g") && bands.indexOf(b) === i);
    if (!ok) errors.push('Bands must be "2g", "5g" or both');
  }
  if (!esp32 && typeof width === "number" && ![20, 40, 80].includes(width)) errors.push("5 GHz width must be 20, 40 or 80 MHz");
  for (const g of esp32 ? [] : c.groups) {
    const p = uplinkProblem(c, g);
    if (p) errors.push(p);
  }
  const s = storageProblem(c["tailscaleStorage"]);
  if (s) errors.push(s);
  const loc = c["location"] as unknown;
  if (loc !== undefined && loc !== null) {
    const o = loc as { lat?: unknown; lon?: unknown };
    const ok = isObj(loc) && typeof o.lat === "number" && typeof o.lon === "number" && o.lat >= -90 && o.lat <= 90 && o.lon >= -180 && o.lon <= 180;
    if (!ok) errors.push("Location must be {lat, lon} in degrees, or null");
  }
  return errors;
}

/**
 * Every problem the device would report for this config (networks, fixed IPs, blocks, USB links); a router's
 * ("openwrt") are segapd's: without the Android-only checks, with the router fields. [esp32]: a device with the cap
 * net.carriers, with what is known about it (esp32FactsOf): its own rules too.
 */
export function allProblems(c: PhoneConfig, platform: "android" | "openwrt" = "android", esp32: Esp32Facts | null = null): string[] {
  if (platform !== "openwrt") return [...validateConfig(c), ...validateUsbLinks(c)];
  const off = c.groups.length > 0 && !c.groups.some((g) => g.enabled) ? ["All networks are switched off - switch one on (Networks tab)"] : [];
  return [...new Set([...off, ...validateConfig(c, true), ...validateUsbLinks(c), ...validateRouterConfig(c, !!esp32),
    ...(esp32 ? esp32Problems(c, esp32) : [])])];
}
