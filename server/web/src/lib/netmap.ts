/*
 * The network map's look, as HaLowRouter 1.8.1's own map draws it (firmware/web/index.html): link types and their
 * colours in light and dark, interface chips (icon and colour by interface, label by role, struck through when the
 * interface is on but not working), the hardware row (battery, GPS, uptime) and the two-line edge labels; plus the
 * groups the topology table filters numbers and times by. Plain data, no React: the Topology page and the map's
 * Topology layer share it.
 */
import type { TopologyEdge, TopologyNode, UnitDetails, UnitInterface } from "@segap/shared";
import { DASH } from "./format";
import { isNoReply, pingLabel } from "./linkQuality";

export type Scheme = "light" | "dark";

export interface NetmapPalette {
  halow: string;
  mesh: string;
  wifi: string;
  eth: string;
  usb: string;
  /** Muted text, the internet's edges, links of an unknown kind. */
  muted: string;
  accent: string;
  /** Background behind accented cards (the phones: the roots of their trees). */
  accentBg: string;
  warn: string;
  bad: string;
}

/** The firmware's colours (cH, cM, cW, cE, cU, mut, acc, acc2, warn, bad). */
export const NETMAP_COLORS: Record<Scheme, NetmapPalette> = {
  light: {
    halow: "#0b6bcb",
    mesh: "#8250df",
    wifi: "#1a7f37",
    eth: "#b26b00",
    usb: "#bf3989",
    muted: "#667085",
    accent: "#0b6bcb",
    accentBg: "#e8f1fb",
    warn: "#b26b00",
    bad: "#c0362c",
  },
  dark: {
    halow: "#4c9be8",
    mesh: "#a371f7",
    wifi: "#3fb950",
    eth: "#e0a443",
    usb: "#db61a2",
    muted: "#8b95a5",
    accent: "#4c9be8",
    accentBg: "#1d2a3a",
    warn: "#e0a443",
    bad: "#f0766a",
  },
};

/* ---------------------------------------------------------------- link types */

export type LinkType = "halow" | "mesh" | "wifi" | "eth" | "usb" | "uplink" | "unknown";

/** An edge's `kind` (or a device's `iface`) as a link type. */
export function linkType(kind: string | null | undefined): LinkType {
  switch ((kind ?? "").trim().toLowerCase()) {
    case "halow":
    case "ah":
      return "halow";
    case "mesh":
      return "mesh";
    case "wifi":
    case "wi-fi":
    case "wlan":
      return "wifi";
    case "eth":
    case "ethernet":
      return "eth";
    case "usb":
      return "usb";
    case "uplink":
    case "internet":
      return "uplink";
    default:
      return "unknown";
  }
}

/** The link types the legend lists, in its order. */
export const LEGEND_TYPES = ["halow", "mesh", "wifi", "eth", "usb"] as const;

const TYPE_LABEL: Record<LinkType, string> = {
  halow: "HaLow",
  mesh: "HaLow mesh",
  wifi: "Wi-Fi 2.4 GHz",
  eth: "Ethernet",
  usb: "USB",
  uplink: "Internet",
  unknown: "router",
};

/**
 * A link type as the map writes it: "HaLow", "HaLow mesh", "Wi-Fi 2.4 GHz", "Ethernet", "USB", "Internet", and
 * "router" for a unit whose parent is not known (or whose phone is offline). A phone's hotspot is not always on
 * 2.4 GHz: [fromPhone] writes "Wi-Fi". A [device] on an interface not known: "unknown".
 */
export function linkTypeLabel(kind: string | null | undefined, fromPhone = false, device = false): string {
  const t = linkType(kind);
  if (t === "wifi" && fromPhone) return "Wi-Fi";
  if (t === "unknown" && device) return "unknown";
  return TYPE_LABEL[t];
}

/** The legend's name of a link type. */
export function legendLabel(t: LinkType): string {
  return t === "wifi" ? "Wi-Fi" : TYPE_LABEL[t];
}

/** A link type's colour (the internet's edges and unknown links: muted grey). */
export function linkColor(kind: string | null | undefined, scheme: Scheme): string {
  const p = NETMAP_COLORS[scheme];
  switch (linkType(kind)) {
    case "halow":
      return p.halow;
    case "mesh":
      return p.mesh;
    case "wifi":
      return p.wifi;
    case "eth":
      return p.eth;
    case "usb":
      return p.usb;
    default:
      return p.muted;
  }
}

/* ---------------------------------------------------------------- interface chips */

const IFACE_NAME: Record<string, string> = { halow: "HaLow", wifi: "Wi-Fi", eth: "Ethernet", usb: "USB" };
const ROLE_WORDS: Record<string, string> = {
  ap: "access point",
  sta: "client",
  apsta: "access point and client",
  gate: "mesh gate",
  mesh: "mesh point",
  lan: "LAN",
  wan: "uplink",
};

/** An interface's name: "HaLow", "Wi-Fi", "Ethernet", "USB" (else as reported). */
export function ifaceName(iface: string): string {
  return IFACE_NAME[iface.toLowerCase()] ?? iface;
}

/** The icon and colour of an interface's chip. */
export function ifaceKind(iface: string): "halow" | "wifi" | "eth" | "usb" | null {
  const i = iface.toLowerCase();
  return i === "halow" || i === "wifi" || i === "eth" || i === "usb" ? i : null;
}

export function ifaceColor(iface: string, scheme: Scheme): string {
  const k = ifaceKind(iface);
  return k ? NETMAP_COLORS[scheme][k] : NETMAP_COLORS[scheme].muted;
}

/**
 * A chip's label: AP, STA, GATE, MESH, AP+STA, LAN, WAN; short (when the row is tight): GW, MP, A+S. No role sent:
 * "" (the chip is just its icon; an interface without an icon shows its name).
 */
export function chipLabel(i: Pick<UnitInterface, "iface" | "role">, short = false): string {
  const role = (i.role ?? "").trim().toLowerCase();
  switch (role) {
    case "gate":
      return short ? "GW" : "GATE";
    case "mesh":
      return short ? "MP" : "MESH";
    case "apsta":
      return short ? "A+S" : "AP+STA";
    case "":
      return ifaceKind(i.iface) ? "" : i.iface.toUpperCase();
    default:
      return role.toUpperCase();
  }
}

/** Struck through and dimmed: switched on but not working now (a LAN without an address, an uplink not linked). */
export function chipStruck(i: Pick<UnitInterface, "up">): boolean {
  return i.up === false;
}

/** The width a chip row may take on a card (px), and what one chip costs: border, padding, icon and gaps, then per letter. */
export const CHIP_ROW_PX = 166;
const CHIP_BASE_PX = 23;
const CHIP_LETTER_PX = 6.5;

/** Whether a card's chips need the short labels to fit on one row. */
export function chipsShort(ifs: readonly Pick<UnitInterface, "iface" | "role">[], budget = CHIP_ROW_PX): boolean {
  const width = ifs.reduce((sum, i) => sum + CHIP_BASE_PX + chipLabel(i).length * CHIP_LETTER_PX, 0);
  return width > budget;
}

/** One interface in words: "HaLow access point", "Ethernet LAN (down)", "USB uplink". */
export function ifaceWords(i: UnitInterface): string {
  const r = (i.role ?? "").trim().toLowerCase();
  const role = ROLE_WORDS[r] ?? r;
  return `${[ifaceName(i.iface), role].filter((x) => x !== "").join(" ")}${i.up ? "" : " (down)"}`;
}

/** The chip row's tooltip: "Interfaces: HaLow access point, Wi-Fi access point, Ethernet LAN (down), USB uplink". */
export function chipsTitle(ifs: readonly UnitInterface[]): string {
  if (ifs.length === 0) return "no interface on";
  return `Interfaces: ${ifs.map(ifaceWords).join(", ")}`;
}

/** An interface as the table's Interfaces column writes it: "HaLow AP", "Ethernet LAN (down)". */
export function chipText(i: UnitInterface): string {
  const label = (i.role ?? "").trim() === "" ? "" : chipLabel(i);
  return `${[ifaceName(i.iface), label].filter((x) => x !== "").join(" ")}${i.up ? "" : " (down)"}`;
}

/* ---------------------------------------------------------------- hardware row */

export type Level = "ok" | "warn" | "bad";

export function levelColor(level: Level, scheme: Scheme): string | undefined {
  return level === "bad" ? NETMAP_COLORS[scheme].bad : level === "warn" ? NETMAP_COLORS[scheme].warn : undefined;
}

/** Battery: red under 10 %, amber under 25 %. */
export function batteryLevel(pct: number): Level {
  return pct < 10 ? "bad" : pct < 25 ? "warn" : "ok";
}

type Gps = UnitDetails["gps"];

/** "fix 9", "no fix", "no GPS" (no receiver); null when GPS is switched off. */
export function gpsText(gps: Gps): string | null {
  if (!gps) return null;
  if (gps.state === "fix") return gps.sats !== null && gps.sats !== undefined ? `fix ${gps.sats}` : "fix";
  if (gps.state === "no fix") return "no fix";
  return "no GPS";
}

/** Amber unless it has a fix. */
export function gpsLevel(gps: NonNullable<Gps>): Level {
  return gps.state === "fix" ? "ok" : "warn";
}

/** "GPS: fix, 9 satellites", "GPS: no fix", "GPS: no receiver". */
export function gpsTitle(gps: NonNullable<Gps>): string {
  if (gps.state === "fix") return gps.sats !== null && gps.sats !== undefined ? `GPS: fix, ${gps.sats} satellite${gps.sats === 1 ? "" : "s"}` : "GPS: fix";
  return `GPS: ${gps.state}`;
}

/** Uptime as the firmware writes it: "48m", "22h 2m", from one day "2d 5h". */
export function formatUptime(seconds: number): string {
  const m = Math.floor(Math.max(0, seconds) / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** The unit's uptime now: what it reported plus the time since; null when not known or the unit is offline. */
export function uptimeNow(details: Pick<UnitDetails, "uptimeS" | "at"> | null | undefined, online: boolean | null, now = Date.now()): number | null {
  if (!details || details.uptimeS === null || details.uptimeS === undefined || online !== true) return null;
  const at = Date.parse(details.at);
  const since = Number.isFinite(at) ? Math.max(0, (now - at) / 1000) : 0;
  return details.uptimeS + since;
}

/* ---------------------------------------------------------------- edge labels */

export interface EdgeText {
  /** "HaLow · -49/-40 dBm"; "" for the internet's edges. */
  line1: string;
  /** The type part of line 1 ("HaLow"), coloured on the map. */
  type: string;
  /** The signal part of line 1 ("-49/-40 dBm", one value for a device), "" when not known. */
  signal: string;
  /** "8 ms", "8 ms · 20% loss", "no reply", or "". */
  line2: string;
  signalLevel: Level;
  pingLevel: Level;
  noReply: boolean;
}

function known(v: number | null | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Weak: under -80 dBm. */
export const WEAK_DBM = -80;
/** Slow: 200 ms and more. */
export const SLOW_MS = 200;

/**
 * An edge's label as the firmware writes it. Line 1: type and signal "child's reading of its parent / parent's
 * reading of the child" ("—" for a side not known); a device has one value, its router's reading. Line 2: ping.
 * Amber: a signal under -80 dBm, any loss, 200 ms or more; red: no reply. The internet's edges have no label.
 */
export function edgeText(e: Pick<TopologyEdge, "kind" | "upRssi" | "apRssi" | "rttMs" | "loss">, opts: { device?: boolean; fromPhone?: boolean } = {}): EdgeText {
  const t = linkType(e.kind);
  const noReply = isNoReply(e.loss);
  const type = t === "uplink" ? "" : linkTypeLabel(e.kind, opts.fromPhone, opts.device);
  let signal = "";
  let values: number[] = [];
  if (opts.device) {
    const v = known(e.apRssi) ? e.apRssi : known(e.upRssi) ? e.upRssi : null;
    if (v !== null) {
      signal = `${Math.round(v)} dBm`;
      values = [v];
    }
  } else if (known(e.upRssi) || known(e.apRssi)) {
    signal = `${known(e.upRssi) ? Math.round(e.upRssi) : DASH}/${known(e.apRssi) ? Math.round(e.apRssi) : DASH} dBm`;
    values = [e.upRssi, e.apRssi].filter(known);
  }
  const line2 = t === "uplink" ? "" : pingLabel(e);
  const pingLevel: Level = noReply ? "bad" : (known(e.loss) && e.loss > 0) || (known(e.rttMs) && e.rttMs >= SLOW_MS) ? "warn" : "ok";
  return {
    line1: [type, signal].filter((s) => s !== "").join(" · "),
    type,
    signal,
    line2,
    signalLevel: values.some((v) => v < WEAK_DBM) ? "warn" : "ok",
    pingLevel,
    noReply,
  };
}

/* ---------------------------------------------------------------- the table */

/** The edge into each node (the first one that names it; a second way, `extra`, only without another), and the node it comes from. */
export function parentEdges(topo: { nodes: readonly TopologyNode[]; edges: readonly TopologyEdge[] }): Map<string, { edge: TopologyEdge; from: TopologyNode | undefined }> {
  const byId = new Map(topo.nodes.map((n) => [n.id, n]));
  const out = new Map<string, { edge: TopologyEdge; from: TopologyNode | undefined }>();
  for (const e of [...topo.edges.filter((x) => !x.extra), ...topo.edges.filter((x) => x.extra)]) if (!out.has(e.to)) out.set(e.to, { edge: e, from: byId.get(e.from) });
  return out;
}

export const KIND_LABEL: Record<TopologyNode["kind"], string> = { internet: "Internet", phone: "Phone", unit: "HaLow unit", device: "Device" };
export const KIND_ORDER = ["Phone", "Router", "HaLow unit", "Device"] as const;

/** A node's kind as the page names it: an enrolled router (platform openwrt) is a "Router", not a "Phone". */
export function nodeKindLabel(n: Pick<TopologyNode, "kind" | "phone">): string {
  return n.kind === "phone" && n.phone?.platform === "openwrt" ? "Router" : KIND_LABEL[n.kind];
}

/** Status: phones and units Online / Offline, devices Online / Inactive; null for the internet. */
export function statusText(n: Pick<TopologyNode, "kind" | "online">): "Online" | "Offline" | "Inactive" | null {
  if (n.online === null || n.online === undefined) return null;
  if (n.online) return "Online";
  return n.kind === "device" ? "Inactive" : "Offline";
}
export const STATUS_ORDER = ["Online", "Offline", "Inactive"] as const;

/** A unit's HaLow mode in words: AP, Station, Mesh gate, Mesh point, Off (else as reported). */
export function halowModeText(mode: string | null | undefined): string | null {
  const m = (mode ?? "").trim().toLowerCase();
  if (m === "") return null;
  switch (m) {
    case "ap":
      return "AP";
    case "sta":
    case "station":
      return "Station";
    case "gate":
    case "mesh_gw":
    case "mesh_gate":
      return "Mesh gate";
    case "mesh":
    case "mesh_point":
      return "Mesh point";
    case "off":
    case "disabled":
      return "Off";
    default:
      return mode ?? null;
  }
}
export const HALOW_MODE_ORDER = ["AP", "Station", "Mesh gate", "Mesh point", "Off"] as const;

export const BATTERY_ORDER = ["< 10%", "10–25%", "25–50%", "≥ 50%"] as const;
export function batteryBucket(pct: number | null | undefined): (typeof BATTERY_ORDER)[number] | null {
  if (!known(pct)) return null;
  return pct < 10 ? "< 10%" : pct < 25 ? "10–25%" : pct < 50 ? "25–50%" : "≥ 50%";
}

/** The weaker of a link's known signal values. */
export function weakerSignal(e: Pick<TopologyEdge, "upRssi" | "apRssi"> | null | undefined): number | null {
  if (!e) return null;
  const v = [e.upRssi, e.apRssi].filter(known);
  return v.length > 0 ? Math.min(...v) : null;
}

export const SIGNAL_ORDER = ["≥ -65 dBm", "-65 to -75 dBm", "< -75 dBm"] as const;
export function signalBucket(dbm: number | null | undefined): (typeof SIGNAL_ORDER)[number] | null {
  if (!known(dbm)) return null;
  return dbm >= -65 ? "≥ -65 dBm" : dbm >= -75 ? "-65 to -75 dBm" : "< -75 dBm";
}

export const PING_ORDER = ["< 20 ms", "20–100 ms", "≥ 100 ms", "no reply"] as const;
export function pingBucket(e: Pick<TopologyEdge, "rttMs" | "loss"> | null | undefined): (typeof PING_ORDER)[number] | null {
  if (!e) return null;
  if (isNoReply(e.loss)) return "no reply";
  if (!known(e.rttMs)) return null;
  return e.rttMs < 20 ? "< 20 ms" : e.rttMs < 100 ? "20–100 ms" : "≥ 100 ms";
}

export const UPTIME_ORDER = ["< 1 hour", "1–24 hours", "1–7 days", "≥ 7 days"] as const;
export function uptimeBucket(seconds: number | null | undefined): (typeof UPTIME_ORDER)[number] | null {
  if (!known(seconds)) return null;
  return seconds < 3600 ? "< 1 hour" : seconds < 86_400 ? "1–24 hours" : seconds < 7 * 86_400 ? "1–7 days" : "≥ 7 days";
}

export const GPS_ORDER = ["fix", "no fix", "no GPS"] as const;
/** GPS as a filter group (the satellites left out). */
export function gpsGroup(gps: Gps | undefined): (typeof GPS_ORDER)[number] | null {
  if (!gps) return null;
  return gps.state === "fix" ? "fix" : gps.state === "no fix" ? "no fix" : "no GPS";
}

export const SEEN_ORDER = ["Last 5 minutes", "Last hour", "Last 24 hours", "Last 7 days", "Older"] as const;
export function seenBucket(at: string | null | undefined, now = Date.now()): (typeof SEEN_ORDER)[number] | null {
  const t = at ? Date.parse(at) : Number.NaN;
  if (!Number.isFinite(t)) return null;
  const age = now - t;
  return age < 5 * 60_000 ? "Last 5 minutes" : age < 3_600_000 ? "Last hour" : age < 86_400_000 ? "Last 24 hours" : age < 7 * 86_400_000 ? "Last 7 days" : "Older";
}
