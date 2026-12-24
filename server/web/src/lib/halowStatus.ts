/*
 * Reads a HaLowRouter board's raw JSON (GET /api/status, GET /api/clients) as the agent relays it. Field names
 * follow the firmware's web UI (firmware/web/index.html); every field is optional because older firmware has
 * fewer of them.
 */
import { arr, bool, isObj, num, numOf, obj, str, strOf } from "./json";

export interface BoardHalow {
  mode: string | null;
  started: boolean | null;
  connected: boolean | null;
  ssid: string | null;
  channel: number | null;
  bwMhz: number | null;
  freqKhz: number | null;
  rssi: number | null;
  noise: number | null;
  bssid: string | null;
  ip: string | null;
  region: string | null;
  mac: string | null;
  stations: number | null;
  peers: number | null;
  backendState: string | null;
  error: string | null;
}

export interface BoardWan {
  iface: string | null;
  up: boolean | null;
  ip: string | null;
  mask: string | null;
  gw: string | null;
  proto: string | null;
  dns: string[];
  downS: number | null;
  multi: boolean;
}

export interface BoardBattery {
  enabled: boolean;
  state: string | null;
  pct: number | null;
  voltage: number | null;
}

export interface BoardGps {
  enabled: boolean;
  state: string | null;
  fix: boolean;
  fixType: string | null;
  lat: number | null;
  lon: number | null;
  altM: number | null;
  speedKmh: number | null;
  satsUsed: number | null;
  satsView: number | null;
  fixAgeS: number | null;
}

export interface BoardLan {
  iface: string;
  ip: string | null;
  mask: string | null;
  up: boolean | null;
  dhcp: boolean | null;
  nat: boolean | null;
}

export interface BoardStatus {
  fw: string | null;
  hostname: string | null;
  board: string | null;
  backend: string | null;
  uptimeS: number | null;
  timeS: number | null;
  tempC: number | null;
  heapFree: number | null;
  heapMin: number | null;
  psramFree: number | null;
  resetReason: string | null;
  configWarning: string | null;
  halow: BoardHalow | null;
  wan: BoardWan | null;
  wifi: {
    mode: string | null;
    apSsid: string | null;
    apIp: string | null;
    apChannel: number | null;
    clients: number | null;
    staSsid: string | null;
    staConnected: boolean | null;
    staRssi: number | null;
  } | null;
  eth: { mode: string | null; present: boolean | null; link: boolean | null; speed: number | null; ip: string | null; mac: string | null } | null;
  usb: { mode: string | null; ip: string | null; link: boolean | null; error: string | null; paused: string | null } | null;
  battery: BoardBattery | null;
  gps: BoardGps | null;
  lans: BoardLan[];
}

function count(o: unknown, key: string): number | null {
  if (!isObj(o)) return null;
  const v = o[key];
  if (Array.isArray(v)) return v.length;
  return num(o, key);
}

/** Parses a raw `/api/status` answer; null when it isn't an object at all. */
export function parseBoardStatus(raw: unknown): BoardStatus | null {
  if (!isObj(raw)) return null;
  const sys = obj(raw, "sys");
  const h = obj(raw, "halow");
  const w = obj(raw, "wan");
  const f = obj(raw, "wifi");
  const e = obj(raw, "eth");
  const u = obj(raw, "usb");
  const b = obj(raw, "battery");
  const g = obj(raw, "gps");

  return {
    fw: str(sys, "fw"),
    hostname: str(sys, "hostname"),
    board: str(sys, "board"),
    backend: str(sys, "halow_backend"),
    uptimeS: num(sys, "uptime"),
    timeS: num(sys, "time"),
    tempC: numOf(sys, "temp_c", "temp"),
    heapFree: num(sys, "heap_free"),
    heapMin: num(sys, "heap_min"),
    psramFree: num(sys, "psram_free"),
    resetReason: str(sys, "reset_reason"),
    configWarning: strOf(sys, "config_warning"),
    halow: h && {
      mode: str(h, "mode"),
      started: bool(h, "started"),
      connected: bool(h, "connected"),
      ssid: strOf(h, "ssid"),
      channel: num(h, "channel"),
      bwMhz: num(h, "bw"),
      freqKhz: num(h, "freq_khz"),
      rssi: num(h, "rssi"),
      noise: num(h, "noise"),
      bssid: strOf(h, "bssid"),
      ip: strOf(h, "ip"),
      region: strOf(h, "region"),
      mac: strOf(h, "mac"),
      stations: count(h, "clients"),
      peers: count(h, "peers"),
      backendState: strOf(h, "backend_state"),
      error: strOf(h, "error"),
    },
    wan: w && {
      iface: str(w, "iface"),
      up: bool(w, "up"),
      ip: strOf(w, "ip"),
      mask: strOf(w, "mask"),
      gw: strOf(w, "gw"),
      proto: strOf(w, "proto"),
      dns: [str(w, "dns1"), str(w, "dns2")].filter((d): d is string => !!d && d !== "0.0.0.0"),
      downS: num(w, "down_s"),
      multi: bool(w, "multi") === true,
    },
    wifi: f && {
      mode: str(f, "mode"),
      apSsid: strOf(f, "ap_ssid"),
      apIp: strOf(f, "ap_ip"),
      apChannel: num(f, "ap_channel"),
      clients: count(f, "clients"),
      staSsid: strOf(f, "sta_ssid"),
      staConnected: bool(f, "sta_connected"),
      staRssi: num(f, "sta_rssi"),
    },
    eth: e && {
      mode: str(e, "mode"),
      present: bool(e, "present"),
      link: bool(e, "link"),
      speed: num(e, "speed"),
      ip: strOf(e, "ip"),
      mac: strOf(e, "mac"),
    },
    usb: u && {
      mode: str(u, "mode"),
      ip: strOf(u, "ip"),
      link: bool(u, "link"),
      error: strOf(u, "error"),
      paused: strOf(u, "paused"),
    },
    battery: b && {
      enabled: bool(b, "enabled") !== false,
      state: str(b, "state"),
      pct: numOf(b, "percent", "pct"),
      voltage: num(b, "voltage"),
    },
    gps: g && {
      enabled: bool(g, "enabled") !== false,
      state: str(g, "state"),
      fix: bool(g, "fix") === true,
      fixType: strOf(g, "fix_type"),
      lat: num(g, "lat"),
      lon: num(g, "lon"),
      altM: num(g, "alt_m"),
      speedKmh: num(g, "speed_kmh"),
      satsUsed: num(g, "sats_used"),
      satsView: num(g, "sats_view"),
      fixAgeS: num(g, "fix_age_s"),
    },
    lans: arr(raw, "lans")
      .filter(isObj)
      .map((l) => ({
        iface: str(l, "iface") ?? "?",
        ip: str(l, "ip"),
        mask: str(l, "mask"),
        up: bool(l, "up"),
        dhcp: bool(l, "dhcp"),
        nat: bool(l, "nat"),
      })),
  };
}

/** "running", "connected", "not connected"... for the HaLow radio. */
export function halowStateText(h: BoardHalow | null): string {
  if (!h) return "unknown";
  if (h.backendState && h.backendState !== "running") return h.backendState;
  if (h.mode === "off") return "off";
  if (h.started === false) return "not started";
  if (h.connected === null) return h.mode ?? "unknown";
  if (h.mode === "ap" || h.mode === "mesh_gw") return h.connected ? "running" : "not running";
  return h.connected ? "connected" : "not connected";
}

/** One line for tables: "fw 1.7.2 · RC32 · HaLow sta "WH" ch 44 · -61 dBm". */
export function boardSummary(s: BoardStatus | null): string {
  if (!s) return "no status yet";
  const parts: string[] = [];
  if (s.fw) parts.push(`fw ${s.fw}`);
  if (s.board) parts.push(s.board.toUpperCase());
  const h = s.halow;
  if (h && h.mode) {
    let t = `HaLow ${h.mode}`;
    if (h.ssid) t += ` "${h.ssid}"`;
    if (h.channel) t += ` ch ${h.channel}`;
    parts.push(t);
    if (h.rssi !== null) parts.push(`${h.rssi} dBm`);
  }
  if (s.battery && s.battery.enabled && s.battery.pct !== null) parts.push(`battery ${s.battery.pct} %`);
  if (s.gps && s.gps.enabled) parts.push(s.gps.fix ? `GPS ${(s.gps.fixType ?? "").toUpperCase()} fix`.trim() : "GPS no fix");
  return parts.join(" · ");
}

/* ---------------------------------------------------------------- /api/clients */

export interface BoardUnit {
  name: string;
  ip: string | null;
  mac: string | null;
  parent: string | null;
  fw: string | null;
  self: boolean;
  ageS: number | null;
  upRssi: number | null;
  upRttMs: number | null;
  upLoss: number | null;
  upAgeS: number | null;
}

export interface BoardDevice {
  mac: string;
  ip: string | null;
  iface: string | null;
  host: string | null;
  rssi: number | null;
  unit: string | null;
  kind: string | null;
  active: boolean | null;
  lastSeenS: number | null;
  rttMs: number | null;
  loss: number | null;
}

export interface BoardClients {
  self: string | null;
  units: BoardUnit[];
  devices: BoardDevice[];
}

export function parseBoardDevice(d: unknown): BoardDevice | null {
  if (!isObj(d)) return null;
  const mac = str(d, "mac");
  if (!mac) return null;
  return {
    mac,
    ip: strOf(d, "ip"),
    iface: strOf(d, "iface"),
    host: strOf(d, "host", "hostname"),
    rssi: num(d, "rssi"),
    unit: strOf(d, "unit"),
    kind: strOf(d, "kind"),
    active: bool(d, "active"),
    lastSeenS: num(d, "last_seen_s"),
    rttMs: num(d, "rtt_ms"),
    loss: num(d, "loss"),
  };
}

export function parseBoardClients(raw: unknown): BoardClients | null {
  if (!isObj(raw)) return null;
  return {
    self: str(raw, "self"),
    units: arr(raw, "units")
      .filter(isObj)
      .map((u) => ({
        name: str(u, "name") ?? "?",
        ip: strOf(u, "ip"),
        mac: strOf(u, "mac"),
        parent: strOf(u, "parent"),
        fw: strOf(u, "fw"),
        self: bool(u, "self") === true,
        ageS: num(u, "age_s"),
        upRssi: num(u, "up_rssi"),
        upRttMs: num(u, "up_rtt_ms"),
        upLoss: num(u, "up_loss"),
        upAgeS: num(u, "up_age_s"),
      })),
    devices: arr(raw, "devices")
      .map(parseBoardDevice)
      .filter((d): d is BoardDevice => d !== null),
  };
}

export const IFACE_NAMES: Record<string, string> = {
  eth: "Ethernet",
  wifi: "Wi-Fi",
  halow: "HaLow",
  usb: "USB",
  none: "none",
};

export function ifaceName(i: string | null | undefined): string {
  if (!i) return "—";
  return IFACE_NAMES[i] ?? i;
}
