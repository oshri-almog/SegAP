/*
 * Jobs: changes to several HaLowRouter units at once (signed management, Phase 2; server/API.md "Jobs"), the server
 * running them step by step, persisted (they survive a restart of the server) and audited:
 * - network: one change of a HaLow network (an access point and every station it lists): the HaLow region, channel,
 *   width, SSID, password, the AP's HaLow LAN. Stations apply first with a longer revert timer, the AP last with a
 *   shorter one; the server confirms the AP, then the stations, only once every unit is back and shows the change. If
 *   anything fails it stops confirming: every unit goes back by itself (the units' own commit-confirm timers).
 * - template: a saved partial configuration (key paths) applied to chosen units in waves, each change with a revert
 *   timer; the next wave starts once every change of the wave is confirmed, and the job stops after a failed wave.
 * - rotate: new random secrets for each unit (its admin password, its rescue Wi-Fi AP password), made by the server,
 *   sent encrypted only, kept encrypted; in waves like a template. The HaLow password changes only with a network job.
 * - firmware: a firmware rollout from the release channel (the units' own online update) or from a firmware image the
 *   server keeps (a signed upload through the agent, HaLowRouter 1.10): one unit at a time per access point, its
 *   stations first and the AP last, each install waiting for its verify; the server keeps a new firmware only once the
 *   unit is back healthy on it, and stops the rollout at the first failure.
 * - mesh: a HaLow mesh's revision applied to its members (CONFIG-SETS.md section 2): like a network job with the
 *   gateways in the AP's place (role `ap`) and the points in the stations' (role `station`): the points first with the
 *   longer revert timer, the gateways last, confirmed gateways first once every member is back with the change.
 *
 * Pure and shared: the types, the request schemas and the rules the server enforces and the UI previews.
 */
import { z } from "zod";
import { CONFIRM_S_MAX, CONFIRM_S_MIN, GUARD_RULES, type GuardHit } from "./hlr/guard.js";
import { getPath, setPath } from "./hlr/partial.js";
import { HALOW_REGIONS, regionChannels } from "./hlr/schema.js";

type J = Record<string, unknown>;

export const JOB_KINDS = ["network", "template", "rotate", "firmware", "mesh"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export const JOB_KIND_LABELS: Record<JobKind, string> = {
  network: "Network change",
  template: "Template",
  rotate: "New passwords",
  firmware: "Firmware rollout",
  mesh: "Mesh change",
};

/**
 * A job's state: `running` (the server moves it on), then `done` (every unit confirmed, unchanged or skipped),
 * `failed` (a unit failed: the job stopped; the units it had changed and not confirmed go back by themselves) or
 * `cancelled` (an operator stopped it: the same as failed, by hand). A failed or cancelled job keeps following its
 * units until each one's outcome is known (`settled`).
 */
export const JOB_STATES = ["running", "done", "failed", "cancelled"] as const;
export type JobState = (typeof JOB_STATES)[number];

/**
 * Where a job is: network jobs `checking` → `applying` (the stations, then the AP) → `verifying` (every unit back with
 * the change) → `confirming` (the AP, then the stations) → `done`; waves `waves` (`JobSummary.wave` says which);
 * firmware `rolling`; after a failure `reverting` (waiting until each unit's outcome is known), then `done`.
 */
export const JOB_PHASES = ["checking", "applying", "verifying", "confirming", "waves", "rolling", "reverting", "done"] as const;
export type JobPhase = (typeof JOB_PHASES)[number];

/**
 * One unit's step in a job: `waiting` (not started), `checking` (its preconditions), `applying` (the change or the
 * install being sent), `applied` (the unit took it; it restarts into it), `installing` (firmware: downloading,
 * flashing, restarting), `verifying` (the server reads it back), `verified` (it shows the change), `confirming`,
 * `confirmed` (kept); `unchanged` (it needed nothing: a station of a channel change; the server only checked it came
 * back), `skipped` (nothing to do: the template sets nothing new, the firmware already runs); `failed` (with
 * `message`), `reverted` (the unit went back by itself: its timer ran out, or its firmware rolled back), `cancelled`
 * (never started: the job stopped before it).
 */
export const JOB_UNIT_STATES = [
  "waiting", "checking", "applying", "applied", "installing", "verifying", "verified", "confirming", "confirmed", "unchanged", "skipped",
  "failed", "reverted", "cancelled",
] as const;
export type JobUnitState = (typeof JOB_UNIT_STATES)[number];
/** Unit states after which nothing more happens to the unit in the job. */
export const JOB_UNIT_FINAL: readonly JobUnitState[] = ["confirmed", "unchanged", "skipped", "failed", "reverted", "cancelled"];
/** Unit states that count as a success. */
export const JOB_UNIT_OK: readonly JobUnitState[] = ["confirmed", "unchanged", "skipped"];

/** `ap`: the access point of a network job (or of a rollout lane); `station`: one of its stations; `unit`: any other. */
export type JobUnitRole = "ap" | "station" | "unit";

export interface JobUnit {
  nodeId: string;
  name: string;
  role: JobUnitRole;
  /** Firmware: the lane (the access point's node id, or the unit's own for one without an AP in the job). */
  lane: string | null;
  /** Waves: the wave (0-based); network jobs: 0 for stations, 1 for the AP; firmware: the unit's place in its lane. */
  wave: number;
  /** The order the unit is applied in (within its wave or lane). */
  seq: number;
  state: JobUnitState;
  /** The key paths the unit gets (config jobs); [] for unchanged units and firmware. */
  paths: string[];
  /** The revert timer it got (config jobs) or the verify timer (firmware), seconds. */
  confirmS: number | null;
  /** The unit's own id of its new configuration (from its answer), when known. */
  unitRev: string | null;
  /** The change waiting for its confirm on the unit (NodePending.id), once it was applied. */
  pendingId: string | null;
  /** When the unit reverts by itself, as the server estimates it. */
  deadline: string | null;
  message: string | null;
  /** Firmware: the version before, and the one it runs after. */
  fwBefore: string | null;
  fwAfter: string | null;
  /** The phone and the access point the server reaches the unit through ("through <relay>" when it is the tunnel). */
  relay: { nodeId: string; name: string } | null;
  verifiedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface JobCounts {
  total: number;
  /** confirmed, unchanged or skipped */
  ok: number;
  /** failed or reverted */
  failed: number;
  /** started, not final */
  active: number;
  waiting: number;
  cancelled: number;
}

export interface JobSummary {
  id: string;
  kind: JobKind;
  state: JobState;
  phase: JobPhase;
  /** For people: "Channel 28 → 44 on halow-router-dd60", "Template ntp-servers on 6 units". */
  title: string;
  message: string | null;
  /** A failed or cancelled job: every unit's outcome is known. Running and done jobs: true once finished. */
  settled: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  user: { id: string; username: string } | null;
  counts: JobCounts;
  /** network: the access point; template: the template; firmware: the version, and the server image installed (null: from the release channel). */
  apId: string | null;
  templateId: string | null;
  version: string | null;
  imageId: string | null;
  /** Waves: units per wave, and the wave under way (0-based). */
  waveSize: number | null;
  wave: number | null;
}

export interface JobLogEntry {
  at: string;
  nodeId: string | null;
  level: "info" | "warn" | "error";
  message: string;
}

export interface JobDetail extends JobSummary {
  /** The request as stored (never a secret: a generated password shows as "generated"). */
  params: J;
  units: JobUnit[];
  /** What happened, newest last (at most 500). */
  log: JobLogEntry[];
}

/* ---------------------------------------------------------------- network jobs */

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const ipv4 = z.string().regex(IPV4_RE, "an IPv4 address");
/** WPA3-SAE passwords: 8-63 printable ASCII characters (HaLowRouter's own limit). */
export const HALOW_PASS_RE = /^[\x20-\x7e]{8,63}$/;

/**
 * The change of a network job. The keys of the HaLow network every unit of it must agree on (region, SSID, password,
 * an open network) go to the AP and every station; the radio's channel and width and the AP's HaLow LAN go to the AP
 * only (stations scan for their network; they get their address from the AP's DHCP server).
 */
export const networkChangeSchema = z.object({
  region: z.enum(HALOW_REGIONS as [string, ...string[]]).optional(),
  channel: z.number().int().min(1).max(51).optional(),
  bw: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8)]).optional(),
  ssid: z.string().min(1).max(32).refine((s) => new TextEncoder().encode(s).length <= 32, "at most 32 bytes (letters outside English take 2 to 4 each)").optional(),
  /** A new HaLow password, or `{ generate: true }`: the server makes a random one (it is never shown, only sent encrypted and kept encrypted). */
  pass: z.union([z.string().regex(HALOW_PASS_RE, "8-63 printable characters"), z.object({ generate: z.literal(true) })]).optional(),
  /** An open HaLow network (no password; HaLowRouter 1.9 `halow.open`). Not together with `pass`. */
  open: z.boolean().optional(),
  /** The AP's HaLow LAN (`halow.lan.*`): its address, netmask, NAT, DHCP server and pool. */
  lan: z.object({
    ip: ipv4.optional(), mask: ipv4.optional(), nat: z.boolean().optional(), dhcp: z.boolean().optional(),
    dhcp_start: ipv4.optional(), dhcp_end: ipv4.optional(), lease_min: z.number().int().min(1).max(100_000).optional(),
  }).strict().optional(),
}).strict();
export type NetworkChange = z.infer<typeof networkChangeSchema>;

/** Revert timers of a network job: the AP's (Ta) and the stations' (Ts), Ta < Ts by at least NETWORK_TIMER_GAP_S. */
export const NETWORK_AP_CONFIRM_DEFAULT = 240;
export const NETWORK_TIMER_GAP_S = 120;

/** The timers a network job of [stations] stations uses: the AP's [ap] (default 240 s), the stations' [station] (default: enough longer). */
export function networkTimers(stations: number, ap?: number, station?: number): { ap: number; station: number } {
  const a = ap ?? NETWORK_AP_CONFIRM_DEFAULT;
  const s = station ?? Math.min(CONFIRM_S_MAX, a + Math.max(240, 45 * stations));
  return { ap: a, station: s };
}

export const networkJobSchema = z.object({
  apId: z.string().uuid(),
  change: networkChangeSchema,
  /** The stations the job includes: every station the AP lists, no other (left out: all of them). */
  stationIds: z.array(z.string().uuid()).max(64).optional(),
  /** The AP's revert timer (Ta), 60-600 s. */
  confirmS: z.number().int().min(CONFIRM_S_MIN).max(600).optional(),
  /** The stations' revert timer (Ts), at least Ta + 120 s, at most 900. */
  stationConfirmS: z.number().int().min(CONFIRM_S_MIN + NETWORK_TIMER_GAP_S).max(CONFIRM_S_MAX).optional(),
  /** The guard rules the change hits (halow-radio, halow-ap), acknowledged. */
  acknowledge: z.array(z.enum(GUARD_RULES)).max(GUARD_RULES.length).optional(),
  comment: z.string().max(500).optional(),
});
export type NetworkJobRequest = z.infer<typeof networkJobSchema>;

/** The key paths of [change] the AP gets, and those every station gets. */
export function networkPaths(change: NetworkChange): { ap: string[]; station: string[] } {
  const station: string[] = [];
  for (const k of ["region", "ssid", "pass", "open"] as const) if (change[k] !== undefined) station.push(`halow.${k}`);
  const ap = [...station];
  for (const k of ["channel", "bw"] as const) if (change[k] !== undefined) ap.push(`halow.${k}`);
  for (const [k, v] of Object.entries(change.lan ?? {})) if (v !== undefined) ap.push(`halow.lan.${k}`);
  return { ap: ap.sort(), station: station.sort() };
}

/**
 * [cfg] (a unit's configuration, secrets in clear) with the part of [change] its [role] gets set; [pass] is the
 * password to use when the change makes one (`{ generate }`), else the change's own.
 */
export function applyNetworkChange(cfg: J, change: NetworkChange, role: "ap" | "station", pass: string | null): J {
  const out = structuredClone(cfg);
  const set = (k: string, v: unknown) => setPath(out, `halow.${k}`, v);
  if (change.region !== undefined) set("region", change.region);
  if (change.ssid !== undefined) set("ssid", change.ssid);
  if (change.pass !== undefined) {
    set("pass", typeof change.pass === "string" ? change.pass : pass ?? "");
    // a password closes an open network (HaLowRouter 1.9: a password beside open=true is refused)
    if (getPath(out, "halow.open") === true) set("open", false);
  }
  if (change.open !== undefined) {
    set("open", change.open);
    if (change.open) set("pass", "");
  }
  if (role === "ap") {
    if (change.channel !== undefined) set("channel", change.channel);
    if (change.bw !== undefined) set("bw", change.bw);
    for (const [k, v] of Object.entries(change.lan ?? {})) if (v !== undefined) set(`lan.${k}`, v);
  }
  return out;
}

/** IPv4 helpers for the HaLow LAN (a subnet as "a.b.c.d/len"). */
const ip2n = (ip: string): number => ip.split(".").reduce((a, x) => (a << 8) + Number(x), 0) >>> 0;
const n2ip = (n: number): string => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");
export function maskLength(mask: string): number | null {
  if (!IPV4_RE.test(mask)) return null;
  const m = ip2n(mask);
  const len = 32 - Math.log2((~m >>> 0) + 1);
  return Number.isInteger(len) ? len : null;
}
/** The subnet of [ip]/[mask] as CIDR ("192.168.150.0/24"), or null. */
export function subnetOf(ip: unknown, mask: unknown): string | null {
  if (typeof ip !== "string" || typeof mask !== "string" || !IPV4_RE.test(ip)) return null;
  const len = maskLength(mask);
  if (len === null || len < 8) return null;
  const m = len === 0 ? 0 : (~0 << (32 - len)) >>> 0;
  return `${n2ip(ip2n(ip) & m)}/${len}`;
}
/** Whether [ip] is inside [cidr]. */
export function inSubnet(ip: string | null | undefined, cidr: string | null | undefined): boolean {
  if (!ip || !cidr || !IPV4_RE.test(ip)) return false;
  const [net, lenText] = cidr.split("/");
  const len = Number(lenText);
  if (!net || !IPV4_RE.test(net) || !Number.isInteger(len) || len < 0 || len > 32) return false;
  const m = len === 0 ? 0 : (~0 << (32 - len)) >>> 0;
  return ((ip2n(ip) & m) >>> 0) === ((ip2n(net) & m) >>> 0);
}

/**
 * Problems of [change] on an AP whose configuration is [apCfg] (secrets in clear): a channel the region's table does
 * not have at that width, a password with an open network, a HaLow LAN whose pool is outside it, nothing that differs.
 */
export function networkChangeProblems(change: NetworkChange, apCfg: J): string[] {
  const out: string[] = [];
  if (change.open === true && change.pass !== undefined) out.push("an open network has no password: send either `open` or `pass`");
  const after = applyNetworkChange(apCfg, change, "ap", "x".repeat(12));
  const region = getPath(after, "halow.region");
  const ch = getPath(after, "halow.channel");
  const bw = getPath(after, "halow.bw");
  // (a configuration without a region or width: the unit's own validator decides)
  if ((change.region !== undefined || change.channel !== undefined || change.bw !== undefined) && region !== undefined) {
    const list = typeof region === "string" ? regionChannels(region) : null;
    if (!list) out.push(`region ${String(region)} is not in the regulatory table`);
    else if (typeof ch === "number" && typeof bw === "number" && !list.some((c) => c.ch === ch && c.bw === bw)) {
      out.push(`channel ${ch} at ${bw} MHz is not in region ${String(region)}'s table`);
    }
  }
  if (change.lan) {
    const net = subnetOf(getPath(after, "halow.lan.ip"), getPath(after, "halow.lan.mask"));
    if (!net) out.push("the HaLow LAN needs a valid address and netmask (/8 to /30)");
    else {
      for (const k of ["dhcp_start", "dhcp_end"] as const) {
        const v = getPath(after, `halow.lan.${k}`);
        if (typeof v === "string" && !inSubnet(v, net)) out.push(`halow.lan.${k} ${v} is outside the HaLow LAN ${net}`);
      }
    }
  }
  const paths = networkPaths(change).ap;
  if (!paths.length) out.push("the change is empty");
  else if (paths.every((p) => p === "halow.pass" ? false : JSON.stringify(getPath(after, p)) === JSON.stringify(getPath(apCfg, p)))) {
    out.push("nothing differs from the AP's configuration");
  }
  return out;
}

/** One unit of a network job's plan (POST /jobs/network/plan). */
export interface NetworkPlanUnit {
  nodeId: string;
  name: string;
  role: "ap" | "station";
  online: boolean;
  /** It can be in the job: paired, managed signed through an approved phone, commit-confirm, nothing pending. */
  ok: boolean;
  problems: string[];
  /** The key paths it gets ([] : unchanged, the server only checks it comes back). */
  paths: string[];
  /** Its revert timer, or null when it gets no change. */
  confirmS: number | null;
  /** The tunnel through the AP the server reaches it through, when it does. */
  relay: { nodeId: string; name: string } | null;
}

/**
 * What a network job would do (POST /jobs/network/plan; POST /jobs/network refuses with these problems). `ok`: no
 * problem anywhere. `unknownStations`: HaLow MACs the AP lists that match no unit the server knows (each is a problem:
 * every station must be in the job).
 */
export interface NetworkJobPlan {
  ok: boolean;
  ap: NetworkPlanUnit;
  stations: NetworkPlanUnit[];
  unknownStations: string[];
  problems: string[];
  warnings: string[];
  guard: GuardHit[];
  timers: { ap: number; station: number };
  /**
   * A change of the AP's HaLow LAN moves its stations to another subnet: the phone the AP is on routes it ("Networks
   * behind the RC32"); the job adds the new subnet to the phone's USB link before the AP changes, and removes the old
   * one once the job is done (or the new one when it fails).
   */
  linkUpdate: { deviceId: string; deviceName: string; linkId: string; add: string; remove: string | null } | null;
  /** The password the job sets: one the server makes (`generate`), the one given (`set`), or none. */
  pass: "generate" | "set" | null;
}

/* ---------------------------------------------------------------- templates, rotation, waves */

/**
 * Key paths a template may not set: the HaLow network's keys (only a network job changes them, every unit together),
 * keys that must differ per unit (the hostname, the admin and rescue AP passwords: a rotation job makes one per unit),
 * and what a unit only reports. Returns why, or null.
 */
export function templatePathProblem(path: string): string | null {
  if (/^halow\.(mode|ssid|pass|open|region|channel|bw)$/.test(path) || /^halow\.lan(\.|$)/.test(path)) {
    return "a HaLow network's settings change only with a network job (every station with its AP)";
  }
  if (path === "sys.hostname") return "each unit needs its own hostname";
  if (path === "sys.admin_pass" || path === "wifi.ap_pass") return "each unit needs its own password: use a rotation job (new random passwords)";
  if (path === "rev" || /(^|\.)[A-Za-z0-9_]+_set$/.test(path)) return "the unit only reports it";
  if (/^wan\.(dhcp|ip|mask|gw|dns1|dns2)$/.test(path)) return "a legacy key the server never sends (use wan.ifs.*)";
  return null;
}

/** Secrets a template may carry (kept encrypted, shown masked). */
export const TEMPLATE_SECRET_PATHS = ["wifi.sta_pass", "lora.link.key"] as const;

export interface NodeTemplate {
  id: string;
  name: string;
  description: string | null;
  /** The partial configuration; its secrets masked ("••••••"): send the mask back to keep one. */
  config: J;
  /** Its leaves by key path. */
  paths: string[];
  createdAt: string;
  updatedAt: string;
  user: { id: string; username: string } | null;
}

export const templateBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).nullable().optional(),
  config: z.record(z.string(), z.unknown()),
});

const nodeIds = z.array(z.string().uuid()).min(1).max(200);
const waveSize = z.number().int().min(1).max(50);

export const templateJobSchema = z.object({
  templateId: z.string().uuid(),
  nodeIds,
  /** Units per wave (default 1). The units go stations first (a unit after the stations it is the AP of), else in the order given. */
  waveSize: waveSize.optional(),
  /** Each change's revert timer (default 180). */
  confirmS: z.number().int().min(CONFIRM_S_MIN).max(CONFIRM_S_MAX).optional(),
  acknowledge: z.array(z.enum(GUARD_RULES)).max(GUARD_RULES.length).optional(),
  comment: z.string().max(500).optional(),
});

/** The secrets a rotation job renews per unit. */
export const ROTATE_SECRETS = ["sys.admin_pass", "wifi.ap_pass"] as const;
export type RotateSecret = (typeof ROTATE_SECRETS)[number];

export const rotateJobSchema = z.object({
  nodeIds,
  secrets: z.array(z.enum(ROTATE_SECRETS)).min(1).max(ROTATE_SECRETS.length),
  waveSize: waveSize.optional(),
  confirmS: z.number().int().min(CONFIRM_S_MIN).max(CONFIRM_S_MAX).optional(),
  comment: z.string().max(500).optional(),
});

/** Splits [ids] into waves of [size]. */
export function wavesOf<T>(ids: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < ids.length; i += Math.max(1, size)) out.push(ids.slice(i, i + Math.max(1, size)));
  return out;
}

/**
 * [items] cut into waves of at most [size], in their order, where no two items of a wave are [apart] (a unit and
 * one it is reached through: a restart of the one would cut the other off in the middle of the wave).
 */
export function wavesApart<T>(items: readonly T[], size: number, apart: (a: T, b: T) => boolean): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  for (const x of items) {
    if (cur.length && (cur.length >= Math.max(1, size) || cur.some((y) => apart(x, y) || apart(y, x)))) {
      out.push(cur);
      cur = [];
    }
    cur.push(x);
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * [units] ordered stations first: a unit comes after every unit of the list whose parent (`parentId`) it is, else
 * they keep their order. Cycles (they should not happen) keep the given order.
 */
export function stationsFirst<T extends { id: string; parentId: string | null }>(units: readonly T[]): T[] {
  const ids = new Set(units.map((u) => u.id));
  const out: T[] = [];
  const done = new Set<string>();
  const visit = (u: T, depth: number) => {
    if (done.has(u.id)) return;
    if (depth < 16) for (const c of units) if (c.parentId === u.id && c.id !== u.id && ids.has(c.id)) visit(c, depth + 1);
    if (!done.has(u.id)) {
      done.add(u.id);
      out.push(u);
    }
  };
  for (const u of units) visit(u, 0);
  return out;
}

/* ---------------------------------------------------------------- firmware rollouts */

export const VERSION_RE = /^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/;

const versionField = z.string().regex(VERSION_RE, "a version such as 1.9.1");
const oneSource = (b: { version?: string; imageId?: string }) => !!b.version || !!b.imageId;
const oneSourceMessage = { message: "a version (from the release channel) or an imageId (a firmware image on the server)" };

/**
 * A rollout of [version] from the release channel (each unit downloads it), or of the server's firmware image [imageId]
 * (a signed upload through the agent each unit is reached through; HaLowRouter 1.10 `caps.mgmt.ota` and agents with
 * `node.blob`). With an image, `version` may be left out (the image's); given, it must be the image's.
 */
export const firmwareJobSchema = z.object({
  nodeIds,
  version: versionField.optional(),
  imageId: z.string().uuid().optional(),
  /** The verify timer (MGMT.md §9 confirm_s, default 300): the unit rolls back unless the server keeps the new firmware. */
  confirmS: z.number().int().min(CONFIRM_S_MIN).max(CONFIRM_S_MAX).optional(),
  comment: z.string().max(500).optional(),
}).refine(oneSource, oneSourceMessage);
export const firmwarePlanSchema = z.object({ nodeIds, version: versionField.optional(), imageId: z.string().uuid().optional() }).refine(oneSource, oneSourceMessage);

export interface FirmwarePlanUnit {
  nodeId: string;
  name: string;
  role: JobUnitRole;
  online: boolean;
  /** The version it runs. */
  fw: string | null;
  /** The install needs `force` (a reinstall or a downgrade). */
  force: boolean;
  /** It already runs the version: skipped. */
  skip: boolean;
  ok: boolean;
  problems: string[];
  warnings: string[];
}
/** What a rollout would do (POST /jobs/firmware/plan): its lanes (one per access point), each stations first and the AP last. */
export interface FirmwarePlan {
  ok: boolean;
  version: string;
  /** The server image it installs (null: the release channel). */
  image: { id: string; version: string; board: string; size: number; sha256: string; filename: string } | null;
  lanes: { lane: string; name: string; units: FirmwarePlanUnit[] }[];
  problems: string[];
}

/* ---------------------------------------------------------------- the API's answers */

export interface JobCreated {
  job: JobDetail;
}

export const jobListQuerySchema = z.object({
  kind: z.enum(JOB_KINDS).optional(),
  state: z.enum(JOB_STATES).optional(),
  /** Jobs that include this unit. */
  nodeId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/** POST /jobs/:id/cancel: stops the job (no unit starts after it; changes not confirmed yet go back by themselves). */
export const jobCancelSchema = z.object({ reason: z.string().max(200).optional() });
