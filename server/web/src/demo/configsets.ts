/*
 * The global configuration in the demo (CONFIG-SETS.md): three config sets, a HaLow mesh, schedules and bulk actions
 * over the demo world, answering every route of section 5 with the real shapes.
 *
 * - "Fleet baseline" (the default): a blocked client, two radio defaults with Tailscale auto-login, NTP and DNS for
 *   HaLow units. The car, the depot router and the river units follow it (the river depot names no set).
 * - "Park crew" (site North field): the "Park" profile with {device} in its SSID, the "Guests" network (taken over from
 *   the field phone's own, with its subnet), a fixed address, two schedules, a time zone for the units.
 * - "River ops" (chosen for the van tablet): an "Ops" network for phones, the "River" profile, a schedule.
 * - "River mesh": GATE and DEPOT as gateways 1 and 2, Mesh A, Mesh B and Pier as points; revision 3 (a second gateway,
 *   channel 38) is saved and not applied yet, so the plan shows what Apply would change.
 *
 * The merge is a small likeness of the server's applySet (CONFIG-SETS.md 1.3): enough for a device's editors to show
 * the set's items locked and for a save to change the configurations of the online members. Units that differ get a
 * set job (a template-kind job without a template, as the server runs them). Everything lasts until the page is
 * reloaded.
 */
import {
  BULK_ACTION_LABELS,
  EMPTY_CONFIG_SET_DOC,
  FLEET_ID_RE,
  GUARD_REASONS,
  SECRET_MASK,
  UNIT_BULK_ACTIONS,
  assignmentSchema,
  bulkSchema,
  configSetCheckSchema,
  configSetCreateSchema,
  configSetPutSchema,
  configSetRollbackSchema,
  configSetSyncSchema,
  getPath,
  leafPaths,
  meshApplySchema,
  meshCreateSchema,
  meshGatewayPool,
  meshPlanSchema,
  meshPutSchema,
  meshUseSchema,
  regionChannels,
  setHalowPathProblem,
  setPath,
  siteSetSchema,
  templatePathProblem,
  type BulkResult,
  type ConfigSetCheckResult,
  type ConfigSetDoc,
  type ConfigSetDocInput,
  type ConfigSetStatusCounts,
  type ConfigSetSummary,
  type ConfigSetSyncResult,
  type ConfigSetVia,
  type ConfigSetView,
  type DeviceSetState,
  type GuardHit,
  type HalowNetworkSummary,
  type MeshDoc,
  type MeshDocInput,
  type MeshLive,
  type MeshPlan,
  type MeshPlanUnit,
  type MeshStatus,
  type MeshSummary,
  type MeshView,
  type NodeSetState,
  type ScheduleState,
  type SetDeviceState,
  type SetManaged,
  type SetSyncStatus,
  type SetUnitState,
  scheduleEffect,
} from "@segap/shared";
import { generatePassword } from "../lib/ipv4";
import type { DemoJobs } from "./jobs";
import { hash32, macOf, revOf } from "./random";
import {
  type PhoneModel,
  type UnitModel,
  type World,
  PHONE_CAR,
  DEVICE_P4,
  PHONE_FIELD,
  PHONE_SPARE,
  PHONE_VAN,
  ROUTER_DEPOT,
  SITE_NORTH,
  SITE_RIVER,
  UNIT_BASE,
  UNIT_BASE2,
  UNIT_DEPOT,
  UNIT_GATE,
  UNIT_MESH_A,
  UNIT_MESH_B,
  UNIT_OLD,
  UNIT_PATROL,
  UNIT_PIER,
  clone,
  storeRevision,
} from "./world";

type Body = Record<string, unknown>;
type Answer = { status: number; body: unknown };

const ok = (body: unknown): Answer => ({ status: 200, body });
const fail = (status: number, code: string, message: string, details?: unknown): Answer => ({
  status,
  body: { error: { code, message, ...(details !== undefined ? { details } : {}) } },
});
const notFound = (what: string) => fail(404, "not_found", what);
const zodFail = (issues: { path: PropertyKey[]; message: string }[]) =>
  fail(400, "invalid", issues.map((i) => `${i.path.map(String).join(".") || "body"}: ${i.message}`).join("; "), issues.map((i) => ({ path: i.path.map(String), message: i.message })));
const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
const isObj = (v: unknown): v is Body => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): Body[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const normMac = (m: string) => m.trim().toLowerCase().replace(/-/g, ":");

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const SET_BASELINE = "5c000000-0000-4000-8000-000000000001";
export const SET_PARK = "5c000000-0000-4000-8000-000000000002";
export const SET_RIVER = "5c000000-0000-4000-8000-000000000003";
export const MESH_RIVER = "3e000000-0000-4000-8000-000000000001";

/** Fictional client MACs (the demo's own prefix). */
export const LOST_TABLET_MAC = "0E:5E:A1:00:7C:31";
export const KIOSK_MAC = "0E:5E:A1:00:7C:42";

/** A mesh plan's optional parts (the guard rules Apply must acknowledge, the default timers). */
export type DemoMeshPlan = MeshPlan & { guard: GuardHit[]; timers: { gateway: number; point: number } };

/* ---------------------------------------------------------------- the demo's sets */

function baselineDoc(): ConfigSetDoc {
  return {
    ...clone(EMPTY_CONFIG_SET_DOC),
    clients: { blocked: [{ mac: LOST_TABLET_MAC, label: "Lost tablet" }], fixed: [] },
    defaults: { strictIsolation: true, tsAutoLogin: true },
    halow: { config: { sys: { ntp: "pool.ntp.org", dns1: "1.1.1.1" } } },
  };
}

const PARK_PROFILE = "fpk0000001";
const PARK_GUESTS = "fpk0000002";

function parkDoc(rev: 1 | 2): ConfigSetDoc {
  const guests = {
    id: PARK_GUESTS, name: "Guests", password: "guest-demo-5678", internet: true, devicesSeeEachOther: false, dns1: "1.1.1.1", dns2: "9.9.9.9",
    leaseHours: 4, tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, platforms: ["android", "openwrt"] as ("android" | "openwrt")[],
  };
  return {
    profiles: [
      { id: PARK_PROFILE, name: "Park", ssid: "PARK-{device}", channel: 6, hidden: false, maxClients: 10, strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false, macMode: "RANDOM" },
    ],
    activeProfile: null,
    networks: [rev === 1 ? { ...guests, leaseHours: 12 } : guests],
    clients: { blocked: [], fixed: [{ mac: KIOSK_MAC, network: PARK_GUESTS, host: 30, label: "Kiosk" }] },
    defaults: {},
    schedules: [
      { id: "fpk0000003", name: "Hotspot in opening hours", enabled: true, target: { kind: "hotspot" }, days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "22:00", timezone: "Europe/Amsterdam" },
      ...(rev === 2
        ? [{ id: "fpk0000004", name: "Event nights", enabled: false, target: { kind: "profile" as const, profile: PARK_PROFILE }, days: [5, 6], start: "18:00", end: "02:00", timezone: "Europe/Amsterdam" }]
        : []),
    ],
    halow: { config: { sys: { tz: "CET-1CEST,M3.5.0,M10.5.0/3" } } },
  };
}

const RIVER_PROFILE = "frv0000001";
const RIVER_OPS = "frv0000002";

function riverDoc(): ConfigSetDoc {
  return {
    profiles: [
      { id: RIVER_PROFILE, name: "River", ssid: "RIVER-{mac4}", channel: 11, hidden: false, maxClients: 8, strictIsolation: true, band5: false, channel5: 0, txPower: 14, bandwidth40: false, engineMode: "SHIZUKU" },
    ],
    activeProfile: null,
    networks: [
      { id: RIVER_OPS, name: "Ops", password: "ops-demo-8642", internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "", leaseHours: 12, tailscale: true,
        canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, platforms: ["android"] },
    ],
    clients: { blocked: [], fixed: [] },
    defaults: { maxClients: 8 },
    schedules: [
      { id: "frv0000003", name: "Ops in working hours", enabled: true, target: { kind: "network", network: RIVER_OPS }, days: [1, 2, 3, 4, 5, 6], start: "06:00", end: "23:00", timezone: "Europe/Amsterdam" },
    ],
    halow: { config: {} },
  };
}

/* ---------------------------------------------------------------- the model */

interface SetRev {
  rev: number;
  name: string;
  doc: ConfigSetDoc;
  createdAt: number;
  user: { id: string; username: string } | null;
  comment: string | null;
}

interface StoredSet {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  revs: SetRev[];
}

interface Assignment {
  mode: "inherit" | "set" | "none";
  setId: string | null;
}

interface MemberRecord {
  status: SetSyncStatus;
  message: string | null;
  problems: string[];
  appliedRev: number | null;
  setId: string | null;
  syncedAt: number | null;
  jobId: string | null;
  /** A unit a set job is changing: when the job ends. */
  jobEndAt?: number;
}

interface MeshRev {
  rev: number;
  name: string;
  description: string;
  doc: MeshDoc;
  createdAt: number;
}

interface StoredMesh {
  id: string;
  revs: MeshRev[];
  appliedRev: number | null;
  job: { id: string; rev: number; endAt: number } | null;
  updatedAt: number;
}

const last = <T>(xs: T[]): T => xs[xs.length - 1]!;
const EMPTY_MANAGED: SetManaged = { profiles: [], networks: [], blocked: [], fixed: [] };

/* ---------------------------------------------------------------- schedules (the window's state, in its time zone) */

/** Minutes since Sunday 00:00 in [tz] at [t]. */
function weekMinute(t: number, tz: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t));
    const get = (k: string) => parts.find((p) => p.type === k)?.value ?? "";
    const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
    return Math.max(0, day) * 1440 + Number(get("hour")) * 60 + Number(get("minute"));
  } catch {
    const d = new Date(t);
    return d.getUTCDay() * 1440 + d.getUTCHours() * 60 + d.getUTCMinutes();
  }
}

const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** The windows of a schedule in minutes of the week: [open, close) (close may pass the week's end). */
function windows(s: { days: number[]; start: string; end: string }): [number, number][] {
  const a = hm(s.start);
  const b = hm(s.end);
  const dur = b > a ? b - a : b + 1440 - a;
  return s.days.map((d) => [d * 1440 + a, d * 1440 + a + dur]);
}

/** Whether the window is open at [t], and the next opening or closing. */
export function scheduleWindow(s: { days: number[]; start: string; end: string; timezone: string }, t: number): { open: boolean; nextEdgeAt: number | null } {
  const W = 7 * 1440;
  const now = weekMinute(t, s.timezone);
  let open = false;
  let next = Infinity;
  for (const [o, c] of windows(s)) {
    for (const shift of [-W, 0, W]) {
      const oo = o + shift;
      const cc = c + shift;
      if (now >= oo && now < cc) open = true;
      for (const edge of [oo, cc]) if (edge > now && edge - now < next) next = edge - now;
    }
  }
  return { open, nextEdgeAt: Number.isFinite(next) ? t - (t % MIN) + next * MIN : null };
}

/* ---------------------------------------------------------------- the merge (a likeness of applySet) */

const SETTING_KEYS = ["ssid", "channel", "hidden", "maxClients", "bssid", "iface", "wifiMode", "strictIsolation", "band5", "channel5", "txPower", "bandwidth40", "macMode", "engineMode", "bands", "width5", "keepWidth24"];

function base24(gateway: string): string {
  return gateway.split(".").slice(0, 3).join(".");
}

/** The next free /24: in the device's address plan block when it has one, else 192.168.N.0/24. */
function freeSubnet(c: Body, groups: Body[]): string {
  const used = new Set([...groups.map((g) => base24(str(g["gateway"]))), ...arr(c["usbLinks"]).map((l) => base24(str(l["gateway"])))]);
  const block = isObj(c["addressing"]) ? str(c["addressing"]["block"]) : "";
  const m = /^(\d+)\.(\d+)\.(\d+)\.0\/21$/.exec(block);
  if (m) {
    for (let i = 0; i < 8; i++) {
      const b = `${m[1]}.${m[2]}.${Number(m[3]) + i}`;
      if (!used.has(b)) return b;
    }
  }
  for (let n = 10; n <= 250; n += 10) if (!used.has(`192.168.${n}`)) return `192.168.${n}`;
  return "192.168.251";
}

export interface MergeResult {
  config: Body;
  managed: SetManaged;
  problems: string[];
  summary: string[];
  /** Ids of the device's own networks taken over by the set (old → new): its clients follow. */
  renamed: Map<string, string>;
}

/** The set's [doc] merged into device [p]'s configuration (CONFIG-SETS.md 1.3, in short). */
export function mergeSet(p: PhoneModel, doc: ConfigSetDoc, prev: SetManaged, ctx: { site: string; now: number }): MergeResult {
  const platform = p.platform ?? "android";
  const c = clone(p.config);
  let groups = arr(c["groups"]);
  let profiles = arr(c["profiles"]);
  let leases = arr(c["staticLeases"]);
  const summary: string[] = [];
  const problems: string[] = [];
  const renamed = new Map<string, string>();
  const nets = doc.networks.filter((n) => n.platforms.includes(platform));
  const netIds = new Set(nets.map((n) => n.id));
  const profIds = new Set(doc.profiles.map((x) => x.id));
  const open = (s: ConfigSetDoc["schedules"][number]) => scheduleWindow(s, ctx.now).open;

  // 1. stale items of the set
  const stale = groups.filter((g) => FLEET_ID_RE.test(str(g["id"])) && !netIds.has(str(g["id"]))).map((g) => str(g["id"]));
  for (const id of stale) summary.push(`removes network ${str(groups.find((g) => g["id"] === id)?.["name"])}`);
  groups = groups.filter((g) => !stale.includes(str(g["id"])));
  for (const g of groups) g["canReach"] = (Array.isArray(g["canReach"]) ? (g["canReach"] as string[]) : []).filter((x) => !stale.includes(x));
  leases = leases.filter((l) => !stale.includes(str(l["groupId"])));
  const staleP = profiles.filter((x) => FLEET_ID_RE.test(str(x["id"])) && !profIds.has(str(x["id"])));
  for (const x of staleP) summary.push(`removes profile ${str(x["name"])}`);
  profiles = profiles.filter((x) => !staleP.includes(x));

  // 2. networks
  const rename = (from: string, to: string) => {
    renamed.set(from, to);
    for (const g of groups) g["canReach"] = (g["canReach"] as string[]).map((x) => (x === from ? to : x));
    for (const l of leases) if (l["groupId"] === from) l["groupId"] = to;
    for (const u of arr(c["usbLinks"])) if (Array.isArray(u["canReach"])) u["canReach"] = (u["canReach"] as string[]).map((x) => (x === from ? to : x));
  };
  for (const n of nets) {
    let g = groups.find((x) => x["id"] === n.id);
    if (!g) {
      const own = groups.find((x) => !FLEET_ID_RE.test(str(x["id"])) && str(x["name"]).toLowerCase() === n.name.toLowerCase());
      if (own) {
        rename(str(own["id"]), n.id);
        own["id"] = n.id;
        g = own;
        summary.push(`takes over its network ${n.name} (keeps ${base24(str(own["gateway"]))}.0/24)`);
      }
    }
    if (!g) {
      const b = freeSubnet(c, groups);
      g = { id: n.id, gateway: `${b}.1`, prefix: 24, dhcpStart: `${b}.100`, dhcpEnd: `${b}.200`, canReach: [] };
      groups.push(g);
      summary.push(`adds network ${n.name} (${b}.0/24)`);
    }
    const sched = doc.schedules.find((s) => s.enabled && s.target.kind === "network" && s.target.network === n.id);
    const before = JSON.stringify(g);
    Object.assign(g, {
      name: n.name, password: n.password, internet: n.internet, devicesSeeEachOther: n.devicesSeeEachOther, dns1: n.dns1, dns2: n.dns2, leaseHours: n.leaseHours,
      tailscale: n.tailscale, exitNodeIp: n.exitNodeIp, exitNodeName: n.exitNodeName, shareSubnet: n.shareSubnet, enabled: sched ? open(sched) : n.enabled,
    });
    if (platform === "openwrt") {
      g["uplink"] = n.uplink ?? "auto";
      if (n.uplinkStrict !== undefined) g["uplinkStrict"] = n.uplinkStrict;
    } else {
      delete g["uplink"];
      delete g["uplinkStrict"];
    }
    if (before !== JSON.stringify(g) && !summary.some((x) => x.includes(`network ${n.name}`))) summary.push(`changes network ${n.name}`);
  }
  const present = new Set(groups.map((g) => str(g["id"])));
  for (const n of nets) {
    const g = groups.find((x) => x["id"] === n.id)!;
    g["canReach"] = n.canReach.filter((r) => present.has(r));
  }

  // 3. profiles
  const fill = (s: string) => s.replaceAll("{device}", p.name).replaceAll("{mac4}", hash32(`mac4:${p.id}`).toString(16).padStart(4, "0").slice(-4)).replaceAll("{site}", ctx.site);
  for (const sp of doc.profiles) {
    let pr = profiles.find((x) => x["id"] === sp.id);
    if (!pr) {
      const own = profiles.find((x) => !FLEET_ID_RE.test(str(x["id"])) && str(x["name"]).toLowerCase() === sp.name.toLowerCase());
      if (own) {
        if (c["activeProfile"] === own["id"]) c["activeProfile"] = sp.id;
        own["id"] = sp.id;
        pr = own;
        summary.push(`takes over its profile ${sp.name}`);
      }
    }
    if (!pr) {
      pr = { id: sp.id, iface: c["iface"] ?? "swlan0", bssid: macOf(`bssid:${p.id}:${sp.id}`) };
      profiles.push(pr);
      summary.push(`adds profile ${sp.name}`);
    }
    const before = JSON.stringify(pr);
    const ssid = fill(sp.ssid);
    Object.assign(pr, {
      name: sp.name, ssid, channel: sp.channel, hidden: sp.hidden, maxClients: sp.maxClients, strictIsolation: sp.strictIsolation, band5: sp.band5,
      channel5: sp.channel5, txPower: sp.txPower, bandwidth40: sp.bandwidth40,
    });
    if (sp.keepWidth24) pr["keepWidth24"] = true;
    else delete pr["keepWidth24"];
    if (platform === "android") {
      for (const k of ["macMode", "wifiMode", "engineMode"] as const) if (sp[k] !== undefined) pr[k] = sp[k];
    } else {
      if (sp.bands) pr["bands"] = sp.bands;
      if (sp.width5) pr["width5"] = sp.width5;
    }
    if (new TextEncoder().encode(ssid).length > 32) problems.push(`profile ${sp.name}: the Wi-Fi name "${ssid}" is longer than 32 bytes`);
    if (before !== JSON.stringify(pr) && !summary.some((x) => x.includes(`profile ${sp.name}`))) summary.push(`changes profile ${sp.name}`);
  }

  // 4. defaults on the settings in effect and on every profile
  const d = doc.defaults;
  for (const target of [c, ...profiles]) {
    for (const [k, v] of Object.entries(d)) {
      if (v === undefined || k === "tsAutoLogin") continue;
      if ((k === "engineMode" || k === "wifiMode" || k === "macMode") && platform !== "android") continue;
      if ((k === "bands" || k === "width5") && platform !== "openwrt") continue;
      target[k] = v;
    }
    if (d.bandwidth40 !== undefined && !d.keepWidth24) delete target["keepWidth24"];
  }

  // 5. the profile in use
  const sched = doc.schedules.find((s) => s.enabled && s.target.kind === "profile" && open(s) && profiles.some((x) => x["id"] === (s.target as { profile: string }).profile));
  let active = sched ? (sched.target as { profile: string }).profile : (doc.activeProfile ?? str(c["activeProfile"]));
  if (!profiles.some((x) => x["id"] === active)) active = str(profiles[0]?.["id"]);
  if (active !== c["activeProfile"]) summary.push(`uses profile ${str(profiles.find((x) => x["id"] === active)?.["name"])}`);
  c["activeProfile"] = active;
  const inUse = profiles.find((x) => x["id"] === active);
  if (inUse) for (const k of SETTING_KEYS) if (inUse[k] !== undefined) c[k] = inUse[k];
  if (inUse && !inUse["keepWidth24"]) delete c["keepWidth24"];

  // 6. clients
  const prevBlocked = new Set(prev.blocked.map(normMac));
  const setBlocked = doc.clients.blocked.map((b) => normMac(b.mac));
  const own = (Array.isArray(c["blockedMacs"]) ? (c["blockedMacs"] as string[]) : []).filter((m) => !prevBlocked.has(normMac(m)) || setBlocked.includes(normMac(m)));
  const blocked = [...own];
  for (const m of setBlocked) if (!blocked.some((x) => normMac(x) === m)) {
    blocked.push(m);
    summary.push(`blocks ${m}`);
  }
  c["blockedMacs"] = blocked;
  const setFixed = new Set(doc.clients.fixed.map((f) => normMac(f.mac)));
  leases = leases.filter((l) => !(prev.fixed.map(normMac).includes(normMac(str(l["mac"]))) && !setFixed.has(normMac(str(l["mac"])))));
  const fixedHere: string[] = [];
  for (const f of doc.clients.fixed) {
    const g = groups.find((x) => x["id"] === f.network);
    if (!g) continue;
    const ip = `${base24(str(g["gateway"]))}.${f.host}`;
    const had = leases.find((l) => normMac(str(l["mac"])) === normMac(f.mac));
    leases = leases.filter((l) => normMac(str(l["mac"])) !== normMac(f.mac));
    if (leases.some((l) => l["ip"] === ip)) problems.push(`fixed address ${f.mac}: .${f.host} is used by another client on ${str(g["name"])}`);
    leases.push({ mac: normMac(f.mac), groupId: f.network, ip, label: f.label });
    if (!had || had["ip"] !== ip) summary.push(`fixes ${f.label || f.mac} at ${ip}`);
    fixedHere.push(f.mac);
  }

  // 7. problems
  if (groups.length > 8) problems.push(`${groups.length} networks: at most 8`);
  const pws = new Map<string, string>();
  for (const g of groups) {
    const pw = str(g["password"]);
    if (pw && pws.has(pw)) problems.push(`networks ${pws.get(pw)} and ${str(g["name"])} have the same password`);
    pws.set(pw, str(g["name"]));
  }
  c["groups"] = groups;
  c["profiles"] = profiles;
  c["staticLeases"] = leases;
  return {
    config: c,
    managed: {
      profiles: doc.profiles.map((x) => x.id).filter((id) => profiles.some((x) => x["id"] === id)),
      networks: nets.map((n) => n.id),
      blocked: setBlocked,
      fixed: fixedHere,
    },
    problems,
    summary,
    renamed,
  };
}

/** What a set's HaLow config changes on unit [u]: the paths whose value differs. */
function unitPaths(u: UnitModel, doc: ConfigSetDoc): string[] {
  const out: string[] = [];
  for (const [path, value] of leafPaths(doc.halow.config)) if (JSON.stringify(getPath(u.config ?? {}, path)) !== JSON.stringify(value)) out.push(path);
  return out;
}

/* ---------------------------------------------------------------- the mesh planner (a likeness of planMesh) */

function meshNumbers(doc: MeshDoc): Map<string, number> {
  const nums = new Map<string, number>();
  const used = new Set(doc.members.filter((m) => m.role === "gateway" && m.gw).map((m) => m.gw!));
  for (const m of doc.members) {
    if (m.role !== "gateway") continue;
    if (m.gw) nums.set(m.nodeId, m.gw);
    else {
      let k = 1;
      while (used.has(k)) k++;
      used.add(k);
      nums.set(m.nodeId, k);
    }
  }
  return nums;
}

/** What a member gets, by key path (the password masked; halow.mesh_peers one list of 4). */
function meshTarget(d: MeshDoc, m: MeshDoc["members"][number], k: number | null): Record<string, unknown> {
  const t: Record<string, unknown> = {
    "halow.region": d.region, "halow.channel": d.channel, "halow.bw": d.bw, "halow.ssid": d.ssid,
    ...(d.open ? { "halow.open": true } : { "halow.pass": SECRET_MASK, "halow.open": false }),
    ...(d.txPower !== undefined ? { "halow.tx_power_dbm": d.txPower } : {}),
    "halow.mesh_peers": [0, 1, 2, 3].map((i) => (d.restrictPeers && m.peers?.[i] ? macOf(`halow:${m.peers[i]}`) : "")),
  };
  const b = /^(\d+\.\d+\.\d+)\.0\/24$/.exec(d.subnet)?.[1] ?? "0.0.0";
  if (m.role === "gateway" && k) {
    const [lo, hi] = meshGatewayPool(k);
    Object.assign(t, {
      "halow.mode": "mesh_gw", "halow.mesh_gw_id": k, "halow.mesh_prio": m.prio ?? 5, "halow.lan.ip": `${b}.${k}`, "halow.lan.mask": "255.255.255.0",
      "halow.lan.dhcp": true, "halow.lan.dhcp_start": `${b}.${lo}`, "halow.lan.dhcp_end": `${b}.${hi}`, "halow.lan.nat": true, "sys.dns_proxy": true,
    });
  } else {
    Object.assign(t, { "halow.mode": "mesh_point", "halow.mesh_select": m.select ?? "auto", "halow.mesh_failback_s": m.failbackS ?? 60, "halow.fail_s": m.failS ?? 40, "sys.dns_proxy": (m.select ?? "auto") !== "off" });
  }
  return t;
}

function meshPlan(doc: MeshDoc, units: UnitModel[], appliedDoc: MeshDoc | null, otherMeshOf: (nodeId: string) => string | null): DemoMeshPlan {
  const problems: string[] = [];
  const warnings: string[] = [];
  const gws = doc.members.filter((m) => m.role === "gateway");
  if (doc.members.length && gws.length === 0) problems.push("the mesh has no gateway");
  if (gws.length > 4) problems.push("more than 4 gateways");
  const nums = new Map<string, number>();
  const used = new Set(gws.filter((m) => m.gw).map((m) => m.gw!));
  for (const m of gws) {
    if (m.gw) {
      if ([...nums.values()].includes(m.gw)) problems.push(`two gateways have number ${m.gw}`);
      nums.set(m.nodeId, m.gw);
      continue;
    }
    let k = 1;
    while (used.has(k)) k++;
    used.add(k);
    nums.set(m.nodeId, k);
  }
  if (!(regionChannels(doc.region) ?? []).some((c) => c.ch === doc.channel && c.bw === doc.bw)) problems.push(`channel ${doc.channel} at ${doc.bw} MHz is not in region ${doc.region}'s table`);
  const base = /^(\d+\.\d+\.\d+)\.0\/24$/.exec(doc.subnet)?.[1] ?? null;
  if (!base || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(doc.subnet)) problems.push(`${doc.subnet} is not a private /24`);
  const appliedNums = appliedDoc ? meshNumbers(appliedDoc) : new Map<string, number>();
  const planUnits: MeshPlanUnit[] = doc.members.map((m) => {
    const u = units.find((x) => x.id === m.nodeId);
    const k = m.role === "gateway" ? nums.get(m.nodeId) ?? null : null;
    const target = meshTarget(doc, m, k);
    const am = appliedDoc?.members.find((x) => x.nodeId === m.nodeId);
    const before = am ? meshTarget(appliedDoc!, am, am.role === "gateway" ? appliedNums.get(am.nodeId) ?? null : null) : {};
    const changes = Object.keys(target).filter((p) => JSON.stringify(before[p]) !== JSON.stringify(target[p]));
    const up: string[] = [];
    const uw: string[] = [];
    if (!u) up.push("the server doesn't know this unit");
    else {
      if ((u.board ?? "") !== "rc32") up.push("only RC32 units can mesh");
      else if (u.backend && u.backend !== "heltec") up.push("its HaLow build has no mesh");
      if (!u.manageable) up.push("read-only: the server can't change it");
      if (!u.online) uw.push("offline: the job waits for it, and fails if it doesn't come back");
      const other = otherMeshOf(m.nodeId);
      if (other) up.push(`already in mesh ${other}`);
    }
    if (m.role === "point" && m.select && /^[1-4]$/.test(m.select) && ![...nums.values()].includes(Number(m.select))) up.push(`prefers gateway ${m.select}, which no gateway has`);
    if ((m.peers?.length ?? 0) > 4) up.push("more than 4 peers");
    problems.push(...up.map((p) => `${u?.name ?? m.nodeId}: ${p}`));
    return {
      nodeId: m.nodeId, name: u?.name ?? m.nodeId, role: m.role, gw: k, ip: k && base ? `${base}.${k}` : null,
      pool: k && base ? [`${base}.${meshGatewayPool(k)[0]}`, `${base}.${meshGatewayPool(k)[1]}`] : null,
      target, changes, problems: up, warnings: uw,
    };
  });
  const points = doc.members.length - gws.length;
  if (gws.length && points > gws.length * 8) warnings.push(`${points} points on ${gws.length} gateway(s): the firmware lists 8 points per gateway`);
  for (const u of planUnits) warnings.push(...u.warnings.map((w) => `${u.name}: ${w}`));
  // the guard rules a mesh change hits: its mesh keys always, the radio when the mode, network or channel moves
  const changed = new Set(planUnits.flatMap((u) => u.changes));
  const guard: GuardHit[] = [];
  const meshPaths = [...changed].filter((p) => p.startsWith("halow.mesh_") || p === "halow.fail_s");
  const radioPaths = [...changed].filter((p) => /^halow\.(mode|ssid|pass|open|region|channel|bw|tx_power_dbm)$/.test(p));
  if (meshPaths.length) guard.push({ rule: "halow-mesh", paths: meshPaths, reason: GUARD_REASONS["halow-mesh"] });
  if (radioPaths.length) guard.push({ rule: "halow-radio", paths: radioPaths, reason: GUARD_REASONS["halow-radio"] });
  return { ok: problems.length === 0, problems, warnings, units: planUnits, guard, timers: { gateway: 240, point: 480 } };
}

function riverMeshDoc(rev: 1 | 2 | 3): MeshDoc {
  return {
    region: "US",
    channel: rev === 3 ? 38 : 34,
    bw: 2,
    ssid: "RIVER-MESH",
    pass: "river-mesh-demo-pass",
    open: false,
    subnet: "192.168.160.0/24",
    restrictPeers: false,
    members: [
      { nodeId: UNIT_GATE, role: "gateway", gw: 1, prio: 3 },
      ...(rev === 3 ? [{ nodeId: UNIT_DEPOT, role: "gateway" as const, gw: 2, prio: 5 }] : []),
      { nodeId: UNIT_MESH_A, role: "point", select: "auto", failbackS: 60, failS: 40 },
      { nodeId: UNIT_MESH_B, role: "point", select: rev === 1 ? "auto" : "1", failbackS: 60, failS: 40 },
      ...(rev >= 2 ? [{ nodeId: UNIT_PIER, role: "point" as const, select: "auto" as const, failbackS: 120, failS: 60 }] : []),
    ],
  };
}

/* ---------------------------------------------------------------- the backend part */

export class DemoConfigSets {
  sets: StoredSet[] = [];
  meshes: StoredMesh[] = [];
  private assign = new Map<string, Assignment>();
  private siteSet = new Map<string, string | null>();
  private records = new Map<string, MemberRecord>();
  private managed = new Map<string, SetManaged>();
  private edges = new Map<string, { lastEdgeAt: number | null; reached: number; waiting: number }>();
  private manual = new Map<string, number>();

  constructor(
    private w: World,
    private jobs: DemoJobs,
    private audit: (action: string, targetType: string | null, targetId: string | null, summary: string, details?: unknown) => void,
    /** Stores a configuration the server sends a device (the access policy's share and the address plan's block kept), and tells the live socket. */
    private persist: (p: PhoneModel, config: Body, comment: string) => void,
    private pushUnit: (u: UnitModel) => void,
    now: number = Date.now(),
  ) {
    const by = { id: w.me.id, username: w.me.username };
    const olga = w.users.find((u) => u.username === "olga");
    const byOlga = olga ? { id: olga.id, username: olga.username } : by;
    this.sets = [
      { id: SET_BASELINE, name: "Fleet baseline", description: "What every device and unit gets unless its site or itself names another set.", isDefault: true,
        revs: [{ rev: 1, name: "Fleet baseline", doc: baselineDoc(), createdAt: now - 20 * DAY, user: by, comment: "Lost tablet blocked; NTP for the units" }] },
      { id: SET_PARK, name: "Park crew", description: "The park's phones and HaLow units: the Park profile, the guest network and its hours.", isDefault: false,
        revs: [
          { rev: 1, name: "Park crew", doc: parkDoc(1), createdAt: now - 9 * DAY, user: by, comment: "Guests network for the whole park" },
          { rev: 2, name: "Park crew", doc: parkDoc(2), createdAt: now - 26 * HOUR, user: byOlga, comment: "Guests: 4 h leases; event nights (off for now)" },
        ] },
      { id: SET_RIVER, name: "River ops", description: "The van's own crew network and profile.", isDefault: false,
        revs: [{ rev: 1, name: "River ops", doc: riverDoc(), createdAt: now - 4 * DAY, user: byOlga, comment: null }] },
    ];
    w.configSetOf = (p) => {
      const set = this.resolve("d", p.id, p.siteId).set;
      if (!set) return null;
      const doc = last(set.revs).doc;
      return { id: set.id, name: set.name, choosesProfile: doc.activeProfile !== null || scheduleEffect(doc, new Date()).profile !== null };
    };
    this.siteSet.set(SITE_NORTH, SET_PARK);
    this.siteSet.set(SITE_RIVER, null);
    this.assign.set(`d:${PHONE_VAN}`, { mode: "set", setId: SET_RIVER });
    // the ESP32 device and the boards it sets itself follow no set
    for (const key of [`d:${DEVICE_P4}`, ...w.units.filter((u) => u.phoneId === DEVICE_P4).map((u) => `u:${u.id}`)]) this.assign.set(key, { mode: "none", setId: null });

    // the members' states: most in sync, a few showing what else can happen
    const rec = (status: SetSyncStatus, setId: string, appliedRev: number | null, message: string | null = null, problems: string[] = [], syncedAt = now - 50 * MIN) =>
      ({ status, setId, appliedRev, message, problems, syncedAt, jobId: null });
    this.records.set(`d:${PHONE_FIELD}`, rec("in-sync", SET_PARK, 2, null, [], now - 26 * HOUR));
    this.records.set(`d:${PHONE_SPARE}`, rec("pending", SET_PARK, null, "offline: it gets the set when it comes back", [], 0));
    this.records.set(`d:${PHONE_VAN}`, rec("drift", SET_RIVER, 1, "the profile River was changed on the tablet: it is put back at the next sync"));
    this.records.set(`d:${PHONE_CAR}`, rec("in-sync", SET_BASELINE, 1));
    this.records.set(`d:${ROUTER_DEPOT}`, rec("in-sync", SET_BASELINE, 1));
    this.records.set(`u:${UNIT_BASE}`, rec("in-sync", SET_PARK, 2));
    this.records.set(`u:${UNIT_PATROL}`, rec("in-sync", SET_PARK, 2));
    this.records.set(`u:${UNIT_BASE2}`, rec("failed", SET_PARK, 1, "the unit is not paired: the server can't send it a signed change with a revert timer (pair it on its page)", [], now - 26 * HOUR));
    this.records.set(`u:${UNIT_OLD}`, rec("pending", SET_PARK, null, "read-only: it needs HaLowRouter 1.9 for changes from the server", [], 0));
    this.records.set(`u:${UNIT_GATE}`, rec("in-sync", SET_BASELINE, 1));
    this.records.set(`u:${UNIT_MESH_A}`, rec("in-sync", SET_BASELINE, 1));
    this.records.set(`u:${UNIT_MESH_B}`, rec("drift", SET_BASELINE, 1, "sys.ntp was changed on the unit: it is put back at the next round"));
    this.records.set(`u:${UNIT_PIER}`, rec("pending", SET_BASELINE, 1, "offline: changed when it comes back", [], now - 3 * HOUR - 10 * MIN));
    this.records.set(`u:${UNIT_DEPOT}`, rec("in-sync", SET_BASELINE, 1));

    // the online members that follow a set already carry its items (applied when they last synced)
    for (const p of w.phones) {
      const r = this.records.get(`d:${p.id}`);
      if (!p.online || !r || (r.status !== "in-sync" && r.status !== "drift")) continue;
      const set = this.resolve("d", p.id, p.siteId).set;
      if (!set) continue;
      const m = mergeSet(p, last(set.revs).doc, EMPTY_MANAGED, { site: this.siteName(p.siteId), now });
      this.renameClients(p, m.renamed);
      p.config = m.config;
      if (p.history[0]) {
        const r0 = storeRevision(w, p, m.config, "server", `Config set ${set.name}, revision ${last(set.revs).rev}`, "from its config set");
        r0.createdAt = r.syncedAt ?? now - HOUR;
        r0.user = null;
      }
      this.managed.set(p.id, m.managed);
    }
    for (const u of w.units) {
      const r = this.records.get(`u:${u.id}`);
      if (!u.config || !r || r.status !== "in-sync") continue;
      const set = this.resolve("u", u.id, u.siteId).set;
      if (!set) continue;
      for (const [path, value] of leafPaths(last(set.revs).doc.halow.config)) setPath(u.config, path, clone(value));
    }

    // the river mesh: revisions 1 and 2 applied, revision 3 (a second gateway, channel 38) saved, not applied
    this.meshes = [
      {
        id: MESH_RIVER,
        revs: [
          { rev: 1, name: "River mesh", description: "Along the river from the van to the pier.", doc: riverMeshDoc(1), createdAt: now - 15 * DAY },
          { rev: 2, name: "River mesh", description: "Along the river from the van to the pier.", doc: riverMeshDoc(2), createdAt: now - 6 * DAY },
          { rev: 3, name: "River mesh", description: "Along the river from the van to the pier.", doc: riverMeshDoc(3), createdAt: now - 2 * HOUR },
        ],
        appliedRev: 2,
        job: null,
        updatedAt: now - 2 * HOUR,
      },
    ];
    this.edges.set("fpk0000003", { lastEdgeAt: null, reached: 3, waiting: 1 });
  }

  /* ---------------------------------------------------------------- who follows what */

  private set(id: string | null | undefined): StoredSet | undefined {
    return this.sets.find((s) => s.id === id);
  }

  private siteName(siteId: string | null): string {
    return this.w.sites.find((s) => s.id === siteId)?.name ?? "";
  }

  private resolve(kind: "d" | "u", id: string, siteId: string | null): { set: StoredSet | null; via: ConfigSetVia; mode: Assignment["mode"] } {
    const a = this.assign.get(`${kind}:${id}`) ?? { mode: "inherit", setId: null };
    if (a.mode === "none") return { set: null, via: "none", mode: "none" };
    if (a.mode === "set") {
      const s = this.set(a.setId);
      if (s) return { set: s, via: kind === "d" ? "device" : "unit", mode: "set" };
    }
    const siteSet = siteId ? this.set(this.siteSet.get(siteId) ?? null) : undefined;
    if (siteSet) return { set: siteSet, via: "site", mode: a.mode };
    const def = this.sets.find((s) => s.isDefault) ?? null;
    return { set: def, via: def ? "default" : "none", mode: a.mode };
  }

  private record(kind: "d" | "u", id: string, set: StoredSet | null, online: boolean): MemberRecord {
    const r = this.records.get(`${kind}:${id}`);
    if (r && r.setId === set?.id) {
      // a set job that has ended: the unit is in sync
      if (r.status === "syncing" && r.jobEndAt !== undefined && Date.now() >= r.jobEndAt) {
        r.status = "in-sync";
        r.message = null;
        r.syncedAt = r.jobEndAt;
      }
      return r;
    }
    if (!set) return { status: "none", message: null, problems: [], appliedRev: null, setId: null, syncedAt: null, jobId: null };
    return online
      ? { status: "in-sync", message: null, problems: [], appliedRev: last(set.revs).rev, setId: set.id, syncedAt: this.w.t0, jobId: null }
      : { status: "pending", message: "offline: it gets the set when it comes back", problems: [], appliedRev: null, setId: set.id, syncedAt: null, jobId: null };
  }

  private devicesOf(set: StoredSet): PhoneModel[] {
    return this.w.phones.filter((p) => this.resolve("d", p.id, p.siteId).set?.id === set.id);
  }

  private unitsOf(set: StoredSet): UnitModel[] {
    return this.w.units.filter((u) => this.resolve("u", u.id, u.siteId).set?.id === set.id);
  }

  private deviceState(p: PhoneModel): SetDeviceState {
    const r = this.resolve("d", p.id, p.siteId);
    const rec = this.record("d", p.id, r.set, p.online);
    return {
      deviceId: p.id, name: p.name, platform: p.platform ?? "android", online: p.online, via: r.via, siteName: this.siteName(p.siteId) || null,
      status: rec.status, message: rec.message, problems: rec.problems, appliedRev: rec.appliedRev, syncedAt: iso(rec.syncedAt),
    };
  }

  private unitState(u: UnitModel): SetUnitState {
    const r = this.resolve("u", u.id, u.siteId);
    const rec = this.record("u", u.id, r.set, u.online);
    return {
      nodeId: u.id, name: u.name, board: u.board, online: u.online, via: r.via, siteName: this.siteName(u.siteId) || null,
      status: rec.status, message: rec.message, jobId: rec.jobId, appliedRev: rec.appliedRev, syncedAt: iso(rec.syncedAt),
    };
  }

  /* ---------------------------------------------------------------- views */

  private counts(doc: ConfigSetDoc): ConfigSetSummary["counts"] {
    return {
      profiles: doc.profiles.length, networks: doc.networks.length, blocked: doc.clients.blocked.length, fixed: doc.clients.fixed.length,
      schedules: doc.schedules.length, defaults: Object.values(doc.defaults).filter((v) => v !== undefined).length, halowPaths: leafPaths(doc.halow.config).size,
    };
  }

  summary(s: StoredSet): ConfigSetSummary {
    const r = last(s.revs);
    const states = [...this.devicesOf(s).map((p) => this.deviceState(p)), ...this.unitsOf(s).map((u) => this.unitState(u))];
    const status: ConfigSetStatusCounts = { inSync: 0, pending: 0, syncing: 0, drift: 0, failed: 0 };
    for (const x of states) {
      if (x.status === "in-sync") status.inSync++;
      else if (x.status === "pending") status.pending++;
      else if (x.status === "syncing") status.syncing++;
      else if (x.status === "drift") status.drift++;
      else if (x.status === "failed") status.failed++;
    }
    return {
      id: s.id, name: s.name, description: s.description, isDefault: s.isDefault, rev: r.rev, updatedAt: iso(r.createdAt)!, updatedBy: r.user,
      devices: this.devicesOf(s).length, units: this.unitsOf(s).length, sites: [...this.siteSet.values()].filter((x) => x === s.id).length, status, counts: this.counts(r.doc),
    };
  }

  /** The document with its secrets masked (network passwords, the HaLow secrets). */
  private maskedDoc(doc: ConfigSetDoc): ConfigSetDoc {
    const d = clone(doc);
    for (const n of d.networks) n.password = SECRET_MASK;
    for (const path of ["wifi.sta_pass", "lora.link.key"]) if (typeof getPath(d.halow.config, path) === "string") setPath(d.halow.config, path, SECRET_MASK);
    return d;
  }

  view(s: StoredSet): ConfigSetView {
    return {
      ...this.summary(s),
      doc: this.maskedDoc(last(s.revs).doc),
      members: {
        devices: this.devicesOf(s).map((p) => this.deviceState(p)),
        units: this.unitsOf(s).map((u) => this.unitState(u)),
        sites: this.w.sites.filter((x) => this.siteSet.get(x.id) === s.id).map((x) => ({ id: x.id, name: x.name })),
      },
    };
  }

  /* ---------------------------------------------------------------- the document a request sends */

  /** [input] with its masks and `{ generate: true }` resolved against [prev], and an id on every item. */
  private resolveDoc(input: ConfigSetDocInput, prev: ConfigSetDoc | null, generate: (id: string) => string): ConfigSetDoc {
    const ids = new Set<string>();
    const id = (given: string | undefined) => {
      let x = given;
      while (!x || ids.has(x)) x = `f${hash32(`${Math.random()}`).toString(36).padStart(9, "0").slice(0, 9)}`;
      ids.add(x);
      return x;
    };
    const doc: ConfigSetDoc = {
      profiles: input.profiles.map((p) => ({ ...p, id: id(p.id) })),
      activeProfile: input.activeProfile,
      networks: input.networks.map((n) => {
        const nid = id(n.id);
        const before = prev?.networks.find((x) => x.id === nid)?.password;
        const password = typeof n.password === "object" ? generate(nid) : n.password === SECRET_MASK ? before ?? generate(nid) : n.password;
        return { ...n, id: nid, password };
      }),
      clients: clone(input.clients),
      defaults: clone(input.defaults),
      schedules: input.schedules.map((s) => ({ ...s, id: id(s.id) })),
      halow: { config: clone(input.halow.config) },
    };
    for (const path of ["wifi.sta_pass", "lora.link.key"]) {
      if (getPath(doc.halow.config, path) === SECRET_MASK) setPath(doc.halow.config, path, getPath(prev?.halow.config ?? {}, path) ?? "");
    }
    return doc;
  }

  /** The set's own problems (nothing is saved while there is one). */
  private docProblems(doc: ConfigSetDoc): string[] {
    const out: string[] = [];
    const seen = new Map<string, string>();
    for (const n of doc.networks) {
      if (seen.has(n.password)) out.push(`networks ${seen.get(n.password)} and ${n.name} have the same password`);
      seen.set(n.password, n.name);
    }
    for (const path of leafPaths(doc.halow.config).keys()) {
      const p = setHalowPathProblem(path) ?? templatePathProblem(path);
      if (p) out.push(`HaLow units: ${path}: ${p}`);
    }
    const netIds = new Set(doc.networks.map((n) => n.id));
    for (const f of doc.clients.fixed) if (!netIds.has(f.network)) out.push(`fixed address ${f.mac}: no such network in the set`);
    if (doc.activeProfile && !doc.profiles.some((p) => p.id === doc.activeProfile)) out.push("the profile in use is not one of the set's");
    return out;
  }

  /* ---------------------------------------------------------------- sync */

  private syncDevice(set: StoredSet, p: PhoneModel, retryFailed: boolean, now: number): ConfigSetSyncResult["devices"][number] {
    const key = `d:${p.id}`;
    const rev = last(set.revs);
    if (!p.online) {
      this.records.set(key, { status: "pending", message: "offline: it gets the set when it comes back", problems: [], appliedRev: this.records.get(key)?.appliedRev ?? null, setId: set.id, syncedAt: null, jobId: null });
      return { deviceId: p.id, name: p.name, result: "pending", message: "offline: it gets the set when it comes back" };
    }
    const prevRec = this.records.get(key);
    if (prevRec?.status === "failed" && prevRec.setId === set.id && prevRec.appliedRev === rev.rev && !retryFailed) {
      return { deviceId: p.id, name: p.name, result: "failed", message: prevRec.message };
    }
    const prev = this.managed.get(p.id) ?? EMPTY_MANAGED;
    const m = mergeSet(p, rev.doc, prev, { site: this.siteName(p.siteId), now });
    if (m.problems.length) {
      this.records.set(key, { status: "failed", message: "the set doesn't fit this device: it keeps its configuration", problems: m.problems, appliedRev: prevRec?.appliedRev ?? null, setId: set.id, syncedAt: now, jobId: null });
      return { deviceId: p.id, name: p.name, result: "failed", message: m.problems.join("; ") };
    }
    const changed = revOf(m.config) !== revOf(p.config);
    if (changed) {
      this.renameClients(p, m.renamed);
      this.persist(p, m.config, `Config set ${set.name}, revision ${rev.rev}`);
    }
    if (rev.doc.defaults.tsAutoLogin !== undefined && p.platform === "openwrt") p.tsAutoLogin = rev.doc.defaults.tsAutoLogin;
    this.managed.set(p.id, m.managed);
    this.records.set(key, { status: "in-sync", message: null, problems: [], appliedRev: rev.rev, setId: set.id, syncedAt: now, jobId: null });
    return { deviceId: p.id, name: p.name, result: changed ? "pushed" : "unchanged", message: changed ? m.summary.slice(0, 4).join("; ") || null : null };
  }

  /** A unit's sync: unchanged, pending (offline, read-only), or the paths a set job changes (started by [syncUnits]). */
  private unitSync(set: StoredSet, u: UnitModel): { result: ConfigSetSyncResult["units"][number]; paths: string[] } {
    const key = `u:${u.id}`;
    const rev = last(set.revs);
    const paths = unitPaths(u, rev.doc);
    const keep = this.records.get(key)?.appliedRev ?? null;
    if (!u.online) {
      this.records.set(key, { status: "pending", message: "offline: changed when it comes back", problems: [], appliedRev: keep, setId: set.id, syncedAt: null, jobId: null });
      return { result: { nodeId: u.id, name: u.name, result: "pending", message: "offline" }, paths: [] };
    }
    if (!u.manageable || !u.config) {
      this.records.set(key, { status: "pending", message: "read-only: it needs HaLowRouter 1.9 for changes from the server", problems: [], appliedRev: keep, setId: set.id, syncedAt: null, jobId: null });
      return { result: { nodeId: u.id, name: u.name, result: "pending", message: "read-only" }, paths: [] };
    }
    if (paths.length === 0) {
      this.records.set(key, { status: "in-sync", message: null, problems: [], appliedRev: rev.rev, setId: set.id, syncedAt: Date.now(), jobId: null });
      return { result: { nodeId: u.id, name: u.name, result: "unchanged", message: null }, paths: [] };
    }
    return { result: { nodeId: u.id, name: u.name, result: "job", message: paths.join(", ") }, paths };
  }

  /** Syncs [units] with [set]: the ones that differ get one set job (waves of 2), started by the system unless [manual]. */
  private syncUnits(set: StoredSet, units: UnitModel[], manual: boolean, now: number): { results: ConfigSetSyncResult["units"]; jobId: string | null } {
    const rev = last(set.revs);
    const out = units.map((u) => ({ u, ...this.unitSync(set, u) }));
    const changing = out.filter((x) => x.paths.length > 0);
    if (!changing.length) return { results: out.map((x) => x.result), jobId: null };
    const job = this.jobs.startSetJob({ setId: set.id, setRev: rev.rev, setName: set.name, manual, units: changing.map((x) => ({ nodeId: x.u.id, paths: x.paths })) }, now);
    for (const x of changing) {
      const next = clone(x.u.config!);
      for (const p of x.paths) setPath(next, p, clone(getPath(rev.doc.halow.config, p)));
      storeRevision(this.w, x.u, next, "server", `Config set ${set.name}, revision ${rev.rev}`, x.paths.join(", "));
      this.records.set(`u:${x.u.id}`, { status: "syncing", message: `job #${job.id} is changing ${x.paths.join(", ")}`, problems: [], appliedRev: rev.rev, setId: set.id, syncedAt: now, jobId: job.id, jobEndAt: job.endAt });
      this.pushUnit(x.u);
    }
    return { results: out.map((x) => x.result), jobId: job.id };
  }

  /** Syncs the set's members (or the chosen ones). */
  sync(set: StoredSet, only: { deviceIds?: string[]; nodeIds?: string[] } | null, retryFailed: boolean, now = Date.now(), manual = false): ConfigSetSyncResult {
    const devices = this.devicesOf(set).filter((p) => !only || (only.deviceIds ?? []).includes(p.id));
    const units = this.unitsOf(set).filter((u) => !only || (only.nodeIds ?? []).includes(u.id));
    const u = this.syncUnits(set, units, manual, now);
    return { devices: devices.map((p) => this.syncDevice(set, p, retryFailed, now)), units: u.results, jobId: u.jobId };
  }

  /** A device that leaves its set: the set's profiles and networks stay as its own (new ids). */
  private release(p: PhoneModel): void {
    const m = this.managed.get(p.id);
    if (!m) return;
    const c = clone(p.config);
    const groups = arr(c["groups"]);
    const profiles = arr(c["profiles"]);
    let gn = 1;
    let pn = 1;
    for (const id of m.networks) {
      const g = groups.find((x) => x["id"] === id);
      if (!g) continue;
      while (groups.some((x) => x["id"] === `g${gn}`)) gn++;
      const to = `g${gn}`;
      g["id"] = to;
      for (const x of groups) x["canReach"] = (Array.isArray(x["canReach"]) ? (x["canReach"] as string[]) : []).map((r) => (r === id ? to : r));
      for (const l of arr(c["staticLeases"])) if (l["groupId"] === id) l["groupId"] = to;
    }
    for (const id of m.profiles) {
      const x = profiles.find((y) => y["id"] === id);
      if (!x) continue;
      while (profiles.some((y) => y["id"] === `p${pn}`)) pn++;
      if (c["activeProfile"] === id) c["activeProfile"] = `p${pn}`;
      x["id"] = `p${pn}`;
    }
    this.managed.delete(p.id);
    if (p.online) this.persist(p, c, "Left its config set: its items stay as its own");
  }

  private renameClients(p: PhoneModel, renamed: Map<string, string>): void {
    for (const cl of p.clients) {
      const to = renamed.get(cl.groupId);
      if (to) cl.groupId = to;
    }
  }

  /**
   * A configuration saved on a device's page goes through the same merge (the server's keepSet): the set's items
   * stay as the set says.
   */
  keepSet(p: PhoneModel, config: Body, now = Date.now()): Body {
    const set = this.resolve("d", p.id, p.siteId).set;
    if (!set || !this.managed.has(p.id)) return config;
    return mergeSet({ ...p, config }, last(set.revs).doc, this.managed.get(p.id)!, { site: this.siteName(p.siteId), now }).config;
  }

  /* ---------------------------------------------------------------- routes */

  /** /config-sets… */
  handleSets(m: string, seg: string[], b: Body, now = Date.now()): Answer {
    if (seg.length === 0) {
      if (m === "GET") return ok({ sets: this.sets.map((s) => this.summary(s)) });
      if (m === "POST") return this.create(b, now);
      return notFound(`no route ${m} /config-sets`);
    }
    const set = this.set(seg[0]);
    if (!set) return notFound("no such config set");
    const sub = seg.slice(1).join("/");
    if (sub === "" && m === "GET") return ok({ set: this.view(set) });
    if (sub === "" && m === "PUT") return this.put(set, b, now);
    if (sub === "" && m === "DELETE") return this.remove(set, now);
    if (sub === "default" && m === "POST") {
      for (const s of this.sets) s.isDefault = s.id === set.id;
      this.audit("config_set.default", "config_set", set.id, `made ${set.name} the default config set`);
      this.sync(set, null, false, now);
      return ok({ sets: this.sets.map((s) => this.summary(s)) });
    }
    if (sub === "check" && m === "POST") return this.check(set, b, now);
    if (sub === "sync" && m === "POST") {
      const p = configSetSyncSchema.safeParse(b);
      if (!p.success) return zodFail(p.error.issues);
      const only = p.data.deviceIds || p.data.nodeIds ? { deviceIds: p.data.deviceIds ?? [], nodeIds: p.data.nodeIds ?? [] } : null;
      const r = this.sync(set, only, true, now, true);
      this.audit("config_set.sync", "config_set", set.id, `synced ${r.devices.length} device(s) and ${r.units.length} unit(s) with ${set.name}`);
      return ok(r);
    }
    if (sub === "revisions" && m === "GET") {
      return ok({ revisions: set.revs.map((r) => ({ rev: r.rev, name: r.name, createdAt: iso(r.createdAt)!, user: r.user, comment: r.comment })) });
    }
    if (seg[1] === "revisions" && seg[2] && m === "GET") {
      const r = set.revs.find((x) => x.rev === Number(seg[2]));
      if (!r) return notFound("no such revision");
      return ok({ revision: { rev: r.rev, name: r.name, createdAt: iso(r.createdAt)!, user: r.user, comment: r.comment, doc: this.maskedDoc(r.doc) } });
    }
    if (sub === "rollback" && m === "POST") {
      const p = configSetRollbackSchema.safeParse(b);
      if (!p.success) return zodFail(p.error.issues);
      const cur = last(set.revs);
      if (p.data.baseRev !== cur.rev) return fail(409, "conflict", "the set changed since you loaded it; reload and try again", { rev: cur.rev });
      const target = set.revs.find((x) => x.rev === p.data.rev);
      if (!target) return notFound("no such revision");
      set.revs.push({ rev: cur.rev + 1, name: set.name, doc: clone(target.doc), createdAt: now, user: { id: this.w.me.id, username: this.w.me.username }, comment: `rollback to revision ${target.rev}` });
      this.audit("config_set.rollback", "config_set", set.id, `rolled ${set.name} back to revision ${target.rev}`);
      const sync = this.sync(set, null, false, now);
      return ok({ set: this.view(set), sync });
    }
    if (sub === "schedules" && m === "GET") {
      const doc = last(set.revs).doc;
      const states: ScheduleState[] = doc.schedules.map((s) => {
        const win = scheduleWindow(s, now);
        const e = this.edges.get(s.id) ?? { lastEdgeAt: null, reached: 0, waiting: 0 };
        return { scheduleId: s.id, name: s.name, enabled: s.enabled, open: s.enabled && win.open, lastEdgeAt: iso(e.lastEdgeAt), nextEdgeAt: s.enabled ? iso(win.nextEdgeAt) : null, reached: e.reached, waiting: e.waiting };
      });
      return ok({ schedules: states });
    }
    return notFound(`no route ${m} /config-sets/:id/${sub}`);
  }

  private create(b: Body, now: number): Answer {
    const p = configSetCreateSchema.safeParse(b);
    if (!p.success) return zodFail(p.error.issues);
    if (this.sets.some((s) => s.name.toLowerCase() === p.data.name.toLowerCase())) return fail(409, "conflict", `there is already a set called ${p.data.name}`);
    const from = p.data.copyFrom ? this.set(p.data.copyFrom) : undefined;
    if (p.data.copyFrom && !from) return fail(400, "invalid", "copyFrom: no such set");
    const id = `5c000000-0000-4000-8000-${String(100 + this.sets.length + Math.floor(Math.random() * 1e6)).padStart(12, "0")}`;
    const doc = from ? clone(last(from.revs).doc) : clone(EMPTY_CONFIG_SET_DOC);
    const set: StoredSet = { id, name: p.data.name, description: p.data.description ?? "", isDefault: false,
      revs: [{ rev: 1, name: p.data.name, doc, createdAt: now, user: { id: this.w.me.id, username: this.w.me.username }, comment: from ? `copy of ${from.name}` : null }] };
    this.sets.push(set);
    this.audit("config_set.create", "config_set", id, `made config set ${set.name}${from ? ` (a copy of ${from.name})` : ""}`);
    return ok({ set: this.view(set) });
  }

  private put(set: StoredSet, b: Body, now: number): Answer {
    const p = configSetPutSchema.safeParse(b);
    if (!p.success) return zodFail(p.error.issues);
    const cur = last(set.revs);
    if (p.data.baseRev !== cur.rev) return fail(409, "conflict", "someone saved this set since you loaded it; reload and edit again", { rev: cur.rev });
    const doc = this.resolveDoc(p.data.doc, cur.doc, () => generatePassword(12));
    const problems = this.docProblems(doc);
    if (problems.length) return fail(400, "invalid", problems.join("; "), problems);
    set.name = p.data.name;
    set.description = p.data.description;
    set.revs.push({ rev: cur.rev + 1, name: set.name, doc, createdAt: now, user: { id: this.w.me.id, username: this.w.me.username }, comment: p.data.comment ?? null });
    this.audit("config_set.put", "config_set", set.id, `saved config set ${set.name} (revision ${cur.rev + 1})${p.data.comment ? `: ${p.data.comment}` : ""}`);
    const sync = this.sync(set, null, false, now);
    return ok({ set: this.view(set), sync });
  }

  private remove(set: StoredSet, now: number): Answer {
    if (set.isDefault) return fail(409, "conflict", "the default set can't be deleted: make another one the default first");
    const affectedDevices = this.devicesOf(set);
    const affectedUnits = this.unitsOf(set);
    this.sets = this.sets.filter((s) => s.id !== set.id);
    for (const [k, a] of this.assign) if (a.setId === set.id) this.assign.set(k, { mode: "inherit", setId: null });
    for (const [k, v] of this.siteSet) if (v === set.id) this.siteSet.set(k, null);
    for (const p of affectedDevices) {
      const r = this.resolve("d", p.id, p.siteId);
      if (r.set) this.syncDevice(r.set, p, false, now);
    }
    for (const u of affectedUnits) {
      const r = this.resolve("u", u.id, u.siteId);
      if (r.set) this.syncUnits(r.set, [u], false, now);
    }
    this.audit("config_set.delete", "config_set", set.id, `deleted config set ${set.name}`);
    return ok({});
  }

  private check(set: StoredSet, b: Body, now: number): Answer {
    const p = configSetCheckSchema.safeParse(b);
    if (!p.success) return zodFail(p.error.issues);
    const cur = last(set.revs);
    const doc = this.resolveDoc(p.data.doc, cur.doc, (id) => `new-random-${id.slice(1, 5)}`);
    const result: ConfigSetCheckResult = { problems: this.docProblems(doc), warnings: [], devices: [], units: [] };
    for (const d of this.devicesOf(set)) {
      if (!d.online) {
        result.devices.push({ deviceId: d.id, name: d.name, change: "pending", summary: ["offline: gets it when it comes back"], problems: [] });
        continue;
      }
      const m = mergeSet(d, doc, this.managed.get(d.id) ?? EMPTY_MANAGED, { site: this.siteName(d.siteId), now });
      const change = m.problems.length ? "problem" : revOf(m.config) !== revOf(d.config) ? "change" : "none";
      result.devices.push({ deviceId: d.id, name: d.name, change, summary: change === "change" ? m.summary : [], problems: m.problems });
    }
    for (const u of this.unitsOf(set)) {
      const paths = unitPaths(u, doc);
      const change = !u.online ? "pending" : !u.manageable ? "problem" : paths.length ? "change" : "none";
      result.units.push({ nodeId: u.id, name: u.name, change, paths, problems: !u.manageable ? ["read-only: it needs HaLowRouter 1.9 for changes from the server"] : [] });
    }
    if (doc.schedules.some((s) => s.enabled && s.target.kind === "hotspot")) result.warnings.push("a hotspot schedule starts and stops hotspots only when its window opens and closes");
    return ok(result);
  }

  /** GET/PUT /devices/:id/config-set */
  deviceSet(m: string, p: PhoneModel, b: Body, now = Date.now()): Answer {
    if (m === "PUT") {
      const parsed = assignmentSchema.safeParse(b);
      if (!parsed.success) return zodFail(parsed.error.issues);
      if (parsed.data.mode === "set" && !this.set(parsed.data.setId)) return fail(400, "invalid", "setId: no such set");
      const before = this.resolve("d", p.id, p.siteId).set;
      this.assign.set(`d:${p.id}`, { mode: parsed.data.mode, setId: parsed.data.mode === "set" ? parsed.data.setId ?? null : null });
      const after = this.resolve("d", p.id, p.siteId).set;
      if (!after) this.release(p);
      else if (after.id !== before?.id) {
        this.records.delete(`d:${p.id}`);
        this.syncDevice(after, p, true, now);
      }
      this.audit("device.config_set", "device", p.id, `${p.name} follows ${after ? `config set ${after.name}` : "no config set"}`);
    }
    const r = this.resolve("d", p.id, p.siteId);
    const rec = this.record("d", p.id, r.set, p.online);
    const state: DeviceSetState = {
      deviceId: p.id, mode: r.mode, set: r.set ? { id: r.set.id, name: r.set.name, rev: last(r.set.revs).rev } : null, via: r.via,
      status: rec.status, message: rec.message, problems: rec.problems, managed: r.set ? this.managed.get(p.id) ?? EMPTY_MANAGED : EMPTY_MANAGED,
      appliedRev: rec.appliedRev, syncedAt: iso(rec.syncedAt),
    };
    return ok({ state });
  }

  /** GET/PUT /nodes/:id/config-set */
  nodeSet(m: string, u: UnitModel, b: Body, now = Date.now()): Answer {
    if (m === "PUT") {
      const parsed = assignmentSchema.safeParse(b);
      if (!parsed.success) return zodFail(parsed.error.issues);
      if (parsed.data.mode === "set" && !this.set(parsed.data.setId)) return fail(400, "invalid", "setId: no such set");
      this.assign.set(`u:${u.id}`, { mode: parsed.data.mode, setId: parsed.data.mode === "set" ? parsed.data.setId ?? null : null });
      const after = this.resolve("u", u.id, u.siteId).set;
      this.records.delete(`u:${u.id}`);
      if (after) this.syncUnits(after, [u], false, now);
      this.audit("node.config_set", "node", u.id, `${u.name} follows ${after ? `config set ${after.name}` : "no config set"}`);
    }
    const r = this.resolve("u", u.id, u.siteId);
    const rec = this.record("u", u.id, r.set, u.online);
    const mesh = this.meshOf(u.id);
    const meshKeys = (path: string) => /^halow\.mesh_/.test(path);
    const state: NodeSetState = {
      nodeId: u.id, mode: r.mode, set: r.set ? { id: r.set.id, name: r.set.name, rev: last(r.set.revs).rev } : null, via: r.via,
      status: rec.status, message: rec.message, paths: r.set ? [...leafPaths(last(r.set.revs).doc.halow.config).keys()].filter((x) => !meshKeys(x)) : [],
      jobId: rec.jobId, appliedRev: rec.appliedRev, syncedAt: iso(rec.syncedAt),
      mesh: mesh ? { id: mesh.mesh.id, name: last(mesh.mesh.revs).name, role: mesh.role } : null,
    };
    return ok({ state });
  }

  /** PUT /sites/:id/config-set */
  siteSetRoute(siteId: string, b: Body, now = Date.now()): Answer {
    const p = siteSetSchema.safeParse(b);
    if (!p.success) return zodFail(p.error.issues);
    if (p.data.setId && !this.set(p.data.setId)) return fail(400, "invalid", "setId: no such set");
    const site = this.w.sites.find((s) => s.id === siteId)!;
    this.siteSet.set(siteId, p.data.setId);
    for (const d of this.w.phones.filter((x) => x.siteId === siteId)) {
      const r = this.resolve("d", d.id, d.siteId);
      if (r.via === "device") continue;
      this.records.delete(`d:${d.id}`);
      if (r.set) this.syncDevice(r.set, d, true, now);
      else this.release(d);
    }
    const bySet = new Map<string, UnitModel[]>();
    for (const u of this.w.units.filter((x) => x.siteId === siteId)) {
      const r = this.resolve("u", u.id, u.siteId);
      if (r.via === "unit") continue;
      this.records.delete(`u:${u.id}`);
      if (r.set) bySet.set(r.set.id, [...(bySet.get(r.set.id) ?? []), u]);
    }
    for (const [setId, units] of bySet) this.syncUnits(this.set(setId)!, units, false, now);
    this.audit("site.config_set", "site", siteId, `site ${site.name} follows ${p.data.setId ? `config set ${this.set(p.data.setId)!.name}` : "the default set"}`);
    return ok({});
  }

  /* ---------------------------------------------------------------- bulk actions */

  bulk(b: Body, persistAction: (p: PhoneModel, change: (c: Body) => void, what: string) => void): Answer {
    const parsed = bulkSchema.safeParse(b);
    if (!parsed.success) return zodFail(parsed.error.issues);
    const req = parsed.data;
    const devices = new Set<string>(req.scope.deviceIds ?? []);
    const units = new Set<string>(req.scope.nodeIds ?? []);
    const set = req.scope.setId ? this.set(req.scope.setId) : undefined;
    if (req.scope.setId && !set) return fail(400, "invalid", "scope.setId: no such set");
    if (set) {
      for (const p of this.devicesOf(set)) devices.add(p.id);
      for (const u of this.unitsOf(set)) units.add(u.id);
    }
    if (req.scope.siteId) {
      for (const p of this.w.phones) if (p.siteId === req.scope.siteId) devices.add(p.id);
      for (const u of this.w.units) if (u.siteId === req.scope.siteId) units.add(u.id);
    }
    const kinds = req.scope.platforms;
    const results: BulkResult["results"] = [];
    const unitAction = req.action === "unit.reboot" || req.action === "unit.sync";
    for (const id of devices) {
      const p = this.w.phones.find((x) => x.id === id);
      if (!p) continue;
      if (kinds && !kinds.includes(p.platform ?? "android")) continue;
      const res = (result: BulkResult["results"][number]["result"], message: string | null = null) => results.push({ kind: "device", id: p.id, name: p.name, result, message });
      if (unitAction) {
        res("skipped", "not a HaLow unit");
        continue;
      }
      if (!p.online) {
        res("offline", "not connected now");
        continue;
      }
      switch (req.action) {
        case "hotspot.start":
        case "hotspot.restart":
          if (!p.engine) res("failed", "no hotspot engine");
          else {
            p.engine.state = "RUNNING";
            res("done", req.action === "hotspot.restart" ? "stopped and started" : "running");
          }
          break;
        case "hotspot.stop":
          if (!p.engine) res("failed", "no hotspot engine");
          else {
            p.engine.state = "STOPPED";
            res("done", "stopped");
          }
          break;
        case "profile.select": {
          const has = arr(p.config["profiles"]).some((x) => x["id"] === req.profile);
          if (!has) res("skipped", `it has no profile ${req.profile}`);
          else {
            persistAction(p, (c) => (c["activeProfile"] = req.profile), `chose profile ${req.profile}`);
            res("done", null);
          }
          break;
        }
        case "network.on":
        case "network.off": {
          const g = arr(p.config["groups"]).find((x) => x["id"] === req.network);
          if (!g) res("skipped", `it has no network ${req.network}`);
          else {
            persistAction(p, (c) => {
              const x = arr(c["groups"]).find((y) => y["id"] === req.network);
              if (x) x["enabled"] = req.action === "network.on";
            }, `switched network ${str(g["name"])} ${req.action === "network.on" ? "on" : "off"}`);
            res("done", `${str(g["name"])} ${req.action === "network.on" ? "on" : "off"}`);
          }
          break;
        }
        case "config.sync":
          res("done", "configuration read");
          break;
        case "set.sync": {
          const r = this.resolve("d", p.id, p.siteId).set;
          if (!r) res("skipped", "it follows no set");
          else {
            const s = this.syncDevice(r, p, true, Date.now());
            res(s.result === "failed" ? "failed" : "done", s.result === "pushed" ? "sent" : s.result === "unchanged" ? "already in sync" : s.message);
          }
          break;
        }
        default:
          res("skipped", null);
      }
    }
    for (const id of units) {
      const u = this.w.units.find((x) => x.id === id);
      if (!u) continue;
      const res = (result: BulkResult["results"][number]["result"], message: string | null = null) => results.push({ kind: "unit", id: u.id, name: u.name, result, message });
      if (!(UNIT_BULK_ACTIONS as readonly string[]).includes(req.action)) {
        res("skipped", "not a SegAP device");
        continue;
      }
      if (!u.online) {
        res("offline", "not reported recently");
        continue;
      }
      if (req.action === "unit.reboot") res("failed", "not available in the demo: restarting needs a real unit");
      else if (req.action === "unit.sync") res("done", "configuration and status read");
      else {
        const r = this.resolve("u", u.id, u.siteId).set;
        if (!r) res("skipped", "it follows no set");
        else {
          const s = this.syncUnits(r, [u], true, Date.now());
          const x = s.results[0]!;
          res(x.result === "failed" ? "failed" : x.result === "pending" ? "skipped" : "done", x.result === "unchanged" ? "already in sync" : x.result === "job" ? `job #${s.jobId}: ${x.message}` : x.message);
        }
      }
    }
    const done = results.filter((r) => r.result === "done").length;
    this.audit("bulk", null, null, `${BULK_ACTION_LABELS[req.action]}: ${done} done, ${results.length - done} not`);
    return ok({ action: req.action, results } satisfies BulkResult);
  }

  /* ---------------------------------------------------------------- meshes */

  private meshOf(nodeId: string): { mesh: StoredMesh; role: "gateway" | "point" } | null {
    for (const m of this.meshes) {
      const member = last(m.revs).doc.members.find((x) => x.nodeId === nodeId);
      if (member) return { mesh: m, role: member.role };
    }
    return null;
  }

  /** The units run revision [rev] of the mesh. */
  private runs(m: StoredMesh, rev: number): void {
    m.appliedRev = rev;
    const doc = m.revs.find((r) => r.rev === rev)!.doc;
    for (const member of doc.members) {
      const u = this.w.units.find((x) => x.id === member.nodeId);
      if (!u) continue;
      u.halowMode = member.role === "gateway" ? "mesh_gw" : "mesh_point";
      u.halowChannel = doc.channel;
      u.halowSsid = doc.ssid;
    }
  }

  /** A finished apply job: its revision becomes the applied one, and the units run it. */
  private settle(m: StoredMesh, now: number): void {
    if (!m.job || now < m.job.endAt) return;
    this.runs(m, m.job.rev);
    m.job = null;
  }

  private meshStatus(m: StoredMesh, now: number): MeshStatus {
    this.settle(m, now);
    if (m.job) return "applying";
    if (m.appliedRev === null) return "never";
    return m.appliedRev === last(m.revs).rev ? "applied" : "changed";
  }

  private otherMesh(meshId: string): (nodeId: string) => string | null {
    return (nodeId) => {
      for (const m of this.meshes) if (m.id !== meshId && last(m.revs).doc.members.some((x) => x.nodeId === nodeId)) return last(m.revs).name;
      return null;
    };
  }

  private plan(m: StoredMesh, doc: MeshDoc): DemoMeshPlan {
    const applied = m.appliedRev ? m.revs.find((r) => r.rev === m.appliedRev)?.doc ?? null : null;
    return meshPlan(doc, this.w.units, applied, this.otherMesh(m.id));
  }

  meshSummary(m: StoredMesh, now = Date.now()): MeshSummary {
    const r = last(m.revs);
    const units = r.doc.members.map((x) => this.w.units.find((u) => u.id === x.nodeId)).filter((u): u is UnitModel => !!u);
    const gws = r.doc.members.filter((x) => x.role === "gateway").length;
    return {
      id: m.id, name: r.name, description: r.description, rev: r.rev, appliedRev: m.appliedRev, status: this.meshStatus(m, now), jobId: m.job?.id ?? null,
      members: r.doc.members.length, gateways: gws, points: r.doc.members.length - gws, online: units.filter((u) => u.online).length,
      subnet: r.doc.subnet, region: r.doc.region, channel: r.doc.channel, updatedAt: iso(m.updatedAt)!,
    };
  }

  meshView(m: StoredMesh, now = Date.now()): MeshView {
    const r = last(m.revs);
    return { ...this.meshSummary(m, now), doc: { ...clone(r.doc), pass: r.doc.open ? null : SECRET_MASK }, plan: this.plan(m, r.doc) };
  }

  private meshDoc(input: MeshDocInput, prev: MeshDoc | null): MeshDoc {
    const pass = input.open ? null : input.pass === SECRET_MASK ? prev?.pass ?? generatePassword(16) : typeof input.pass === "object" && input.pass !== null ? generatePassword(16) : input.pass;
    return { ...clone(input), pass };
  }

  /** /meshes… */
  handleMeshes(m: string, seg: string[], b: Body, now = Date.now()): Answer {
    if (seg.length === 0) {
      if (m === "GET") return ok({ meshes: this.meshes.map((x) => this.meshSummary(x, now)) });
      if (m === "POST") {
        const p = meshCreateSchema.safeParse(b);
        if (!p.success) return zodFail(p.error.issues);
        const id = `3e000000-0000-4000-8000-${String(100 + this.meshes.length + Math.floor(Math.random() * 1e6)).padStart(12, "0")}`;
        const mesh: StoredMesh = { id, revs: [{ rev: 1, name: p.data.name, description: p.data.description ?? "", doc: this.meshDoc(p.data.doc, null), createdAt: now }], appliedRev: null, job: null, updatedAt: now };
        this.meshes.push(mesh);
        this.audit("mesh.create", "mesh", id, `made mesh ${p.data.name}`);
        return ok({ mesh: this.meshView(mesh, now) });
      }
      return notFound(`no route ${m} /meshes`);
    }
    const mesh = this.meshes.find((x) => x.id === seg[0]);
    if (!mesh) return notFound("no such mesh");
    const sub = seg.slice(1).join("/");
    const cur = last(mesh.revs);
    if (sub === "" && m === "GET") return ok({ mesh: this.meshView(mesh, now) });
    if (sub === "" && m === "PUT") {
      const p = meshPutSchema.safeParse(b);
      if (!p.success) return zodFail(p.error.issues);
      if (p.data.baseRev !== cur.rev) return fail(409, "conflict", "someone saved this mesh since you loaded it; reload and edit again", { rev: cur.rev });
      mesh.revs.push({ rev: cur.rev + 1, name: p.data.name, description: p.data.description, doc: this.meshDoc(p.data.doc, cur.doc), createdAt: now });
      mesh.updatedAt = now;
      this.audit("mesh.put", "mesh", mesh.id, `saved mesh ${p.data.name} (revision ${cur.rev + 1})`);
      return ok({ mesh: this.meshView(mesh, now) });
    }
    if (sub === "" && m === "DELETE") {
      this.meshes = this.meshes.filter((x) => x.id !== mesh.id);
      this.audit("mesh.delete", "mesh", mesh.id, `deleted mesh ${cur.name}`);
      return ok({});
    }
    if (sub === "plan" && m === "POST") {
      const p = meshPlanSchema.safeParse(b);
      if (!p.success) return zodFail(p.error.issues);
      return ok(this.plan(mesh, this.meshDoc(p.data.doc, cur.doc)));
    }
    if (sub === "apply" && m === "POST") {
      const p = meshApplySchema.safeParse(b);
      if (!p.success) return zodFail(p.error.issues);
      if (this.meshStatus(mesh, now) === "applying") return fail(409, "job_refused", "a job is applying this mesh now");
      const plan = this.plan(mesh, cur.doc);
      if (!plan.ok) return fail(409, "job_refused", "the mesh's plan has problems: fix them first", { problems: plan.units.filter((u) => u.problems.length).map((u) => ({ nodeId: u.nodeId, name: u.name, problems: u.problems })) });
      // nothing to change: the mesh is marked applied, no job
      if (plan.units.every((u) => u.changes.length === 0)) {
        this.runs(mesh, cur.rev);
        this.audit("mesh.apply", "mesh", mesh.id, `applied mesh ${cur.name} (revision ${cur.rev}): nothing to change`);
        return ok({ jobId: null });
      }
      const ack = p.data.acknowledge ?? [];
      const missing = plan.guard.filter((g) => !ack.includes(g.rule));
      if (missing.length) {
        return fail(409, "guard_unacknowledged", `this change needs an acknowledgement: send it again with acknowledge: [${missing.map((g) => `"${g.rule}"`).join(", ")}]`, { guard: missing });
      }
      const confirmS = p.data.confirmS ?? plan.timers.gateway;
      const pointConfirmS = p.data.pointConfirmS ?? Math.max(confirmS + 120, plan.timers.point);
      if (pointConfirmS < confirmS + 120) return fail(400, "invalid", "pointConfirmS: at least the gateways' timer + 120 s");
      const job = this.jobs.startMesh({
        title: `Mesh ${cur.name}: revision ${cur.rev} on ${plan.units.length} units`, meshId: mesh.id, rev: cur.rev,
        points: plan.units.filter((u) => u.role === "point").map((u) => ({ nodeId: u.nodeId, paths: u.changes })),
        gateways: plan.units.filter((u) => u.role === "gateway").map((u) => ({ nodeId: u.nodeId, paths: u.changes })),
        confirmS, pointConfirmS, comment: p.data.comment,
      }, now);
      mesh.job = { id: job.id, rev: cur.rev, endAt: job.endAt };
      this.audit("mesh.apply", "mesh", mesh.id, `applied mesh ${cur.name} (revision ${cur.rev}): job #${job.id}`);
      return ok({ jobId: job.id });
    }
    if (sub === "live" && m === "GET") return ok(this.live(mesh, now));
    if (seg[1] === "units" && seg[2] && seg[3] === "use" && m === "POST") {
      const p = meshUseSchema.safeParse(b);
      if (!p.success) return zodFail(p.error.issues);
      const member = cur.doc.members.find((x) => x.nodeId === seg[2]);
      const u = this.w.units.find((x) => x.id === seg[2]);
      if (!member || !u) return notFound("not a member of this mesh");
      if (member.role !== "point") return fail(400, "invalid", "only a point chooses its gateway");
      if (!u.online) return fail(423, "offline", `${u.name} is offline`);
      if (p.data.gw === "auto") this.manual.delete(u.id);
      else this.manual.set(u.id, Number(p.data.gw));
      this.audit("mesh.use", "node", u.id, `${u.name} ${p.data.gw === "auto" ? "chooses its gateway by itself" : `uses gateway ${p.data.gw}`} (until it restarts)`);
      return ok({});
    }
    return notFound(`no route ${m} /meshes/:id/${sub}`);
  }

  private live(mesh: StoredMesh, now: number): MeshLive {
    this.settle(mesh, now);
    const doc = last(mesh.revs).doc;
    const applied = mesh.appliedRev ? mesh.revs.find((r) => r.rev === mesh.appliedRev)!.doc : doc;
    const nums = meshNumbers(applied);
    const base = /^(\d+\.\d+\.\d+)\.0\/24$/.exec(applied.subnet)?.[1] ?? "";
    const gateways = applied.members
      .filter((x) => x.role === "gateway")
      .map((x) => ({ m: x, u: this.w.units.find((u) => u.id === x.nodeId) }))
      .filter((g) => g.u && g.u.online && g.u.halowMode === "mesh_gw")
      .map((g) => ({ gw: nums.get(g.m.nodeId)!, ip: `${base}.${nums.get(g.m.nodeId)}`, internet: true, prio: g.m.prio ?? 5 }));
    return {
      readAt: iso(now)!,
      units: doc.members.map((member) => {
        const u = this.w.units.find((x) => x.id === member.nodeId);
        const point = member.role === "point";
        const pinned = this.manual.get(member.nodeId);
        const pref = member.select && /^[1-4]$/.test(member.select) ? Number(member.select) : null;
        const best = [...gateways].sort((a, b) => a.prio - b.prio)[0]?.gw ?? null;
        const selected = point && u?.online ? pinned ?? (pref && gateways.some((g) => g.gw === pref) ? pref : best) : null;
        return {
          nodeId: member.nodeId, name: u?.name ?? member.nodeId, online: !!u?.online, role: member.role, reportedMode: u ? u.halowMode : null,
          selectedGw: selected, manual: pinned !== undefined, heard: point && u?.online ? gateways : [],
          conflicts: u && u.halowMode === "mesh_gw" && member.role === "gateway" && gateways.filter((g) => g.gw === nums.get(member.nodeId)).length > 1 ? ["another gateway uses the same number"] : [],
          rssi: u?.link?.apRssi ?? u?.link?.upRssi ?? null, statusAt: iso(u ? (u.online ? now - 6000 : u.lastSeenAt) : null),
        };
      }),
    };
  }

  /** GET /halow-networks: each access point with its stations, and each mesh. */
  halowNetworks(now = Date.now()): Answer {
    const out: HalowNetworkSummary[] = [];
    for (const ap of this.w.units.filter((u) => u.halowMode === "ap")) {
      const stations = this.w.units.filter((u) => u.parentId === ap.id && u.halowMode === "sta");
      out.push({
        kind: "ap", id: ap.id, name: ap.name, ssid: ap.halowSsid, region: "US", channel: ap.halowChannel, bw: 2,
        units: [{ nodeId: ap.id, name: ap.name, role: "access point", online: ap.online }, ...stations.map((s) => ({ nodeId: s.id, name: s.name, role: "station", online: s.online }))],
      });
    }
    for (const m of this.meshes) {
      this.settle(m, now);
      const r = last(m.revs);
      out.push({
        kind: "mesh", id: m.id, name: r.name, ssid: r.doc.ssid, region: r.doc.region, channel: r.doc.channel, bw: r.doc.bw,
        units: r.doc.members.map((x) => {
          const u = this.w.units.find((y) => y.id === x.nodeId);
          return { nodeId: x.nodeId, name: u?.name ?? x.nodeId, role: x.role, online: !!u?.online };
        }),
      });
    }
    return ok({ networks: out });
  }
}
