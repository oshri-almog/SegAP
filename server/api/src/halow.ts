/*
 * Parsing the raw HaLowRouter JSON the phones forward (GET /api/status and GET /api/clients). Every field is
 * optional: older firmware lacks some, and a missing field must never break ingestion.
 */
import type { MgmtCaps, NodeFwup, UnitDetails, UnitInterface } from "@segap/shared";

type J = Record<string, unknown>;
const obj = (v: unknown): J | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
/** A unit's address: 0.0.0.0 (no address yet, as right after a restart) is none. */
const addr = (v: unknown): string | null => {
  const s = str(v);
  return s === "0.0.0.0" ? null : s;
};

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
  /** HaLowRouter 1.10: `sys.boot`, the boot id of GET /api/mgmt (a random id per boot): another one is a restart. */
  boot: string | null;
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
  /** `sys.caps` as the unit sent it (what its board and firmware support), null when absent. */
  caps: J | null;
  /** HaLowRouter 1.9: `sys.caps.mgmt`, signed management; null before. */
  mgmtCaps: MgmtCaps | null;
  /** HaLowRouter 1.9: `sys.mgmt`, null before. */
  mgmt: { paired: boolean | null; kid: string | null; authFail: number | null; lastOkS: number | null } | null;
  /** HaLowRouter 1.9: `sys.config_pending` (null: nothing pending); undefined when the status does not carry the key. */
  configPending: ConfigPending | null | undefined;
  /** `sys.default_pass`: the unit runs its factory admin password. */
  defaultPass: boolean | null;
}

/** A change waiting for its confirm on the unit (`sys.config_pending`, MGMT.md §8). */
export interface ConfigPending {
  rev: string | null;
  prevRev: string | null;
  remainingS: number | null;
  boots: number | null;
}

/** `sys.caps.mgmt` (MGMT.md §10), or null when the unit has no signed management. */
export function parseMgmtCaps(caps: unknown): MgmtCaps | null {
  const m = obj(obj(caps)?.["mgmt"]);
  if (!m || num(m["api"]) === null) return null;
  const b = (k: string) => m[k] === true;
  return { api: num(m["api"])!, sign: b("sign"), enc: b("enc"), confirm: b("confirm"), check: b("check"), rev: b("rev"), mask: b("mask"),
    fwVerify: b("fw_verify"), tunnel: b("tunnel"), ota: b("ota") };
}

function parseConfigPending(v: unknown): ConfigPending | null {
  const p = obj(v);
  if (!p) return null;
  return { rev: str(p["rev"]), prevRev: str(p["prev_rev"]), remainingS: num(p["remaining_s"]), boots: num(p["boots"]) };
}

/** The open GET /api/mgmt answer (MGMT.md §4). */
export interface MgmtAnswer {
  api: number | null;
  fw: string | null;
  board: string | null;
  /** The factory MAC as the protocol writes it (12 hex digits). */
  fm: string | null;
  paired: boolean | null;
  kid: string | null;
  boot: string | null;
  nonce: string | null;
  parentPair: { enabled: boolean; open: boolean; remainingS: number } | null;
}

export function parseMgmtAnswer(raw: unknown): MgmtAnswer | null {
  const m = obj(raw);
  if (!m || num(m["api"]) === null) return null;
  const pp = obj(m["parent_pair"]);
  const fm = str(m["fm"]);
  const kid = str(m["kid"]);
  const nonce = str(m["nonce"]);
  return {
    api: num(m["api"]),
    fw: str(m["fw"]),
    board: str(m["board"]),
    fm: fm && /^[0-9A-F]{12}$/.test(fm) ? fm : null,
    paired: bool(m["paired"]),
    kid: kid && /^[0-9a-f]{16}$/.test(kid) ? kid : null,
    boot: str(m["boot"]),
    nonce: nonce && /^[0-9a-f]{24}$/.test(nonce) ? nonce : null,
    parentPair: pp ? { enabled: pp["enabled"] === true, open: pp["open"] === true, remainingS: num(pp["remaining_s"]) ?? 0 } : null,
  };
}

/** GET /api/fwup (online update state; 1.9 adds pending_verify and remaining_s), without `at`. */
export function parseFwup(raw: unknown): Omit<NodeFwup, "at"> | null {
  const f = obj(raw);
  if (!f || (str(f["installed"]) === null && str(f["state"]) === null)) return null;
  return {
    installed: str(f["installed"]),
    latest: str(f["latest"]),
    newer: bool(f["newer"]),
    state: str(f["state"]),
    installing: str(f["installing"]),
    done: num(f["done"]),
    total: num(f["total"]),
    error: str(f["error"]),
    pendingVerify: bool(f["pending_verify"]),
    remainingS: num(f["remaining_s"]),
    verifyNote: str(f["verify_note"]),
  };
}

/** Compares dotted version numbers ("1.9.0" > "1.8.12"); text after a dash is ignored. NaN parts count as 0. */
export function versionCmp(a: string, b: string): number {
  const parts = (v: string) => v.split("-")[0]!.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The first firmware with signed management. */
export const MGMT_FW = "1.9.0";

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
    boot: str(sys["boot"]),
    heapKb: heap === null ? null : Math.round(heap / 102.4) / 10,
    tempC: num(sys["temp_c"]),
    halow: {
      mode: str(h["mode"]),
      mac: normMac(str(h["mac"])),
      ip: addr(h["ip"]),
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
    caps: obj(sys["caps"]),
    mgmtCaps: parseMgmtCaps(sys["caps"]),
    mgmt: obj(sys["mgmt"])
      ? { paired: bool(obj(sys["mgmt"])!["paired"]), kid: str(obj(sys["mgmt"])!["kid"]), authFail: num(obj(sys["mgmt"])!["auth_fail"]),
          lastOkS: num(obj(sys["mgmt"])!["last_ok_s"]) }
      : null,
    configPending: "config_pending" in sys ? parseConfigPending(sys["config_pending"]) : undefined,
    defaultPass: bool(sys["default_pass"]),
  };
}

/** A gateway a mesh member hears (`halow.mesh.gws[]`, HaLowRouter 1.3+ "Mesh with several gateways"). */
export interface MeshHeard {
  gw: number;
  name: string | null;
  ip: string | null;
  mac: string | null;
  /** It has internet: true, false, or null (not known). */
  internet: boolean | null;
  prio: number | null;
  /** fresh, stale, selected, standby, unreachable, conflict, ignored. */
  state: string | null;
  ageS: number | null;
}

/** `halow.mesh` of a unit's GET /api/status (meshgwStatusJson), as the server uses it. */
export interface MeshStatus {
  role: "gw" | "point" | null;
  /** A numbered gateway, or a point that follows several gateways. */
  multi: boolean | null;
  /** A gateway: its number (0: the only gateway) and priority. */
  gwId: number | null;
  prio: number | null;
  /** A point: its gateway choice, the gateway it uses (number and address), the one chosen with Use (0: none). */
  select: string | null;
  selectedId: number | null;
  selectedIp: string | null;
  pinned: number | null;
  heard: MeshHeard[];
  /** The conflicts the unit reports, most severe first (their text), without outdated ones ([outdated]). */
  conflicts: string[];
}

/**
 * "A DHCP server at X ... does not announce itself" stays for 10 min after the unit saw X answer, also when X is a gateway
 * that announces itself by now (gateways that start together: one's DHCP answers before its first announcement).
 */
function outdated(conflict: string, heard: MeshHeard[]): boolean {
  const ip = /(?:\bDHCP server at|\bleased from) (\d+\.\d+\.\d+\.\d+)\b.*does not announce itself/.exec(conflict)?.[1];
  return !!ip && heard.some((g) => g.ip === ip && g.gw > 0 && g.state !== "stale" && g.state !== "conflict");
}

/** `halow.mesh` of a raw status (null when the unit reports none: not in a mesh mode, or older firmware). */
export function parseMeshStatus(raw: unknown): MeshStatus | null {
  const m = obj(obj(obj(raw)?.["halow"])?.["mesh"]);
  if (!m) return null;
  const role = str(m["role"]);
  const conflicts = arr(m["conflicts"]).map((c) => (typeof c === "string" ? c : str(obj(c)?.["text"]))).filter((c): c is string => !!c);
  const top = str(m["conflict"]);
  if (top && !conflicts.includes(top)) conflicts.unshift(top);
  const heard = arr(m["gws"]).map(obj).filter((g): g is J => !!g && num(g["id"]) !== null).map((g) => ({
    gw: num(g["id"])!, name: str(g["name"]), ip: addr(g["ip"]), mac: normMac(str(g["mac"])), internet: bool(g["inet"]), prio: num(g["prio"]),
    state: str(g["state"]), ageS: num(g["age_s"]),
  }));
  return {
    role: role === "gw" || role === "point" ? role : null,
    multi: bool(m["multi"]),
    gwId: num(m["gw_id"]),
    prio: num(m["prio"]),
    select: typeof m["select"] === "string" ? m["select"] : typeof m["select"] === "number" ? String(m["select"]) : null,
    selectedId: num(m["selected_id"]) || null,
    selectedIp: addr(m["selected"]),
    pinned: num(m["pinned"]),
    heard,
    conflicts: conflicts.filter((c) => !outdated(c, heard)),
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
  /** HaLowRouter 1.9: the unit's factory MAC (`fm`, as a MAC with colons), null when not shared. A hint: unauthenticated. */
  fm: string | null;
  /** HaLowRouter 1.9: its own GPS position and its age in s; null without one, and when it is another device's (`ps`, 1.11). */
  pos: { lat: number; lon: number; fixS: number } | null;
  /** HaLowRouter 1.9: `mg`, signed management: 0 not capable, 1 capable, 2 paired; null when not shared. */
  mg: number | null;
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
  const view = parseClientsRaw(c);
  // An AP shares no address of its own (it has no uplink): its stations name it as their gateway (`gw`, the AP's HaLow
  // LAN address). A unit without an address takes the gateway its stations agree on, so it can be reached.
  for (const u of view.units) {
    if (u.ip) continue;
    const gws = new Set(view.units.filter((x) => x.parent && x.parent.toLowerCase() === u.name.toLowerCase() && x.gw).map((x) => x.gw!));
    if (gws.size === 1) u.ip = [...gws][0]!;
  }
  return view;
}

function sharedPosition(u: J): ClientsUnit["pos"] {
  const lat = num(u["lat"]);
  const lon = num(u["lon"]);
  if (lat === null || lon === null || (lat === 0 && lon === 0) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || u["ps"]) return null;
  return { lat, lon, fixS: Math.max(0, num(u["fix_s"]) ?? 0) };
}

function parseClientsRaw(c: J): ClientsView {
  return {
    self: str(c["self"]),
    share: bool(c["share"]),
    units: arr(c["units"]).map(obj).filter((u): u is J => !!u && !!str(u["name"])).map((u) => ({
      name: str(u["name"])!,
      ip: addr(u["ip"]),
      mac: normMac(str(u["mac"])),
      parent: str(u["parent"]),
      gw: addr(u["gw"]),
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
      fm: typeof u["fm"] === "string" && /^[0-9A-Fa-f]{12}$/.test(u["fm"]) ? normMac(u["fm"]) : null,
      pos: sharedPosition(u),
      mg: num(u["mg"]) !== null && [0, 1, 2].includes(num(u["mg"])!) ? num(u["mg"]) : null,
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
