/*
 * Parsing the raw HaLowRouter JSON the phones forward (GET /api/status and GET /api/clients). Every field is
 * optional: older firmware lacks some, and a missing field must never break ingestion.
 */
import type { UnitDetails, UnitInterface } from "@segap/shared";

type J = Record<string, unknown>;
const obj = (v: unknown): J | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

export const normMac = (m: string | null): string | null => {
  if (!m) return null;
  const hex = m.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  if (hex.length !== 12 || /^0+$/.test(hex)) return null;
  return hex.match(/../g)!.join(":");
};

export interface BoardStatus {
  hostname: string | null;
  factoryMac: string | null;
  fw: string | null;
  board: string | null;
  backend: string | null;
  uptimeS: number | null;
  heapKb: number | null;
  tempC: number | null;
  halow: {
    mode: string | null;
    mac: string | null;
    ip: string | null;
    ssid: string | null;
    bssid: string | null;
    channel: number | null;
    freqKhz: number | null;
    bwMhz: number | null;
    rssi: number | null;
    connected: boolean | null;
    clients: { mac: string; rssi: number | null }[];
  };
  battery: { pct: number | null; voltage: number | null } | null;
  gps: { fix: boolean; lat: number | null; lon: number | null; altM: number | null; sats: number | null; hdop: number | null; fixAgeS: number | null } | null;
  usb: { mode: string | null; ip: string | null } | null;
}

export function parseStatus(raw: unknown): BoardStatus | null {
  const s = obj(raw);
  if (!s) return null;
  const sys = obj(s["sys"]) ?? {};
  const h = obj(s["halow"]) ?? {};
  const b = obj(s["battery"]);
  const g = obj(s["gps"]);
  const u = obj(s["usb"]);
  const heap = num(sys["heap_free"]);
  const batteryOn = b && b["enabled"] !== false && b["state"] !== "off" && b["state"] !== "not found";
  return {
    hostname: str(sys["hostname"]),
    factoryMac: normMac(str(sys["mac"])),
    fw: str(sys["fw"]),
    board: str(sys["board"]),
    backend: str(sys["halow_backend"]),
    uptimeS: num(sys["uptime"]),
    heapKb: heap === null ? null : Math.round(heap / 102.4) / 10,
    tempC: num(sys["temp_c"]),
    halow: {
      mode: str(h["mode"]),
      mac: normMac(str(h["mac"])),
      ip: str(h["ip"]),
      ssid: str(h["ssid"]),
      bssid: normMac(str(h["bssid"])),
      channel: num(h["channel"]),
      freqKhz: num(h["freq_khz"]),
      bwMhz: num(h["bw"]),
      rssi: num(h["rssi"]),
      connected: bool(h["connected"]),
      clients: arr(h["clients"]).map(obj).filter((c): c is J => !!c && !!normMac(str(c["mac"])))
        .map((c) => ({ mac: normMac(str(c["mac"]))!, rssi: num(c["rssi"]) })),
    },
    battery: batteryOn ? { pct: num(b!["percent"]), voltage: num(b!["voltage"]) } : null,
    gps: g && g["enabled"] !== false
      ? {
          fix: g["fix"] === true,
          lat: num(g["lat"]),
          lon: num(g["lon"]),
          altM: num(g["alt_m"]),
          sats: num(g["sats_used"]),
          hdop: num(g["hdop"]),
          fixAgeS: num(g["fix_age_s"]),
        }
      : null,
    usb: u ? { mode: str(u["mode"]), ip: str(u["ip"]) } : null,
  };
}

/** A GPS position worth storing: a fix, plausible coordinates, not older than [maxAgeS]. */
export function gpsPosition(st: BoardStatus | null, maxAgeS = 120): { lat: number; lon: number } | null {
  const g = st?.gps;
  if (!g || !g.fix || g.lat === null || g.lon === null) return null;
  if (g.lat === 0 && g.lon === 0) return null;
  if (Math.abs(g.lat) > 90 || Math.abs(g.lon) > 180) return null;
  if (g.fixAgeS !== null && g.fixAgeS > maxAgeS) return null;
  return { lat: g.lat, lon: g.lon };
}

export interface ClientsUnit {
  name: string;
  ip: string | null;
  mac: string | null;
  parent: string | null;
  gw: string | null;
  fw: string | null;
  self: boolean;
  ageS: number | null;
  upRssi: number | null;
  upRttMs: number | null;
  upLoss: number | null;
  upAgeS: number | null;
  /** HaLowRouter 1.8.1+: the unit's battery %, GPS state, uptime and interfaces with their roles. */
  battery: number | null;
  gpsState: string | null;
  gpsSats: number | null;
  uptimeS: number | null;
  ifs: UnitInterface[];
  /** The entry has `ifs` (HaLowRouter 1.8.1+, possibly empty): it carries the unit's details ([unitDetails]). */
  hasIfs: boolean;
}

/** The HaLow role from a unit's `ifs` ("ap", "sta", "mesh"…), null when not reported. */
export const halowRole = (u: ClientsUnit): string | null => u.ifs.find((i) => i.iface === "halow")?.role ?? null;

export interface ClientsDevice {
  mac: string;
  ip: string | null;
  name: string | null;
  iface: string | null;
  unit: string | null;
  rssi: number | null;
  state: string | null;
  /** Another router (a HaLowRouter unit), not an end device: `kind: "router"` (1.8+), or `router: true`. */
  router: boolean;
  active: boolean | null;
  lastSeenS: number | null;
  rttMs: number | null;
  loss: number | null;
}

export interface ClientsView {
  self: string | null;
  share: boolean | null;
  units: ClientsUnit[];
  devices: ClientsDevice[];
}

export function parseClients(raw: unknown): ClientsView | null {
  const c = obj(raw);
  if (!c) return null;
  return {
    self: str(c["self"]),
    share: bool(c["share"]),
    units: arr(c["units"]).map(obj).filter((u): u is J => !!u && !!str(u["name"])).map((u) => ({
      name: str(u["name"])!,
      ip: str(u["ip"]),
      mac: normMac(str(u["mac"])),
      parent: str(u["parent"]),
      gw: str(u["gw"]),
      fw: str(u["fw"]),
      self: u["self"] === true,
      ageS: num(u["age_s"]),
      upRssi: num(u["up_rssi"]),
      upRttMs: num(u["up_rtt_ms"]),
      upLoss: num(u["up_loss"]),
      upAgeS: num(u["up_age_s"]),
      battery: num(u["battery"]),
      gpsState: str(obj(u["gps"])?.["state"]),
      gpsSats: num(obj(u["gps"])?.["sats"]),
      uptimeS: num(u["uptime_s"]),
      ifs: arr(u["ifs"]).filter((x): x is unknown[] => Array.isArray(x) && typeof x[0] === "string")
        .map((x) => ({ iface: String(x[0]), role: typeof x[1] === "string" ? x[1] : "", up: x[2] === true })),
      hasIfs: Array.isArray(u["ifs"]),
    })),
    devices: arr(c["devices"]).map(obj).filter((d): d is J => !!d && !!normMac(str(d["mac"]))).map((d) => ({
      mac: normMac(str(d["mac"]))!,
      ip: str(d["ip"]),
      name: str(d["name"]) ?? str(d["host"]),
      iface: str(d["iface"]),
      unit: str(d["unit"]),
      rssi: num(d["rssi"]),
      state: str(d["state"]),
      router: d["kind"] === "router" || d["router"] === true,
      active: bool(d["active"]),
      lastSeenS: num(d["last_seen_s"]),
      rttMs: num(d["rtt_ms"]),
      loss: num(d["loss"]),
    })),
  };
}

export interface UnitLink {
  /** The child unit's hostname. */
  child: string;
  parent: string;
  kind: string;
  upRssi: number | null;
  apRssi: number | null;
  rttMs: number | null;
  loss: number | null;
}

/**
 * The link of every unit to its parent: the child's own reading (up_*), and the parent's entry for the child
 * (the device row with the child's MAC on the parent unit: its RSSI as the AP hears it, its ping of the child).
 */
export function unitLinks(v: ClientsView): UnitLink[] {
  const out: UnitLink[] = [];
  for (const u of v.units) {
    if (!u.parent) continue;
    const row = u.mac ? v.devices.find((d) => d.mac === u.mac && d.unit === u.parent) : undefined;
    out.push({
      child: u.name,
      parent: u.parent,
      kind: row?.iface ?? "halow",
      upRssi: u.upRssi,
      apRssi: row?.rssi ?? null,
      rttMs: u.upRttMs ?? row?.rttMs ?? null,
      loss: u.upLoss ?? row?.loss ?? null,
    });
  }
  return out;
}

/** End devices (neither a router nor a unit of the list) with their link to the unit they are on. */
export function endDevices(v: ClientsView): ClientsDevice[] {
  const unitMacs = new Set(v.units.map((u) => u.mac).filter(Boolean));
  return v.devices.filter((d) => !d.router && !unitMacs.has(d.mac));
}

const GPS_STATES = new Set(["no receiver", "no fix", "fix"]);
type GpsState = NonNullable<UnitDetails["gps"]>["state"];

/**
 * What unit entry [u] of a clients list fetched at [at] says about the unit itself (stored as nodes.details), or
 * null when the entry has no `ifs` (firmware before 1.8.1). Its `uptime_s` already counts the entry's age.
 */
export function unitDetails(u: ClientsUnit, at: Date): UnitDetails | null {
  if (!u.hasIfs) return null;
  return {
    ifs: u.ifs,
    batteryPct: u.battery,
    gps: u.gpsState && GPS_STATES.has(u.gpsState) ? { state: u.gpsState as GpsState, sats: u.gpsSats } : null,
    uptimeS: u.uptimeS,
    at: at.toISOString(),
  };
}

/** Stored details (nodes.details) as the API serves them: null when missing or malformed. */
export function readUnitDetails(v: unknown): UnitDetails | null {
  const d = obj(v);
  const at = d ? str(d["at"]) : null;
  if (!d || !at || Number.isNaN(Date.parse(at)) || !Array.isArray(d["ifs"])) return null;
  const ifs: UnitInterface[] = [];
  for (const x of d["ifs"] as unknown[]) {
    const i = obj(x);
    if (!i || typeof i["iface"] !== "string" || typeof i["role"] !== "string" || typeof i["up"] !== "boolean") return null;
    ifs.push({ iface: i["iface"], role: i["role"], up: i["up"] });
  }
  const g = d["gps"] == null ? null : obj(d["gps"]);
  if (d["gps"] != null && (!g || typeof g["state"] !== "string" || !GPS_STATES.has(g["state"]))) return null;
  return {
    ifs,
    batteryPct: num(d["batteryPct"]),
    gps: g ? { state: g["state"] as GpsState, sats: num(g["sats"]) } : null,
    uptimeS: num(d["uptimeS"]),
    at,
  };
}
