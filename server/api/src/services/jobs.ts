/*
 * Jobs (signed management, Phase 2: S14 network jobs, S15 templates, waves and rotation, S16 firmware rollouts; shared
 * src/jobs.ts has the types and pure rules, API.md "Jobs" the routes). The server runs each job step by step in the
 * background (JobRunner, every few seconds; tests call tick()), persisted in node_jobs / node_job_units /
 * node_job_events, so that a job survives a restart of the server, and audited at every step.
 *
 * Network job (an AP's radio change): refused unless every station the AP lists is paired, managed signed through an
 * approved phone, with commit-confirm, and in the job. Stations apply first, each with the longer revert timer Ts; the
 * AP last with Ta < Ts. Then the server reads every unit back over the signed path (the AP first; a station only once
 * the AP runs the change); only when all of them show the change does it confirm, the AP first, then each station. If
 * anything fails before that, it stops: nothing more is confirmed, and every unit goes back by itself (the AP at Ta,
 * the stations at Ts). After a restart of the server: a job that was applying stops (what reached the units reverts);
 * one that was verifying, or confirming with the AP not yet confirmed, verifies again from fresh reads before any
 * confirm; one whose AP is confirmed goes on confirming its stations (each confirm only takes on the unit while it
 * still waits for that very revision). Never a confirm without a read after it.
 *
 * Template and rotation jobs: in waves of N, each change with a revert timer that the confirmer confirms once it reads
 * the change back; the next wave starts when every change of a wave is confirmed (or needed nothing); a failed wave
 * stops the job (later waves are cancelled).
 *
 * Firmware rollout: one lane per access point, one unit at a time per lane, its stations first and the AP last; each
 * unit is checked first (its clock, its update state and errors), installed with the version, `force` when it is a
 * reinstall or a downgrade or not the unit's newest stable release (a pre-release), and a verify timer; the job keeps the new firmware only once the unit is back healthy on
 * it (an AP: once every station it had is back). The first failure stops the rollout: no unit starts after it.
 * From a server image (services/images.ts) instead of the release channel: each unit gets a signed upload of the image
 * (HaLowRouter 1.10 caps.mgmt.ota) through the agent it is reached through, which is handed the image once and keeps it
 * for every unit behind it; the server drops it there once no unit of the rollout is left to install through that agent.
 * Restarts are told by the unit's boot id (services/boot.ts), else its uptime.
 */
import { randomBytes } from "node:crypto";
import {
  applyNetworkChange, canonText, CONFIRM_S_DEFAULT, diffConfig, getPath, GUARD_REASONS, guardHits, JOB_UNIT_FINAL, JOB_UNIT_OK, networkChangeProblems,
  networkPaths, networkTimers, NETWORK_TIMER_GAP_S, ownsPath, sendablePath, setPath, stationsFirst, subnetOf, unacknowledged, wavesApart, withMeshTarget,
  type FirmwarePlan, type FirmwarePlanUnit, type GuardRule, type JobCounts, type JobDetail, type JobKind, type JobLogEntry,
  type JobPhase, type JobState, type JobSummary, type JobUnit, type JobUnitRole, type JobUnitState, type NetworkChange,
  type NetworkJobPlan, type NetworkJobRequest, type NetworkPlanUnit,
} from "@segap/shared";
import type { Ctx } from "../context.js";
import { audit } from "../audit.js";
import { decrypt, decryptSecrets, encrypt, NODE_SECRET_PATHS, SEGAP_SECRET_PATHS } from "../crypto.js";
import { exec, iso, many, one, type Queryable } from "../db.js";
import { parseFwup, parseMeshStatus, parseStatus, versionCmp } from "../halow.js";
import { badRequest, HttpError, notFound } from "../http.js";
import { armConfirms, cancelArm, holderName, type StoredArm } from "./arm.js";
import { callPath, fetchNodeConfig, latestRow, mergeKnown, pendingBlock, pushDeviceConfig, pushNodeConfig, storeSignedStatus } from "./configs.js";
import { statusBoot } from "./boot.js";
import { bootTime, finish, openFirmwarePending, type C } from "./confirmer.js";
import { blobIdFor, dropBlob, imageMeta, imageProblems, uploadImage, uploadRefusal, type ImageMeta } from "./images.js";
import { mgmtCapsOf, type PendingRow } from "./manage.js";
import { recordMgmt, signedCall, verifyCandidate } from "./mgmt.js";
import { notOpened } from "./routing.js";
import { getNodeRow, NODE_SELECT, ownedProblem, ownerOf, type NodeRow } from "./nodes.js";
import { setPartial, setRevisionHalow } from "./setconfig.js";
import { templateClear } from "./templates.js";

type J = Record<string, unknown>;
type JC = C & { live?: { pushNodes(ids: Iterable<string>): Promise<void>; broadcast(msg: unknown): void } };

/** How long a unit may take to restart into a change, for the network job's timer check. */
const AP_RESTART_EST_S = 30;
/** A unit's change is given up this long before its revert time (it would not be confirmed in time anyway). */
const CONFIRM_MARGIN_S = 30;
/** An AP's firmware: how long the job waits after it runs the new version for its stations to come back. */
const FW_STATIONS_WAIT_S = 180;
/** After a unit's revert or verify time, how long a job waits to hear how it ended before it gives up on knowing. */
const SETTLE_GIVE_UP_S = 900;

/* ---------------------------------------------------------------- rows */

interface JobRow {
  id: string;
  kind: JobKind;
  state: JobState;
  phase: JobPhase;
  title: string;
  params: J;
  secrets_enc: string | null;
  acknowledge: string[];
  user_id: string | null;
  username: string | null;
  ap_id: string | null;
  template_id: string | null;
  version: string | null;
  wave_size: number | null;
  wave: number | null;
  message: string | null;
  settled: boolean;
  arm: StoredArm | null;
  created_at: Date;
  started_at: Date | null;
  updated_at: Date;
  finished_at: Date | null;
}

interface UnitRow {
  job_id: string;
  node_id: string;
  role: JobUnitRole;
  lane: string | null;
  wave: number;
  seq: number;
  state: JobUnitState;
  paths: string[];
  confirm_s: number | null;
  unit_rev: string | null;
  pending_id: string | null;
  deadline: Date | null;
  message: string | null;
  data: J;
  verified_at: Date | null;
  started_at: Date | null;
  finished_at: Date | null;
  name: string;
  relay_node_id: string | null;
  relay_name: string | null;
}

const JOB_SELECT = `SELECT j.*, j.id::text AS id, u.username FROM node_jobs j LEFT JOIN users u ON u.id = j.user_id`;
const UNIT_SELECT = `SELECT ju.*, ju.job_id::text AS job_id, ju.pending_id::text AS pending_id, coalesce(n.name, n.hostname) AS name,
  n.relay_node_id, (SELECT coalesce(r.name, r.hostname) FROM nodes r WHERE r.id = n.relay_node_id) AS relay_name
  FROM node_job_units ju JOIN nodes n ON n.id = ju.node_id`;

const getJobRow = (db: Queryable, id: string) => one<JobRow>(db, `${JOB_SELECT} WHERE j.id = $1::bigint`, [id]);
const jobUnits = (db: Queryable, id: string) => many<UnitRow>(db, `${UNIT_SELECT} WHERE ju.job_id = $1::bigint ORDER BY ju.wave, ju.seq`, [id]);

const isFinal = (s: JobUnitState) => JOB_UNIT_FINAL.includes(s);
const nodeName = (n: Pick<NodeRow, "name" | "hostname">) => n.name ?? n.hostname;

/* ---------------------------------------------------------------- presentation */

function countsOf(units: Pick<UnitRow, "state" | "started_at">[]): JobCounts {
  const c: JobCounts = { total: units.length, ok: 0, failed: 0, active: 0, waiting: 0, cancelled: 0 };
  for (const u of units) {
    if (JOB_UNIT_OK.includes(u.state)) c.ok++;
    else if (u.state === "failed" || u.state === "reverted") c.failed++;
    else if (u.state === "cancelled") c.cancelled++;
    else if (u.state === "waiting") c.waiting++;
    else c.active++;
  }
  return c;
}

function toSummary(j: JobRow, units: Pick<UnitRow, "state" | "started_at">[]): JobSummary {
  return {
    id: j.id, kind: j.kind, state: j.state, phase: j.phase, title: j.title, message: j.message, settled: j.settled,
    createdAt: iso(j.created_at)!, startedAt: iso(j.started_at), finishedAt: iso(j.finished_at),
    user: j.user_id ? { id: j.user_id, username: j.username ?? "?" } : null,
    counts: countsOf(units), apId: j.ap_id, templateId: j.template_id, version: j.version,
    imageId: typeof j.params?.["imageId"] === "string" ? (j.params["imageId"] as string) : null, waveSize: j.wave_size, wave: j.wave,
  };
}

function toUnit(u: UnitRow): JobUnit {
  const d = u.data ?? {};
  return {
    nodeId: u.node_id, name: u.name, role: u.role, lane: u.lane, wave: u.wave, seq: u.seq, state: u.state, paths: u.paths ?? [],
    confirmS: u.confirm_s, unitRev: u.unit_rev, pendingId: u.pending_id, deadline: iso(u.deadline), message: u.message,
    fwBefore: typeof d["fwBefore"] === "string" ? d["fwBefore"] : null, fwAfter: typeof d["fwAfter"] === "string" ? d["fwAfter"] : null,
    relay: u.relay_node_id ? { nodeId: u.relay_node_id, name: u.relay_name ?? "?" } : null,
    verifiedAt: iso(u.verified_at), startedAt: iso(u.started_at), finishedAt: iso(u.finished_at),
  };
}

/** The job as GET /jobs/:id answers it, or null. */
export async function getJob(db: Queryable, id: string): Promise<JobDetail | null> {
  if (!/^\d{1,18}$/.test(id)) return null;
  const j = await getJobRow(db, id);
  if (!j) return null;
  const units = await jobUnits(db, id);
  const log = await many<{ at: Date; node_id: string | null; level: JobLogEntry["level"]; message: string }>(db,
    "SELECT * FROM (SELECT * FROM node_job_events WHERE job_id = $1::bigint ORDER BY id DESC LIMIT 500) e ORDER BY id", [id]);
  return {
    ...toSummary(j, units), params: j.params ?? {}, units: units.map(toUnit),
    log: log.map((e) => ({ at: iso(e.at)!, nodeId: e.node_id, level: e.level, message: e.message })),
  };
}

export async function getJobSummary(db: Queryable, id: string): Promise<JobSummary | null> {
  const j = await getJobRow(db, id);
  return j ? toSummary(j, await jobUnits(db, id)) : null;
}

/** GET /jobs: newest first. */
export async function listJobs(db: Queryable, f: { kind?: JobKind; state?: JobState; nodeId?: string; limit?: number }): Promise<JobSummary[]> {
  const where: string[] = [];
  const p: unknown[] = [];
  if (f.kind) { p.push(f.kind); where.push(`j.kind = $${p.length}`); }
  if (f.state) { p.push(f.state); where.push(`j.state = $${p.length}`); }
  if (f.nodeId) { p.push(f.nodeId); where.push(`EXISTS (SELECT 1 FROM node_job_units x WHERE x.job_id = j.id AND x.node_id = $${p.length})`); }
  p.push(f.limit ?? 100);
  const jobs = await many<JobRow>(db, `${JOB_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY j.id DESC LIMIT $${p.length}`, p);
  if (!jobs.length) return [];
  const units = await many<{ job_id: string; state: JobUnitState; started_at: Date | null }>(db,
    "SELECT job_id::text AS job_id, state, started_at FROM node_job_units WHERE job_id = ANY($1::bigint[])", [jobs.map((j) => j.id)]);
  return jobs.map((j) => toSummary(j, units.filter((u) => u.job_id === j.id)));
}

/* ---------------------------------------------------------------- writes */

interface UnitPatch {
  state?: JobUnitState;
  message?: string | null;
  unitRev?: string | null;
  pendingId?: string | number | null;
  deadline?: Date | string | null;
  paths?: string[];
  data?: J;
  verified?: boolean;
}

async function setUnit(db: Queryable, jobId: string, nodeId: string, patch: UnitPatch): Promise<void> {
  const sets: string[] = [];
  const p: unknown[] = [jobId, nodeId];
  const add = (sql: string, v: unknown) => {
    p.push(v);
    sets.push(sql.replace("?", `$${p.length}`));
  };
  if (patch.state) {
    add("state = ?", patch.state);
    if (isFinal(patch.state)) sets.push("finished_at = coalesce(finished_at, now())");
    if (patch.state !== "waiting" && patch.state !== "cancelled") sets.push("started_at = coalesce(started_at, now())");
  }
  if (patch.message !== undefined) add("message = ?", patch.message);
  if (patch.unitRev !== undefined) add("unit_rev = ?", patch.unitRev);
  if (patch.pendingId !== undefined) add("pending_id = ?::bigint", patch.pendingId === null ? null : String(patch.pendingId));
  if (patch.deadline !== undefined) add("deadline = ?::timestamptz", patch.deadline);
  if (patch.paths) add("paths = ?", patch.paths);
  if (patch.data) add("data = data || ?::jsonb", JSON.stringify(patch.data));
  if (patch.verified) sets.push("verified_at = coalesce(verified_at, now())");
  if (!sets.length) return;
  await exec(db, `UPDATE node_job_units SET ${sets.join(", ")} WHERE job_id = $1::bigint AND node_id = $2`, p);
}

async function setJob(db: Queryable, id: string, patch: { state?: JobState; phase?: JobPhase; message?: string | null; wave?: number;
  settled?: boolean; arm?: StoredArm | null; params?: J; clearSecrets?: boolean }): Promise<void> {
  const sets: string[] = ["updated_at = now()"];
  const p: unknown[] = [id];
  const add = (sql: string, v: unknown) => {
    p.push(v);
    sets.push(sql.replace("?", `$${p.length}`));
  };
  if (patch.state) add("state = ?", patch.state);
  if (patch.phase) add("phase = ?", patch.phase);
  if (patch.message !== undefined) add("message = ?", patch.message);
  if (patch.wave !== undefined) add("wave = ?", patch.wave);
  if (patch.arm !== undefined) add("arm = ?::jsonb", patch.arm === null ? null : JSON.stringify(patch.arm));
  if (patch.params) add("params = params || ?::jsonb", JSON.stringify(patch.params));
  if (patch.clearSecrets) sets.push("secrets_enc = NULL");
  if (patch.settled) sets.push("settled = true", "finished_at = coalesce(finished_at, now())");
  await exec(db, `UPDATE node_jobs SET ${sets.join(", ")} WHERE id = $1::bigint`, p);
}

async function jobLog(db: Queryable, jobId: string, nodeId: string | null, level: JobLogEntry["level"], message: string): Promise<void> {
  await exec(db, "INSERT INTO node_job_events (job_id, node_id, level, message) VALUES ($1::bigint, $2, $3, $4)", [jobId, nodeId, level, message.slice(0, 1000)]);
}

async function jobAudit(db: Queryable, job: Pick<JobRow, "id" | "kind" | "title" | "user_id">, action: string, summary: string, details: J = {},
  userId: string | null = null, targetNode?: string): Promise<void> {
  await audit(db, { userId, action, targetType: targetNode ? "node" : "job", targetId: targetNode ?? job.id, summary,
    details: { jobId: job.id, kind: job.kind, ...details, automatic: !userId } });
}

/** Sends the job's summary, and its units' summaries, to every UI. */
async function pushJob(c: JC, jobId: string): Promise<void> {
  if (!c.live) return;
  try {
    const s = await getJobSummary(c.db, jobId);
    if (s) c.live.broadcast({ type: "job", job: s });
    const ids = await many<{ node_id: string }>(c.db, "SELECT node_id FROM node_job_units WHERE job_id = $1::bigint", [jobId]);
    void c.live.pushNodes(ids.map((r) => r.node_id));
  } catch (e) {
    c.log.warn({ err: e, jobId }, "live job update failed");
  }
}

/* ---------------------------------------------------------------- unit preconditions */

/**
 * Why unit [n] cannot be in a job now ([] when it can): online, managed signed through a phone approved for it, the
 * firmware's commit-confirm (config jobs), encrypted secrets (when the job sends one) or firmware verify (rollouts),
 * nothing pending on it, in no other job.
 */
export function unitProblems(hub: Ctx["agents"], n: NodeRow, need: { confirm?: boolean; enc?: boolean; fwVerify?: boolean; jobId?: string }): string[] {
  const out: string[] = [];
  if (!n.online) out.push("offline");
  if (n.via_device_id && n.via_approved === false) out.push(`the phone it is reached through (${n.via_device_name ?? "?"}) is not approved for it`);
  let path: string | null = null;
  try {
    path = callPath(hub, n);
  } catch (e) {
    out.push((e as Error).message);
  }
  if (path && path !== "signed") {
    out.push(n.mgmt_key_enc ? "not managed signed now (its phone can't relay signed calls)" : "not paired with this server (signed management, HaLowRouter 1.9)");
  }
  if (path === "signed" && n.via_device_id && !hub.isOnline(n.via_device_id)) out.push("its phone is not connected");
  const caps = mgmtCapsOf(n);
  if (path === "signed") {
    if (need.confirm && !caps?.confirm) out.push("its firmware has no revert timer (commit-confirm)");
    if (need.enc && !caps?.enc) out.push("its firmware can't take encrypted secrets");
    if (need.fwVerify && !caps?.fwVerify) out.push("its firmware does not wait for a verify after an update");
  }
  const blocked = pendingBlock(n, need.jobId);
  if (blocked) out.push(blocked.message);
  return out;
}

/** The unit's configuration as it holds it now (read back signed and stored), secrets in clear. */
async function freshConfig(c: JC, n: NodeRow): Promise<J> {
  await fetchNodeConfig(c.db, c.ring, c.agents, n.id, false, false, c.log);
  const latest = await latestRow(c.db, "node", n.id);
  if (!latest) throw new HttpError(423, "offline", `${nodeName(n)}: no configuration`);
  return decryptSecrets(c.ring, latest.config, NODE_SECRET_PATHS) as J;
}

/** The stored configuration of [n], secrets in clear (null when none). */
async function storedConfig(c: Pick<C, "db" | "ring">, nodeId: string): Promise<J | null> {
  const latest = await latestRow(c.db, "node", nodeId);
  return latest ? (decryptSecrets(c.ring, latest.config, NODE_SECRET_PATHS) as J) : null;
}

const errText = (e: unknown) => (e instanceof Error && e.message ? e.message : String(e));

/* ---------------------------------------------------------------- network jobs: the plan */

interface NetworkContext {
  plan: NetworkJobPlan;
  ap: NodeRow;
  stations: NodeRow[];
  apCfg: J;
  link: { deviceId: string; linkId: string; add: string; remove: string | null; before: string[] } | null;
}

const halowClients = (raw: unknown): string[] => parseStatus(raw)?.halow.clients.map((c) => c.mac) ?? [];

/** What a network job of [req] would do ([NetworkJobPlan]); reads the AP (signed) for the stations it lists now. */
export async function planNetwork(c: JC, req: NetworkJobRequest): Promise<NetworkContext> {
  const ap = await getNodeRow(c.db, req.apId);
  if (!ap) throw notFound("no such unit");
  const change: NetworkChange = req.change;
  const sendsPass = typeof change.pass === "string" || (!!change.pass && typeof change.pass === "object");
  const problems: string[] = [];
  const warnings: string[] = [];
  const apProblems = unitProblems(c.agents, ap, { confirm: true, enc: sendsPass });
  // the AP as it is now: its stations (signed read), its configuration
  let raw: unknown = ap.last_status;
  if (!apProblems.length) {
    try {
      const r = await signedCall(c.db, c.ring, c.agents, ap, { method: "GET", path: "/api/status", timeoutMs: 8_000 }, c.log);
      if (r.status === 200 && r.json && typeof r.json === "object") {
        raw = r.json;
        await storeSignedStatus(c.db, ap.id, r.json as J);
      }
    } catch (e) {
      apProblems.push(`can't be read: ${errText(e)}`);
    }
    await fetchNodeConfig(c.db, c.ring, c.agents, ap.id, false, true, c.log).catch(() => null);
  }
  const apCfg = (await storedConfig(c, ap.id)) ?? {};
  const mode = parseStatus(raw)?.halow.mode ?? (getPath(apCfg, "halow.mode") as string | undefined) ?? ap.halow_mode;
  if (mode !== "ap") apProblems.push(`not a HaLow access point (its HaLow mode is ${mode ?? "unknown"})`);
  // the stations it lists: units under it over HaLow, and every station it has associated now
  const kids = (await many<NodeRow>(c.db, `${NODE_SELECT} WHERE n.parent_id = $1`, [ap.id]))
    .filter((k) => (k.link?.kind ?? "halow") === "halow" && k.halow_mode !== "ap" && k.id !== ap.id);
  const byId = new Map(kids.map((k) => [k.id, k]));
  const unknownStations: string[] = [];
  for (const mac of halowClients(raw)) {
    if ([...byId.values()].some((k) => k.halow_mac === mac)) continue;
    const hit = await one<{ id: string }>(c.db, "SELECT id FROM nodes WHERE halow_mac = $1 ORDER BY last_seen_at DESC LIMIT 1", [mac]);
    const row = hit ? await getNodeRow(c.db, hit.id) : null;
    if (row && row.id !== ap.id) byId.set(row.id, row);
    else unknownStations.push(mac);
  }
  for (const mac of unknownStations) problems.push(`the AP lists a station the server does not know (${mac}): every station must be in the job`);
  const stations = [...byId.values()].sort((a, b) => nodeName(a).localeCompare(nodeName(b)));
  if (req.stationIds) {
    const want = new Set(req.stationIds);
    for (const s of stations) if (!want.has(s.id)) problems.push(`${nodeName(s)} is a station of this AP and is not in the job: every station must be`);
    for (const id of want) if (!byId.has(id)) problems.push(`unit ${id} is not a station of this AP`);
  }
  // the change
  problems.push(...networkChangeProblems(change, apCfg));
  const paths = networkPaths(change);
  const timers = networkTimers(stations.length, req.confirmS, req.stationConfirmS);
  const stationsChange = paths.station.length > 0 && stations.length > 0;
  if (stationsChange && timers.station - timers.ap < NETWORK_TIMER_GAP_S) {
    problems.push(`the stations' revert timer (${timers.station} s) must be at least ${NETWORK_TIMER_GAP_S} s longer than the AP's (${timers.ap} s)`);
  }
  const after = applyNetworkChange(apCfg, change, "ap", "x".repeat(16));
  const guard = guardHits(paths.ap, { board: ap.board, before: apCfg, after });
  // a new HaLow LAN moves the stations to another subnet: the phone the AP is on must route it
  let link: NetworkContext["link"] = null;
  let linkUpdate: NetworkJobPlan["linkUpdate"] = null;
  const oldNet = subnetOf(getPath(apCfg, "halow.lan.ip"), getPath(apCfg, "halow.lan.mask"));
  const newNet = subnetOf(getPath(after, "halow.lan.ip"), getPath(after, "halow.lan.mask"));
  if (change.lan && newNet && newNet !== oldNet) {
    if (ap.via_serial && ap.via_device_id) {
      const dev = await latestRow(c.db, "device", ap.via_device_id);
      const links = Array.isArray(dev?.config?.["usbLinks"]) ? (dev!.config["usbLinks"] as J[]) : [];
      const l = links.find((x) => String(x["serial"] ?? "").toUpperCase() === ap.via_serial!.toUpperCase());
      if (l) {
        const before = Array.isArray(l["remoteSubnets"]) ? (l["remoteSubnets"] as unknown[]).map(String) : [];
        link = { deviceId: ap.via_device_id, linkId: String(l["id"] ?? ""), add: newNet, remove: oldNet && before.includes(oldNet) ? oldNet : null, before };
        linkUpdate = { deviceId: ap.via_device_id, deviceName: ap.via_device_name ?? "?", linkId: link.linkId, add: newNet, remove: link.remove };
      } else if (stations.length) {
        problems.push(`${ap.via_device_name ?? "the phone"} has no USB link for this AP in its configuration the server knows: it could not route the stations' new subnet ${newNet}`);
      }
    } else if (stations.length) {
      warnings.push(`the stations move to ${newNet}: the phone that reaches them must route it (the server can only update the phone the AP is on, by USB)`);
    }
    if (getPath(after, "halow.lan.nat") === true) warnings.push("NAT on the AP's HaLow LAN: the server reaches the stations only through a tunnel then");
    for (const s of stations) {
      const sc = await storedConfig(c, s.id);
      if (sc && getPath(sc, "wan.ifs.halow.dhcp") === false) problems.push(`${nodeName(s)} has a fixed address on its HaLow uplink: it would be cut off by a new HaLow LAN`);
    }
  }
  if (change.pass === undefined && change.open === undefined && (getPath(apCfg, "halow.pass") === "halowrouter" || getPath(apCfg, "halow.ssid") === "HaLowRouter")) {
    warnings.push("the network still runs HaLowRouter's default SSID or password: anyone in range can join it; set a new password (generate one) with this job");
  }
  // units that list this AP as a BASE but are not on it now would no longer find it after an SSID or password change
  if (paths.station.length && ap.halow_mac) {
    const others = await many<{ id: string; name: string; config: J }>(c.db,
      `SELECT DISTINCT ON (c.node_id) c.node_id AS id, coalesce(n.name, n.hostname) AS name, c.config FROM node_configs c JOIN nodes n ON n.id = c.node_id
        WHERE c.node_id <> $1 AND NOT (c.node_id = ANY($2::uuid[])) ORDER BY c.node_id, c.id DESC`, [ap.id, stations.map((s) => s.id)]);
    for (const o of others) {
      const bases = getPath(o.config, "halow.bases");
      if (Array.isArray(bases) && bases.some((b) => typeof b === "string" && b.toUpperCase() === ap.halow_mac!.toUpperCase())) {
        warnings.push(`${o.name} lists this AP as a BASE but is not on it now: it won't join it after the change until it gets the new settings too`);
      }
    }
  }
  const apOwned = ownedProblem(ap, paths.ap);
  if (apOwned) apProblems.push(apOwned);
  const planUnit = (n: NodeRow, role: "ap" | "station", ps: string[]): NetworkPlanUnit => ({
    nodeId: n.id, name: nodeName(n), role, online: n.online, ok: ps.length === 0, problems: ps,
    paths: role === "ap" ? paths.ap : paths.station, confirmS: role === "ap" ? timers.ap : paths.station.length ? timers.station : null,
    relay: n.relay_node_id ? { nodeId: n.relay_node_id, name: n.relay_name ?? "?" } : null,
  });
  const stationUnits = stations.map((s) => {
    const ps = unitProblems(c.agents, s, { confirm: paths.station.length > 0, enc: sendsPass });
    const owned = ownedProblem(s, paths.station);
    if (owned) ps.push(owned);
    if (s.halow_mode && !["sta", "station"].includes(s.halow_mode)) ps.push(`its HaLow mode is ${s.halow_mode}, not a station`);
    return planUnit(s, "station", ps);
  });
  const apUnit = planUnit(ap, "ap", apProblems);
  const plan: NetworkJobPlan = {
    ok: !problems.length && apUnit.ok && stationUnits.every((s) => s.ok),
    ap: apUnit, stations: stationUnits, unknownStations, problems, warnings, guard, timers, linkUpdate,
    pass: change.pass === undefined ? null : typeof change.pass === "string" ? "set" : "generate",
  };
  return { plan, ap, stations, apCfg, link };
}

/** A random WPA3-SAE password (24 characters). */
const newHalowPass = () => randomBytes(18).toString("base64url");

function networkTitle(change: NetworkChange, apCfg: J, ap: NodeRow): string {
  const parts: string[] = [];
  if (change.channel !== undefined || change.bw !== undefined) {
    parts.push(`channel ${String(getPath(apCfg, "halow.channel") ?? "?")} → ${change.channel ?? getPath(apCfg, "halow.channel") ?? "?"}` +
      (change.bw !== undefined ? ` at ${change.bw} MHz` : ""));
  }
  if (change.region !== undefined) parts.push(`region ${change.region}`);
  if (change.ssid !== undefined) parts.push(`SSID ${change.ssid}`);
  if (change.pass !== undefined) parts.push("new password");
  if (change.open !== undefined) parts.push(change.open ? "open network" : "closed network");
  if (change.lan) parts.push("HaLow LAN");
  return `${parts.join(", ") || "network change"} on ${nodeName(ap)}`;
}

/** Starts a network job (POST /jobs/network): refused (409 job_refused, details.plan) unless its plan is clean. */
export async function createNetworkJob(c: JC, req: NetworkJobRequest, userId: string): Promise<string> {
  const { plan, ap, stations, apCfg, link } = await planNetwork(c, req);
  if (!plan.ok) {
    throw new HttpError(409, "job_refused", `the network job can't start: ${[...plan.problems, ...[plan.ap, ...plan.stations].flatMap((u) => u.problems.map((p) => `${u.name}: ${p}`))].slice(0, 4).join("; ")}`,
      { plan });
  }
  const missing = unacknowledged(plan.guard, req.acknowledge);
  if (missing.length) {
    throw new HttpError(409, "guard_unacknowledged",
      `this change needs an acknowledgement: it ${missing.map((h) => h.reason.replace(/:.*/, "")).join("; it ")}`, { guard: missing });
  }
  const change = req.change;
  const pass = change.pass === undefined ? null : typeof change.pass === "string" ? change.pass : newHalowPass();
  const params: J = {
    apId: ap.id, change: { ...change, ...(change.pass !== undefined ? { pass: typeof change.pass === "string" ? "set" : "generated" } : {}) },
    stationIds: stations.map((s) => s.id), timers: plan.timers, comment: req.comment ?? null, warnings: plan.warnings,
    ...(link ? { link } : {}),
  };
  const row = await one<{ id: string }>(c.db,
    `INSERT INTO node_jobs (kind, state, phase, title, params, secrets_enc, acknowledge, user_id, ap_id, started_at)
     VALUES ('network', 'running', 'applying', $1, $2, $3, $4, $5, $6, now()) RETURNING id::text AS id`,
    [networkTitle(change, apCfg, ap), JSON.stringify(params), pass ? encrypt(c.ring, JSON.stringify({ pass })) : null,
      req.acknowledge ?? [], userId, ap.id]);
  const id = row!.id;
  const paths = networkPaths(change);
  let seq = 0;
  for (const s of stations) {
    await exec(c.db, `INSERT INTO node_job_units (job_id, node_id, role, wave, seq, paths, confirm_s) VALUES ($1::bigint, $2, 'station', 0, $3, $4, $5)`,
      [id, s.id, seq++, paths.station, paths.station.length ? plan.timers.station : null]);
  }
  await exec(c.db, `INSERT INTO node_job_units (job_id, node_id, role, wave, seq, paths, confirm_s) VALUES ($1::bigint, $2, 'ap', 1, 0, $3, $4)`,
    [id, ap.id, paths.ap, plan.timers.ap]);
  const job = (await getJobRow(c.db, id))!;
  await jobLog(c.db, id, null, "info", `started: ${job.title}; ${stations.length} station(s), the AP's timer ${plan.timers.ap} s` +
    (paths.station.length ? `, the stations' ${plan.timers.station} s` : ""));
  await jobAudit(c.db, job, "job.create", `started a network job: ${job.title}`,
    { apId: ap.id, stations: stations.map((s) => s.id), paths, timers: plan.timers, acknowledge: req.acknowledge ?? [], pass: plan.pass }, userId);
  void pushJob(c, id);
  return id;
}

/* ---------------------------------------------------------------- network jobs: running */

async function jobSecrets(c: JC, job: JobRow): Promise<{ pass?: string }> {
  if (!job.secrets_enc) return {};
  try {
    return JSON.parse(decrypt(c.ring, job.secrets_enc)) as { pass?: string };
  } catch {
    return {};
  }
}

/** The change as the job applies it: the stored one, with the password it keeps encrypted. */
function jobChange(job: JobRow, secrets: { pass?: string }): { change: NetworkChange; pass: string | null } {
  const stored = (job.params["change"] ?? {}) as J;
  const change = { ...stored } as NetworkChange & { pass?: unknown };
  if (stored["pass"] !== undefined) change.pass = secrets.pass ?? "";
  return { change: change as NetworkChange, pass: secrets.pass ?? null };
}

/** The phone's USB link with its "Networks behind the RC32" set to [subnets] (config.put, as a save in the app). */
async function setLinkSubnets(c: JC, job: JobRow, link: { deviceId: string; linkId: string }, subnets: string[], why: string): Promise<void> {
  const latest = await latestRow(c.db, "device", link.deviceId);
  if (!latest) throw new HttpError(409, "conflict", "the phone's configuration is not known");
  const cfg = decryptSecrets(c.ring, latest.config, SEGAP_SECRET_PATHS) as J;
  const links = Array.isArray(cfg["usbLinks"]) ? (cfg["usbLinks"] as J[]) : [];
  const l = links.find((x) => String(x["id"]) === link.linkId);
  if (!l) throw new HttpError(409, "conflict", "the phone no longer has that USB link");
  const cur = Array.isArray(l["remoteSubnets"]) ? (l["remoteSubnets"] as unknown[]).map(String) : [];
  if (cur.length === subnets.length && cur.every((x, i) => x === subnets[i])) return;
  l["remoteSubnets"] = subnets;
  await pushDeviceConfig(c.db, c.ring, c.agents, link.deviceId, cfg, latest.rev_id ?? latest.rev, job.user_id as string, `job #${job.id}: ${why}`);
  await jobLog(c.db, job.id, null, "info", `the phone's USB link now routes ${subnets.join(", ") || "no network"} behind the AP (${why})`);
}

async function pendingOf(db: Queryable, id: string | null): Promise<PendingRow | null> {
  return id ? one<PendingRow>(db, "SELECT * FROM node_config_pending WHERE id = $1::bigint", [id]) : null;
}

/** Sends [target] to unit [n] as a step of [job]; records the unit's pending change. Throws what the push throws. */
async function applyToUnit(c: JC, job: JobRow, u: UnitRow, n: NodeRow, target: J, o: { confirmS: number; hold: boolean; acknowledge: string[] }) {
  await setUnit(c.db, job.id, u.node_id, { state: "applying", message: null });
  const rules = o.acknowledge as GuardRule[];
  try {
    const r = await pushNodeConfig(c.db, c.ring, c.agents, n.id, target, {
      apply: true, userId: job.user_id as string, comment: `job #${job.id}: ${job.title}`, log: c.log, acknowledge: rules, confirmS: o.confirmS,
      autoConfirm: !o.hold, job: { id: job.id, hold: o.hold },
    });
    const p = r.pending ? await pendingOf(c.db, r.pending.id) : null;
    await audit(c.db, { userId: job.user_id, action: "node.config.put", targetType: "node", targetId: n.id,
      summary: `job #${job.id}: changed ${nodeName(n)} (${r.paths.join(", ") || "nothing"})`,
      details: { jobId: job.id, paths: r.paths, confirmS: o.confirmS, acknowledge: rules, pending: r.pending?.id ?? null, ok: true } });
    return { result: r, pending: p };
  } catch (e) {
    await audit(c.db, { userId: job.user_id, action: "node.config.put", targetType: "node", targetId: n.id,
      summary: `job #${job.id}: changing ${nodeName(n)} failed: ${errText(e)}`,
      details: { jobId: job.id, ok: false, error: e instanceof HttpError ? { code: e.code, message: e.message } : { message: errText(e) } } });
    throw e;
  }
}

/** The apply step of a network job: the phone's link, the stations, the timer check, the AP; then it verifies. */
async function applyNetwork(c: JC, job: JobRow, units: UnitRow[]): Promise<void> {
  const secrets = await jobSecrets(c, job);
  const { change, pass } = jobChange(job, secrets);
  if (job.params["change"] && (job.params["change"] as J)["pass"] !== undefined && !secrets.pass) {
    return failJob(c, job, "the new HaLow password is no longer available (the server restarted before it was applied): nothing was changed; start the job again");
  }
  const timers = (job.params["timers"] ?? {}) as { ap: number; station: number };
  const link = (job.params["link"] ?? null) as { deviceId: string; linkId: string; add: string; remove: string | null; before: string[] } | null;
  if (link) {
    try {
      await setLinkSubnets(c, job, link, [...link.before.filter((x) => x !== link.add), link.add], `the stations' new subnet ${link.add}, before the AP changes`);
      await setJob(c.db, job.id, { params: { linkAdded: true } });
    } catch (e) {
      return failJob(c, job, `the phone's USB link could not route the new subnet ${link.add}: ${errText(e)}; nothing was changed`);
    }
  }
  const stations = units.filter((u) => u.role === "station");
  const changed = stations.filter((u) => u.paths.length);
  let first: number | null = null;
  for (const u of changed) {
    const n = await getNodeRow(c.db, u.node_id);
    if (!n) return failJob(c, job, `a station is gone: nothing more is applied`);
    try {
      const target = applyNetworkChange(await freshConfig(c, n), change, "station", pass);
      const { pending } = await applyToUnit(c, job, u, n, target, { confirmS: timers.station, hold: true, acknowledge: ["halow-radio"] });
      if (!pending) throw new HttpError(409, "conflict", "the unit took the change without a revert timer");
      first ??= new Date(pending.created_at).getTime();
      await setUnit(c.db, job.id, u.node_id, { state: "applied", pendingId: pending.id, unitRev: pending.unit_rev, deadline: pending.deadline,
        message: "applied; it restarts into the change and is cut off until the AP changes too" });
      await jobLog(c.db, job.id, n.id, "info", `${nodeName(n)}: applied with a ${timers.station} s revert timer`);
    } catch (e) {
      await setUnit(c.db, job.id, u.node_id, { state: "failed", message: errText(e) });
      await jobLog(c.db, job.id, u.node_id, "error", `${u.name}: ${errText(e)}`);
      return failJob(c, job, `${u.name} did not take the change (${errText(e)}): the AP was not changed; the stations that took it go back by themselves`);
    }
  }
  // the AP's timer must run out first: its revert time (from about now) before every station's
  if (first !== null) {
    const apEnd = Date.now() + (AP_RESTART_EST_S + timers.ap + CONFIRM_MARGIN_S) * 1000;
    const staEnd = first + timers.station * 1000;
    if (apEnd > staEnd) {
      return failJob(c, job, `applying the stations took too long: the AP's revert timer would no longer run out before theirs; the AP was not changed and the stations go back by themselves`);
    }
  }
  const apU = units.find((u) => u.role === "ap")!;
  const apN = await getNodeRow(c.db, apU.node_id);
  if (!apN) return failJob(c, job, "the AP is gone");
  try {
    const target = applyNetworkChange(await freshConfig(c, apN), change, "ap", pass);
    const { pending } = await applyToUnit(c, job, apU, apN, target, { confirmS: timers.ap, hold: true, acknowledge: ["halow-radio", "halow-ap"] });
    if (!pending) throw new HttpError(409, "conflict", "the AP took the change without a revert timer");
    await setUnit(c.db, job.id, apU.node_id, { state: "applied", pendingId: pending.id, unitRev: pending.unit_rev, deadline: pending.deadline,
      message: "applied; it restarts into the change" });
    await jobLog(c.db, job.id, apN.id, "info", `${nodeName(apN)} (the AP): applied with a ${timers.ap} s revert timer`);
  } catch (e) {
    await setUnit(c.db, job.id, apU.node_id, { state: "failed", message: errText(e) });
    return failJob(c, job, `the AP did not take the change (${errText(e)}): the stations that took it go back by themselves`);
  }
  for (const u of stations.filter((x) => !x.paths.length)) await setUnit(c.db, job.id, u.node_id, { state: "verifying", message: "unchanged: waiting for it to come back" });
  await setJob(c.db, job.id, { phase: "verifying", clearSecrets: true, message: "applied: waiting for every unit to come back with the change" });
  await jobLog(c.db, job.id, null, "info", "applied to every unit: waiting for each to come back with the change");
}

interface UnitRead {
  raw: J | null;
  pending: { rev: string | null; remainingS: number | null } | null;
  error: string | null;
}

/** A signed status read of unit [nodeId] (null raw: not reachable now). */
async function readUnit(c: JC, nodeId: string, timeoutMs = 6_000): Promise<UnitRead> {
  const n = await getNodeRow(c.db, nodeId);
  if (!n) return { raw: null, pending: null, error: "gone" };
  try {
    const r = await signedCall(c.db, c.ring, c.agents, n, { method: "GET", path: "/api/status", timeoutMs }, c.log);
    if (r.status !== 200 || !r.json || typeof r.json !== "object") return { raw: null, pending: null, error: `answered ${r.status}` };
    await storeSignedStatus(c.db, n.id, r.json as J);
    const st = parseStatus(r.json);
    return { raw: r.json as J, pending: st?.configPending ? { rev: st.configPending.rev, remainingS: st.configPending.remainingS } : null, error: null };
  } catch (e) {
    return { raw: null, pending: null, error: errText(e) };
  }
}

/** The verify (and confirm) step of a network job. */
async function verifyNetwork(c: JC, job: JobRow, units: UnitRow[]): Promise<void> {
  const apU = units.find((u) => u.role === "ap")!;
  const stations = units.filter((u) => u.role === "station");
  if (apU.state !== "confirmed") {
    const ap = await readUnit(c, apU.node_id);
    if (ap.raw && !ap.pending && (await keeps(c, job, apU))) {
      // confirmed meanwhile: by the phone, which held the server's signed confirm while it had lost the server
      apU.state = "confirmed";
    } else if (ap.raw) {
      if (!ap.pending) return failJob(c, job, "the AP no longer waits for the change (it went back, or it was reverted on the unit): the stations go back by themselves");
      if (ap.pending.rev !== apU.unit_rev) return failJob(c, job, "the AP waits for another change than the job's");
      if (apU.state !== "verified") {
        await setUnit(c.db, job.id, apU.node_id, { state: "verified", verified: true, message: "runs the change" });
        await jobLog(c.db, job.id, apU.node_id, "info", `${apU.name} (the AP) runs the change`);
        apU.state = "verified";
      }
      await setUnit(c.db, job.id, apU.node_id, { data: { clients: halowClients(ap.raw), remainingS: ap.pending.remainingS, readAt: Date.now() } });
      apU.data = { ...apU.data, clients: halowClients(ap.raw), remainingS: ap.pending.remainingS, readAt: Date.now() };
    }
    if (apU.state !== "verified" && apU.state !== "confirmed") {
      if (giveUp(apU)) return failJob(c, job, "the AP did not come back with the change before its revert time: every unit goes back by itself");
      return;
    }
    // the stations, now that the AP runs the change
    const apClients = new Set((apU.data["clients"] as string[] | undefined) ?? []);
    for (const s of stations) {
      if (s.state === "verified" || isFinal(s.state)) continue;
      const n = await getNodeRow(c.db, s.node_id);
      if (!n) continue;
      if (n.ip_candidate) await verifyCandidate(c.db, c.ring, c.agents, n, c.log).catch(() => false);
      const r = await readUnit(c, s.node_id);
      if (!r.raw) continue;
      if (s.paths.length) {
        if (!r.pending && (await keeps(c, job, s))) continue;
        if (!r.pending) return failJob(c, job, `${s.name} no longer waits for the change (it went back?): nothing more is confirmed, every unit goes back by itself`);
        if (r.pending.rev !== s.unit_rev) return failJob(c, job, `${s.name} waits for another change than the job's`);
      } else if (n.halow_mac && !apClients.has(n.halow_mac)) {
        continue; // answered, but the AP's list read after its restart does not have it yet
      }
      await setUnit(c.db, job.id, s.node_id, { state: "verified", verified: true, message: s.paths.length ? "back with the change" : "back on the AP" });
      await jobLog(c.db, job.id, s.node_id, "info", `${s.name} is back${s.paths.length ? " with the change" : ""}`);
      s.state = "verified";
    }
    if (apU.state === "confirmed") return; // the phone confirmed the AP: the stations are confirmed next round
    if (!stations.every((s) => s.state === "verified" || isFinal(s.state))) {
      const remaining = apRemaining(apU);
      if (remaining !== null && remaining < CONFIRM_MARGIN_S) {
        const late = stations.filter((s) => s.state !== "verified").map((s) => s.name).join(", ");
        return failJob(c, job, `not every station came back before the AP's revert time (${late}): nothing is confirmed, every unit goes back by itself`);
      }
      return;
    }
    if (job.phase !== "confirming") {
      await setJob(c.db, job.id, { phase: "confirming", message: "every unit runs the change: confirming the AP, then the stations" });
      await jobLog(c.db, job.id, null, "info", "every unit is back with the change: confirming the AP, then the stations");
    }
    // S17: the agent holds the confirms, signed in advance, in case it loses the server from here on
    if (!job.arm) {
      const items = [apU, ...stations.filter((s) => s.paths.length && s.state !== "confirmed")];
      const rows = await Promise.all(items.map((u) => getNodeRow(c.db, u.node_id)));
      if (rows.every((r): r is NodeRow => !!r)) {
        const { arm, reason } = await armConfirms(c, `job${job.id}-${Date.now().toString(36)}`, items.map((u, i) => ({
          n: rows[i]!, path: "/api/config/confirm" as const, query: { rev: u.unit_rev ?? "" }, pendingId: u.pending_id,
        })));
        if (arm) {
          await setJob(c.db, job.id, { arm });
          job.arm = arm;
          const holder = await holderName(c.db, arm.deviceId);
          await jobLog(c.db, job.id, null, "info", `${holder} holds the ${arm.entries.length} confirm(s), signed in advance, for ${Math.round(arm.validMs / 1000)} s in case it loses the server`);
          await jobAudit(c.db, job, "job.arm", `job #${job.id}: armed ${arm.entries.length} pre-signed confirm(s) on ${holder}`, { armId: arm.id, validMs: arm.validMs });
        } else {
          await jobLog(c.db, job.id, null, "info", `no confirms held by the phone (${reason})`);
        }
      }
    }
    // the AP first
    const ok = await confirmUnit(c, job, apU);
    if (ok === false) {
      await cancelArm(c, job.arm);
      return failJob(c, job, "the AP did not take the confirm: nothing more is confirmed; the stations go back by themselves (the AP too, if it still waits)");
    }
    if (ok === null) return; // not answering now: the next round tries again (its timer still runs)
  }
  // then each station that changed (the AP is confirmed: a station that is not confirmed in time is cut off from it)
  let open = false;
  for (const s of stations) {
    if (isFinal(s.state)) continue;
    if (!s.paths.length) {
      await setUnit(c.db, job.id, s.node_id, { state: "unchanged", message: "nothing to change: it came back on the AP" });
      continue;
    }
    if (s.state !== "verified" && s.state !== "confirming") {
      // not read back in this process (a restart after the AP was confirmed): a read first, never a confirm without one
      const r = await readUnit(c, s.node_id);
      if (r.raw && !r.pending && (await keeps(c, job, s))) continue;
      if (!r.raw || !r.pending || r.pending.rev !== s.unit_rev) {
        if (r.raw && !r.pending) await setUnit(c.db, job.id, s.node_id, { state: "failed", message: "no longer waits for the change: it went back (the AP keeps it)" });
        else open = true;
        continue;
      }
      await setUnit(c.db, job.id, s.node_id, { state: "verified", verified: true });
    }
    const ok = await confirmUnit(c, job, s);
    if (ok === null) open = true;
  }
  if (open) return;
  await cancelArm(c, job.arm);
  const after = await jobUnits(c.db, job.id);
  const failed = after.filter((u) => u.state === "failed" || u.state === "reverted");
  await linkAfter(c, job, after);
  if (failed.length) {
    await setJob(c.db, job.id, { state: "failed", phase: "done", settled: true, message: `the AP is confirmed, but ${failed.map((u) => u.name).join(", ")} could not be: check them` });
    await jobAudit(c.db, job, "job.failed", `job #${job.id} failed: ${failed.map((u) => u.name).join(", ")} not confirmed`);
  } else {
    await setJob(c.db, job.id, { state: "done", phase: "done", settled: true, message: "every unit runs the change" });
    await jobLog(c.db, job.id, null, "info", "done: every unit runs the change");
    await jobAudit(c.db, job, "job.done", `job #${job.id} done: ${job.title}`);
  }
}

/**
 * A unit that no longer waits for the job's change: whether it keeps it (its saved configuration is the job's revision:
 * confirmed by the phone that held the server's signed confirm, or on the unit itself). Then its change is finished as
 * confirmed.
 */
async function keeps(c: JC, job: JobRow, u: UnitRow): Promise<boolean> {
  const n = await getNodeRow(c.db, u.node_id);
  if (!n || !u.unit_rev) return false;
  try {
    const r = await signedCall(c.db, c.ring, c.agents, n, { method: "GET", path: "/api/config", query: { saved: "1" }, timeoutMs: 8_000 }, c.log);
    const rev = r.status === 200 && r.json && typeof r.json === "object" ? (r.json as J)["rev"] : null;
    if (rev !== u.unit_rev) return false;
  } catch {
    return false;
  }
  const p = await pendingOf(c.db, u.pending_id);
  if (p && !p.finished_at) await finish(c, p, n, "confirmed", "the unit keeps the change (confirmed by the phone or router that held the server's signed confirm)");
  await setUnit(c.db, job.id, u.node_id, { state: "confirmed", message: "confirmed (by the phone, while the server was out of reach)" });
  await jobLog(c.db, job.id, u.node_id, "info", `${u.name} keeps the change: confirmed by the phone or router that held its confirm while the server was out of reach`);
  u.state = "confirmed";
  return true;
}

/** The AP's seconds left before it reverts, from its last read (counted down since), else from the server's estimate. */
function apRemaining(u: UnitRow): number | null {
  const rem = typeof u.data["remainingS"] === "number" ? (u.data["remainingS"] as number) : null;
  const at = typeof u.data["readAt"] === "number" ? (u.data["readAt"] as number) : null;
  if (rem !== null && at !== null) return rem - (Date.now() - at) / 1000;
  return u.deadline ? (new Date(u.deadline).getTime() - Date.now()) / 1000 : null;
}

/** A unit has not been verified and its revert time (the server's estimate) has passed. */
const giveUp = (u: UnitRow) => !!u.deadline && Date.now() > new Date(u.deadline).getTime() + CONFIRM_MARGIN_S * 1000;

/**
 * Confirms unit [u]'s change (signed POST /api/config/confirm?rev=): true when the unit took it (or the phone already
 * delivered it), false when the unit refused it (it no longer waits for that revision), null when it did not answer
 * (try again: its timer still runs) or the unit is past its revert time (then false).
 */
async function confirmUnit(c: JC, job: JobRow, u: UnitRow): Promise<boolean | null> {
  const p = await pendingOf(c.db, u.pending_id);
  const n = await getNodeRow(c.db, u.node_id);
  if (!n) return false;
  if (p?.finished_at) {
    // finished meanwhile (the phone delivered the confirm, or the unit reverted)
    await syncFromPending(c, job, u, p);
    return p.state === "confirmed";
  }
  await setUnit(c.db, job.id, u.node_id, { state: "confirming" });
  try {
    const r = await signedCall(c.db, c.ring, c.agents, n, { method: "POST", path: "/api/config/confirm", query: { rev: u.unit_rev ?? "" }, timeoutMs: 10_000 }, c.log);
    if (r.status >= 200 && r.status < 300) {
      if (p) await finish(c, p, n, "confirmed", `confirmed by job #${job.id} once every unit of the network showed the change`, null);
      await setUnit(c.db, job.id, u.node_id, { state: "confirmed", message: "confirmed" });
      await jobLog(c.db, job.id, n.id, "info", `${nodeName(n)}: confirmed`);
      return true;
    }
    const msg = `refused the confirm (${r.status}): it no longer waits for the job's revision`;
    await setUnit(c.db, job.id, u.node_id, { state: "failed", message: msg });
    await jobLog(c.db, job.id, n.id, "error", `${nodeName(n)} ${msg}`);
    if (p) await exec(c.db, "UPDATE node_config_pending SET job_hold = false, auto_confirm = false WHERE id = $1", [p.id]);
    return false;
  } catch (e) {
    await jobLog(c.db, job.id, n.id, "warn", `${nodeName(n)}: the confirm did not go through (${errText(e)}); trying again`);
    await setUnit(c.db, job.id, u.node_id, { state: "verified", message: `confirm not answered yet: ${errText(e)}` });
    if (giveUp(u)) {
      await setUnit(c.db, job.id, u.node_id, { state: "failed", message: `not confirmed before its revert time: ${errText(e)}` });
      if (p) await exec(c.db, "UPDATE node_config_pending SET job_hold = false, auto_confirm = false WHERE id = $1", [p.id]);
      return false;
    }
    return null;
  }
}

/** After a network job: the phone's link keeps the AP's subnet as the AP ended (the new one when it was confirmed). */
async function linkAfter(c: JC, job: JobRow, units: UnitRow[]): Promise<void> {
  const link = (job.params["link"] ?? null) as { deviceId: string; linkId: string; add: string; remove: string | null; before: string[] } | null;
  if (!link || job.params["linkAdded"] !== true || job.params["linkDone"] === true) return;
  const ap = units.find((u) => u.role === "ap");
  const kept = ap?.state === "confirmed";
  const subnets = kept ? [...link.before.filter((x) => x !== link.remove && x !== link.add), link.add] : link.before;
  try {
    await setLinkSubnets(c, job, link, subnets, kept ? `the AP keeps ${link.add}` : `the AP went back to its HaLow LAN`);
    await setJob(c.db, job.id, { params: { linkDone: true } });
  } catch (e) {
    await jobLog(c.db, job.id, null, "warn", `could not update the phone's USB link after the job: ${errText(e)}`);
  }
}

/* ---------------------------------------------------------------- mesh jobs */

/** One member of a mesh job as services/meshes.ts plans it. */
export interface MeshJobUnit {
  nodeId: string;
  role: "gateway" | "point";
  /** What it gets by key path, the password masked (the job keeps the password encrypted until it is applied). */
  target: J;
  /** The key paths that change ([]: unchanged, the job only checks it comes back). */
  paths: string[];
}

/**
 * Starts a mesh job (POST /meshes/:id/apply, CONFIG-SETS.md section 2): [units] in their apply order (each group's units
 * reached through another member before it), the points first with the longer revert timer, the gateways last with the
 * shorter one. [pass]: the mesh's password in clear when a member gets it (kept encrypted with the job until it is
 * applied). Refusals (problems, guard rules) are the caller's.
 */
export async function createMeshJob(c: JC, req: { meshId: string; meshName: string; rev: number; units: MeshJobUnit[]; timers: { gateway: number; point: number };
  pass: string | null; acknowledge: string[]; comment: string | null; warnings: string[]; userId: string }): Promise<string> {
  const gws = req.units.filter((u) => u.role === "gateway");
  const points = req.units.filter((u) => u.role === "point");
  const title = `Mesh ${req.meshName} revision ${req.rev}: ${gws.length} gateway(s), ${points.length} point(s)`;
  const params: J = {
    meshId: req.meshId, meshName: req.meshName, meshRev: req.rev, timers: req.timers, comment: req.comment, warnings: req.warnings,
    members: req.units.map((u) => ({ nodeId: u.nodeId, role: u.role, gw: typeof u.target["halow.mesh_gw_id"] === "number" ? u.target["halow.mesh_gw_id"] : null })),
    pass: req.pass ? "set" : null,
  };
  const row = await one<{ id: string }>(c.db,
    `INSERT INTO node_jobs (kind, state, phase, title, params, secrets_enc, acknowledge, user_id, started_at)
     VALUES ('mesh', 'running', 'applying', $1, $2, $3, $4, $5, now()) RETURNING id::text AS id`,
    [title, JSON.stringify(params), req.pass ? encrypt(c.ring, JSON.stringify({ pass: req.pass })) : null, req.acknowledge, req.userId]);
  const id = row!.id;
  const add = (u: MeshJobUnit, role: "ap" | "station", wave: number, seq: number, confirmS: number) => exec(c.db,
    `INSERT INTO node_job_units (job_id, node_id, role, wave, seq, paths, confirm_s, data) VALUES ($1::bigint, $2, $3, $4, $5, $6, $7, $8)`,
    [id, u.nodeId, role, wave, seq, u.paths, u.paths.length ? confirmS : null,
      JSON.stringify({ meshRole: u.role, target: u.target, mode: u.target["halow.mode"] ?? null })]);
  for (let i = 0; i < points.length; i++) await add(points[i]!, "station", 0, i, req.timers.point);
  for (let i = 0; i < gws.length; i++) await add(gws[i]!, "ap", 1, i, req.timers.gateway);
  const job = (await getJobRow(c.db, id))!;
  await jobLog(c.db, id, null, "info", `started: ${title}; the gateways' revert timer ${req.timers.gateway} s, the points' ${req.timers.point} s`);
  await jobAudit(c.db, job, "job.create", `started a mesh job: ${title}`, { meshId: req.meshId, rev: req.rev, timers: req.timers, acknowledge: req.acknowledge,
    units: req.units.map((u) => ({ nodeId: u.nodeId, role: u.role, paths: u.paths })), pass: req.pass ? "set" : null }, req.userId);
  void pushJob(c, id);
  return id;
}

/** What a mesh member should report as its HaLow mode, when its status says (true when it does not say). */
function modeShown(raw: J | null, u: UnitRow): boolean {
  const want = typeof u.data["mode"] === "string" ? (u.data["mode"] as string) : null;
  const mode = parseStatus(raw)?.halow.mode ?? null;
  return !want || !mode || mode === want;
}

/** A changed member that runs the change is in the mesh: in its mode, and its firmware reports no mesh conflict. */
function meshing(raw: J | null, u: UnitRow): boolean {
  if (!modeShown(raw, u)) return false;
  return !(parseMeshStatus(raw)?.conflicts.length);
}

/** The apply step of a mesh job: the points (the longer timer), the timer check, the gateways; then it verifies. */
async function applyMesh(c: JC, job: JobRow, units: UnitRow[]): Promise<void> {
  const secrets = await jobSecrets(c, job);
  if (job.params["pass"] === "set" && !secrets.pass) {
    return failJob(c, job, "the mesh's password is no longer available (the server restarted before it was applied): nothing was changed; apply the mesh again");
  }
  const timers = (job.params["timers"] ?? {}) as { gateway: number; point: number };
  const points = units.filter((u) => u.role === "station");
  const gws = units.filter((u) => u.role === "ap");
  // the rules a mesh change stands for, and those acknowledged when it started
  const acknowledge = [...new Set([...job.acknowledge, "halow-radio", "halow-mesh", "halow-bases", "halow-ap"])];
  const send = async (u: UnitRow, confirmS: number, what: string): Promise<PendingRow> => {
    const n = await getNodeRow(c.db, u.node_id);
    if (!n) throw new HttpError(404, "not_found", "the unit is gone");
    const target = withMeshTarget(await freshConfig(c, n), (u.data["target"] ?? {}) as J, secrets.pass ?? null);
    const { pending } = await applyToUnit(c, job, u, n, target, { confirmS, hold: true, acknowledge });
    if (!pending) throw new HttpError(409, "conflict", "the unit took the change without a revert timer");
    await setUnit(c.db, job.id, u.node_id, { state: "applied", pendingId: pending.id, unitRev: pending.unit_rev, deadline: pending.deadline, message: what });
    await jobLog(c.db, job.id, n.id, "info", `${nodeName(n)}: applied with a ${confirmS} s revert timer`);
    return pending;
  };
  let first: number | null = null;
  for (const u of points.filter((x) => x.paths.length)) {
    try {
      const p = await send(u, timers.point, "applied; it restarts into the mesh and is cut off until the gateways change too");
      first ??= new Date(p.created_at).getTime();
    } catch (e) {
      await setUnit(c.db, job.id, u.node_id, { state: "failed", message: errText(e) });
      await jobLog(c.db, job.id, u.node_id, "error", `${u.name}: ${errText(e)}`);
      return failJob(c, job, `${u.name} did not take the change (${errText(e)}): no gateway was changed; the points that took it go back by themselves`);
    }
  }
  // the gateways' timers must run out first: their revert time (from about now) before every point's
  const changing = gws.filter((g) => g.paths.length);
  if (first !== null && changing.length) {
    const gwEnd = Date.now() + (AP_RESTART_EST_S * changing.length + timers.gateway + CONFIRM_MARGIN_S) * 1000;
    if (gwEnd > first + timers.point * 1000) {
      return failJob(c, job, "applying the points took too long: the gateways' revert timer would no longer run out before theirs; no gateway was changed and the points go back by themselves");
    }
  }
  for (const g of changing) {
    try {
      await send(g, timers.gateway, "applied; it restarts into the mesh");
    } catch (e) {
      await setUnit(c.db, job.id, g.node_id, { state: "failed", message: errText(e) });
      await jobLog(c.db, job.id, g.node_id, "error", `${g.name}: ${errText(e)}`);
      return failJob(c, job, `${g.name} (a gateway) did not take the change (${errText(e)}): the members that took it go back by themselves`);
    }
  }
  for (const u of units.filter((x) => !x.paths.length)) await setUnit(c.db, job.id, u.node_id, { state: "verifying", message: "unchanged: waiting for it to come back" });
  await setJob(c.db, job.id, { phase: "verifying", clearSecrets: true, message: "applied: waiting for every member to come back with the change" });
  await jobLog(c.db, job.id, null, "info", "applied to every member that changes: waiting for each to come back with the change");
}

/** The least time a changed gateway has left before it reverts (s), from its last read; null when no gateway changes. */
function gatewaysRemaining(gws: UnitRow[]): number | null {
  const left = gws.filter((g) => g.paths.length && g.state !== "confirmed").map(apRemaining).filter((x): x is number => x !== null);
  return left.length ? Math.min(...left) : null;
}

/**
 * Reads member [u] back (its new address first, when it has one): true when it is back with the change (a changed
 * unit waits for the job's revision, an unchanged one answers in its mode), false when not yet, or the message of a
 * failure (it no longer waits for the job's change, or waits for another one).
 */
async function readMember(c: JC, job: JobRow, u: UnitRow): Promise<boolean | string> {
  const n = await getNodeRow(c.db, u.node_id);
  if (!n) return false;
  if (n.ip_candidate) await verifyCandidate(c.db, c.ring, c.agents, n, c.log).catch(() => false);
  const r = await readUnit(c, u.node_id);
  if (!r.raw) return false;
  if (u.paths.length) {
    if (!r.pending && (await keeps(c, job, u))) return meshing(r.raw, u);
    if (!r.pending) return `${u.name} no longer waits for the change (it went back, or it was reverted on the unit)`;
    if (r.pending.rev !== u.unit_rev) return `${u.name} waits for another change than the job's`;
    await setUnit(c.db, job.id, u.node_id, { data: { remainingS: r.pending.remainingS, readAt: Date.now() } });
    u.data = { ...u.data, remainingS: r.pending.remainingS, readAt: Date.now() };
    // runs the change: back only once it meshes in its role, without a conflict the firmware reports (a duplicate
    // gateway number, an address that doesn't match): until then it waits, and reverts by itself at its time
    return meshing(r.raw, u);
  }
  return modeShown(r.raw, u);
}

/**
 * The verify (and confirm) step of a mesh job: every gateway back with the change, then every point; then the
 * gateways are confirmed, then the points. Any failure before that stops the job: nothing more is confirmed and every
 * member goes back by itself (the gateways first: their timers are shorter).
 */
async function verifyMesh(c: JC, job: JobRow, units: UnitRow[]): Promise<void> {
  const gws = units.filter((u) => u.role === "ap");
  const points = units.filter((u) => u.role === "station");
  // the gateways are confirmed (or need none) once the job confirms: then only the points are left
  const gwConfirmed = job.phase === "confirming" && gws.every((g) => g.state === "confirmed" || !g.paths.length);
  if (!gwConfirmed) {
    // the gateways
    for (const g of gws) {
      if (isFinal(g.state) || (g.state === "verified" && !g.paths.length)) continue;
      const back = await readMember(c, job, g);
      if (typeof back === "string") return failJob(c, job, `${back}: nothing is confirmed, every member goes back by itself`);
      if (!back || g.state === "confirmed") continue;
      if (g.state !== "verified") {
        await setUnit(c.db, job.id, g.node_id, { state: "verified", verified: true, message: g.paths.length ? "runs the change" : "back in the mesh" });
        await jobLog(c.db, job.id, g.node_id, "info", `${g.name} (a gateway) ${g.paths.length ? "runs the change" : "is back"}`);
        g.state = "verified";
      }
    }
    const lateGw = gws.filter((g) => g.state !== "verified" && g.state !== "confirmed" && !isFinal(g.state));
    if (lateGw.length) {
      const remaining = gatewaysRemaining(gws);
      if (lateGw.some((g) => g.paths.length && giveUp(g)) || (remaining !== null && remaining < CONFIRM_MARGIN_S)) {
        return failJob(c, job, `not every gateway came back with the change before its revert time (${lateGw.map((g) => g.name).join(", ")}): every member goes back by itself`);
      }
      if (remaining === null && points.some((p) => p.paths.length && giveUp(p))) {
        return failJob(c, job, `a gateway did not come back (${lateGw.map((g) => g.name).join(", ")}) before the points' revert time: every member goes back by itself`);
      }
      return;
    }
    // the points, now that every gateway runs the change
    for (const s of points) {
      if (s.state === "verified" || isFinal(s.state)) continue;
      const back = await readMember(c, job, s);
      if (typeof back === "string") return failJob(c, job, `${back}: nothing more is confirmed, every member goes back by itself`);
      if (!back || isFinal(s.state)) continue;
      await setUnit(c.db, job.id, s.node_id, { state: "verified", verified: true, message: s.paths.length ? "back with the change" : "back in the mesh" });
      await jobLog(c.db, job.id, s.node_id, "info", `${s.name} is back${s.paths.length ? " with the change" : " in the mesh"}`);
      s.state = "verified";
    }
    if (gws.some((g) => g.paths.length) && gws.every((g) => g.state === "confirmed" || !g.paths.length)) {
      // every changed gateway was confirmed meanwhile (by the phone that held the server's confirms): the points next round
      await setJob(c.db, job.id, { phase: "confirming", message: "the gateways are confirmed: confirming the points" });
      return;
    }
    if (!points.every((s) => s.state === "verified" || isFinal(s.state))) {
      const remaining = gatewaysRemaining(gws);
      const late = points.filter((s) => s.state !== "verified" && !isFinal(s.state)).map((s) => s.name).join(", ");
      if (remaining !== null && remaining < CONFIRM_MARGIN_S) {
        return failJob(c, job, `not every point came back before the gateways' revert time (${late}): nothing is confirmed, every member goes back by itself`);
      }
      if (remaining === null && points.some((s) => s.paths.length && s.state !== "verified" && giveUp(s))) {
        return failJob(c, job, `not every point came back before its revert time (${late}): nothing is confirmed, every member goes back by itself`);
      }
      return;
    }
    if (job.phase !== "confirming") {
      await setJob(c.db, job.id, { phase: "confirming", message: "every member runs the change: confirming the gateways, then the points" });
      await jobLog(c.db, job.id, null, "info", "every member is back with the change: confirming the gateways, then the points");
    }
    // the agent holds the confirms, signed in advance, in case it loses the server from here on
    if (!job.arm) {
      const items = [...gws, ...points].filter((u) => u.paths.length && u.state !== "confirmed");
      const rows = await Promise.all(items.map((u) => getNodeRow(c.db, u.node_id)));
      if (items.length && rows.every((r): r is NodeRow => !!r)) {
        const { arm, reason } = await armConfirms(c, `job${job.id}-${Date.now().toString(36)}`, items.map((u, i) => ({
          n: rows[i]!, path: "/api/config/confirm" as const, query: { rev: u.unit_rev ?? "" }, pendingId: u.pending_id,
        })));
        if (arm) {
          await setJob(c.db, job.id, { arm });
          job.arm = arm;
          const holder = await holderName(c.db, arm.deviceId);
          await jobLog(c.db, job.id, null, "info", `${holder} holds the ${arm.entries.length} confirm(s), signed in advance, for ${Math.round(arm.validMs / 1000)} s in case it loses the server`);
          await jobAudit(c.db, job, "job.arm", `job #${job.id}: armed ${arm.entries.length} pre-signed confirm(s) on ${holder}`, { armId: arm.id, validMs: arm.validMs });
        } else {
          await jobLog(c.db, job.id, null, "info", `no confirms held by the phone (${reason})`);
        }
      }
    }
    // the gateways first
    for (const g of gws) {
      if (!g.paths.length || g.state === "confirmed") continue;
      const ok = await confirmUnit(c, job, g);
      if (ok === false) {
        await cancelArm(c, job.arm);
        return failJob(c, job, `${g.name} (a gateway) did not take the confirm: nothing more is confirmed; the members go back by themselves`);
      }
      if (ok === null) return; // not answering now: the next round tries again (its timer still runs)
    }
  }
  // then each point that changed (the gateways are confirmed: a point not confirmed in time is cut off from them)
  for (const g of gws) {
    if (!g.paths.length && !isFinal(g.state)) await setUnit(c.db, job.id, g.node_id, { state: "unchanged", message: "nothing to change: it came back in the mesh" });
  }
  let open = false;
  for (const s of points) {
    if (isFinal(s.state)) continue;
    if (!s.paths.length) {
      await setUnit(c.db, job.id, s.node_id, { state: "unchanged", message: "nothing to change: it came back in the mesh" });
      continue;
    }
    if (s.state !== "verified" && s.state !== "confirming") {
      // not read back in this process (a restart after the gateways were confirmed): a read first, never a confirm without one
      const r = await readUnit(c, s.node_id);
      if (r.raw && !r.pending && (await keeps(c, job, s))) continue;
      if (!r.raw || !r.pending || r.pending.rev !== s.unit_rev) {
        if (r.raw && !r.pending) await setUnit(c.db, job.id, s.node_id, { state: "failed", message: "no longer waits for the change: it went back (the gateways keep it)" });
        else open = true;
        continue;
      }
      await setUnit(c.db, job.id, s.node_id, { state: "verified", verified: true });
    }
    const ok = await confirmUnit(c, job, s);
    if (ok === null) open = true;
  }
  if (open) return;
  await cancelArm(c, job.arm);
  const after = await jobUnits(c.db, job.id);
  const failed = after.filter((u) => u.state === "failed" || u.state === "reverted");
  if (failed.length) {
    await setJob(c.db, job.id, { state: "failed", phase: "done", settled: true, message: `the gateways are confirmed, but ${failed.map((u) => u.name).join(", ")} could not be: check them` });
    await jobAudit(c.db, job, "job.failed", `job #${job.id} failed: ${failed.map((u) => u.name).join(", ")} not confirmed`);
    return;
  }
  await setJob(c.db, job.id, { state: "done", phase: "done", settled: true, message: "every member runs the mesh's revision" });
  await jobLog(c.db, job.id, null, "info", "done: every member runs the mesh's revision");
  await jobAudit(c.db, job, "job.done", `job #${job.id} done: ${job.title}`);
  // the members run this revision of the mesh
  const meshId = typeof job.params["meshId"] === "string" ? job.params["meshId"] : null;
  const rev = Number(job.params["meshRev"]);
  if (meshId && Number.isInteger(rev)) {
    await exec(c.db, "UPDATE meshes SET applied_rev = $2 WHERE id = $1 AND (applied_rev IS NULL OR applied_rev < $2)", [meshId, rev]);
    await audit(c.db, { userId: job.user_id, action: "mesh.applied", targetType: "mesh", targetId: meshId,
      summary: `mesh ${String(job.params["meshName"] ?? meshId)}: its members run revision ${rev} (job #${job.id})`, details: { jobId: job.id, rev, automatic: !job.user_id } });
  }
}

/* ---------------------------------------------------------------- stopping, settling */

/** The unit's job state from its pending change once that ended. */
async function syncFromPending(c: JC, job: JobRow, u: UnitRow, p: PendingRow): Promise<void> {
  if (!p.finished_at || isFinal(u.state)) return;
  const state: JobUnitState = p.state === "confirmed" ? "confirmed" : p.state === "reverted" || p.state === "cancelled" ? "reverted" : "failed";
  const fw = p.kind === "firmware" ? { data: { fwAfter: state === "confirmed" ? p.fw_version : p.fw_before } } : {};
  await setUnit(c.db, job.id, u.node_id, { state, message: p.message ?? state, ...fw });
  await jobLog(c.db, job.id, u.node_id, state === "confirmed" ? "info" : "warn", `${u.name}: ${state}${p.message ? ` (${p.message})` : ""}`);
  u.state = state;
}

/**
 * Stops [job]: no unit starts after this, nothing it holds is confirmed (its changes are released to the confirmer,
 * which records how each ends: the units go back by themselves), the confirms an agent holds are cancelled. The job
 * then settles once every unit's outcome is known.
 */
async function failJob(c: JC, job: JobRow, message: string, state: "failed" | "cancelled" = "failed", userId: string | null = null): Promise<void> {
  await setJob(c.db, job.id, { state, phase: "reverting", message, clearSecrets: true });
  await cancelArm(c, job.arm);
  await exec(c.db, "UPDATE node_config_pending SET job_hold = false, auto_confirm = false WHERE job_id = $1::bigint AND job_hold AND finished_at IS NULL", [job.id]);
  await exec(c.db,
    `UPDATE node_job_units SET state = 'cancelled', message = 'not started: the job stopped', finished_at = now() WHERE job_id = $1::bigint AND state = 'waiting'`,
    [job.id]);
  await jobLog(c.db, job.id, null, "error", `${state === "cancelled" ? "cancelled" : "stopped"}: ${message}`);
  await jobAudit(c.db, job, state === "cancelled" ? "job.cancel" : "job.failed", `job #${job.id} ${state === "cancelled" ? "cancelled" : "failed"}: ${message}`, {}, userId);
  const fresh = await getJobRow(c.db, job.id);
  if (fresh) await settle(c, fresh, await jobUnits(c.db, job.id));
}

/** A stopped job: follows its units until each one's outcome is known, then it is settled. */
async function settle(c: JC, job: JobRow, units: UnitRow[]): Promise<void> {
  for (const u of units) {
    if (isFinal(u.state)) continue;
    const p = await pendingOf(c.db, u.pending_id);
    if (p?.finished_at) await syncFromPending(c, job, u, p);
    else if (!p) {
      // never applied (or nothing to change): nothing to revert
      const state: JobUnitState = u.paths.length || job.kind === "firmware" ? (u.state === "applying" || u.state === "checking" ? "failed" : "cancelled") : "unchanged";
      await setUnit(c.db, job.id, u.node_id, { state, message: state === "unchanged" ? "nothing was changed on it" : u.message ?? "the job stopped" });
      u.state = state;
    } else if (u.deadline && Date.now() > new Date(u.deadline).getTime() + SETTLE_GIVE_UP_S * 1000) {
      await setUnit(c.db, job.id, u.node_id, { state: "failed", message: "not heard from since its revert time: check it (it went back by itself if the change cut it off)" });
      u.state = "failed";
    }
  }
  if (!units.every((u) => isFinal(u.state))) return;
  if (job.kind === "network") await linkAfter(c, job, units);
  if (job.kind === "firmware") await dropUnneededBlobs(c, job, units, true);
  await setJob(c.db, job.id, { settled: true, phase: "done" });
  await jobLog(c.db, job.id, null, "info", "every unit's outcome is known");
}

/** An operator stops a running job (POST /jobs/:id/cancel). */
export async function cancelJob(c: JC, id: string, userId: string, reason: string | undefined): Promise<void> {
  const job = await getJobRow(c.db, id);
  if (!job) throw notFound("no such job");
  if (job.state !== "running") throw new HttpError(409, "conflict", `the job is ${job.state} already`);
  await failJob(c, job, reason ? `cancelled: ${reason}` : "cancelled by an operator", "cancelled", userId);
  if (job.kind === "template") await reflectSetJob(c, id);
  void pushJob(c, id);
}

/* ---------------------------------------------------------------- templates, rotation: waves */

async function nodeRows(c: JC, ids: string[]): Promise<NodeRow[]> {
  const rows: NodeRow[] = [];
  for (const id of ids) {
    const n = await getNodeRow(c.db, id);
    if (!n) throw badRequest(`no such unit: ${id}`);
    rows.push(n);
  }
  return rows;
}

/**
 * Whether the server reaches unit [x] through unit [y]: [y] relays its tunnel, or [x] is reached by address through
 * the phone or router that has [y] on its USB (the board's HaLow network is the way to it).
 */
export function reachedThrough(x: Pick<NodeRow, "id" | "relay_node_id" | "via_device_id" | "via_serial">,
  y: Pick<NodeRow, "id" | "relay_node_id" | "via_device_id" | "via_serial">): boolean {
  if (x.id === y.id) return false;
  if (x.relay_node_id === y.id) return true;
  return !!x.via_device_id && !x.via_serial && y.via_device_id === x.via_device_id && !!y.via_serial;
}

/**
 * How long a unit of a wave may stay out of reach, nothing sent to it yet, before it fails (a unit it is reached
 * through may be restarting): 5 minutes (MGMT_JOB_UNREACHED_S, for tests).
 */
function unreachedGraceS(): number {
  const v = Number(process.env["MGMT_JOB_UNREACHED_S"]);
  return Number.isFinite(v) && v > 0 ? v : 300;
}

/** Whether [e] only says the unit can't be reached now: nothing went to it. */
function unreachedNow(e: unknown): boolean {
  return e instanceof HttpError && (e.code === "offline" || e.code === "node_unreachable" || notOpened(e));
}

/** The units of a wave job in their order: stations first, else as given. */
function orderUnits(rows: NodeRow[]): NodeRow[] {
  const ordered = stationsFirst(rows.map((r) => ({ id: r.id, parentId: r.parent_id, r })));
  return ordered.map((o) => o.r);
}

const refused = (problems: { nodeId: string; name: string; problems: string[] }[]) =>
  new HttpError(409, "job_refused", `the job can't start: ${problems.slice(0, 3).map((p) => `${p.name}: ${p.problems.join(", ")}`).join("; ")}`, { problems });

/** The configuration a template job gives [base]: the template's leaves set over it (arrays whole). */
function withTemplate(base: J, tpl: J): J {
  return mergeKnown(base, tpl);
}

const newAdminPass = () => randomBytes(18).toString("base64url");
const newApPass = () => randomBytes(12).toString("base64url");

/** Whether unit [n] has a Wi-Fi AP password to renew (its board has Wi-Fi: not a XIAO). */
const hasWifi = (n: NodeRow, cfg: J | null) => (n.board ?? "").toLowerCase() !== "xiao" && (!cfg || getPath(cfg, "wifi") !== undefined);

/**
 * Starts a wave job of [kind] on units [ids]. [ackAll]: the guard rules the changes hit count as acknowledged (a job
 * the system starts for a config set: the admin who saved the set stood for them); [unitData]: what each unit's step
 * keeps (never a secret).
 */
async function createWaveJob(c: JC, kind: "template" | "rotate", ids: string[], opts: { waveSize: number; confirmS: number; acknowledge: string[];
  templateId: string | null; title: string; params: J; userId: string | null; enc: boolean; guardFor: (n: NodeRow, cfg: J) => string[];
  ackAll?: boolean; unitData?: (n: NodeRow) => J }): Promise<string> {
  const rows = orderUnits(await nodeRows(c, [...new Set(ids)]));
  const problems: { nodeId: string; name: string; problems: string[] }[] = [];
  const rules = new Set<string>();
  for (const n of rows) {
    const ps = unitProblems(c.agents, n, { confirm: true, enc: opts.enc });
    if (!ps.length && !(await latestRow(c.db, "node", n.id))) {
      // never read yet: read it now (the guard rules depend on it)
      await fetchNodeConfig(c.db, c.ring, c.agents, n.id, false, true, c.log).catch((e) => ps.push(`its configuration could not be read: ${errText(e)}`));
    }
    const cfg = await storedConfig(c, n.id);
    if (!cfg) {
      if (!ps.length) ps.push("its configuration is not known yet");
    } else for (const r of opts.guardFor(n, cfg)) rules.add(r);
    if (ps.length) problems.push({ nodeId: n.id, name: nodeName(n), problems: ps });
  }
  if (problems.length) throw refused(problems);
  const missing = [...rules].filter((r) => !opts.acknowledge.includes(r));
  if (missing.length && !opts.ackAll) {
    const guard = missing.map((rule) => ({ rule, paths: [], reason: GUARD_TEXT(rule) }));
    throw new HttpError(409, "guard_unacknowledged", `this change needs an acknowledgement: ${missing.join(", ")}`, { guard });
  }
  const row = await one<{ id: string }>(c.db,
    `INSERT INTO node_jobs (kind, state, phase, title, params, acknowledge, user_id, template_id, wave_size, wave, started_at)
     VALUES ($1, 'running', 'waves', $2, $3, $4, $5, $6, $7, 0, now()) RETURNING id::text AS id`,
    [kind, opts.title, JSON.stringify({ ...opts.params, confirmS: opts.confirmS, nodeIds: rows.map((r) => r.id) }), [...rules], opts.userId, opts.templateId, opts.waveSize]);
  const id = row!.id;
  const waves = wavesApart(rows, opts.waveSize, reachedThrough);
  for (let w = 0; w < waves.length; w++) {
    for (let i = 0; i < waves[w]!.length; i++) {
      const n = waves[w]![i]!;
      await exec(c.db, `INSERT INTO node_job_units (job_id, node_id, role, wave, seq, confirm_s, data) VALUES ($1::bigint, $2, $3, $4, $5, $6, $7)`,
        [id, n.id, n.halow_mode === "ap" ? "ap" : n.parent_id ? "station" : "unit", w, i, opts.confirmS, JSON.stringify(opts.unitData?.(n) ?? {})]);
    }
  }
  const job = (await getJobRow(c.db, id))!;
  await jobLog(c.db, id, null, "info", `started: ${rows.length} unit(s) in ${waves.length} wave(s) of ${opts.waveSize}, each change with a ${opts.confirmS} s revert timer`);
  await jobAudit(c.db, job, "job.create", `started job #${id}: ${opts.title}`, { units: rows.map((r) => r.id), waveSize: opts.waveSize, confirmS: opts.confirmS,
    acknowledge: [...rules], ...opts.params }, opts.userId);
  void pushJob(c, id);
  return id;
}

const GUARD_TEXT = (rule: string) => (GUARD_REASONS as Record<string, string>)[rule] ?? rule;

/** Starts a template job (POST /jobs/template). */
export async function createTemplateJob(c: JC, req: { templateId: string; nodeIds: string[]; waveSize?: number; confirmS?: number; acknowledge?: string[]; comment?: string },
  userId: string): Promise<string> {
  const tpl = await templateClear(c.db, c.ring, req.templateId);
  if (!tpl) throw notFound("no such template");
  return createWaveJob(c, "template", req.nodeIds, {
    waveSize: req.waveSize ?? 1, confirmS: req.confirmS ?? CONFIRM_S_DEFAULT, acknowledge: req.acknowledge ?? [], templateId: tpl.id,
    title: `Template ${tpl.name} on ${new Set(req.nodeIds).size} unit(s)`, params: { templateName: tpl.name, comment: req.comment ?? null }, userId,
    enc: tpl.paths.some((p) => p === "wifi.sta_pass" || p === "lora.link.key"),
    guardFor: (n, cfg) => {
      const after = withTemplate(cfg, tpl.config);
      return guardHits(diffConfig(cfg, after).changed.filter(sendablePath), { board: n.board, before: cfg, after }).map((h) => h.rule);
    },
  });
}

/** Starts a rotation job (POST /jobs/rotate, admins): new random secrets per unit. */
export async function createRotateJob(c: JC, req: { nodeIds: string[]; secrets: string[]; waveSize?: number; confirmS?: number; comment?: string },
  userId: string): Promise<string> {
  const secrets = [...new Set(req.secrets)];
  return createWaveJob(c, "rotate", req.nodeIds, {
    waveSize: req.waveSize ?? 1, confirmS: req.confirmS ?? CONFIRM_S_DEFAULT, acknowledge: secrets.includes("sys.admin_pass") ? ["login"] : [],
    templateId: null, title: `New ${secrets.map((s) => (s === "sys.admin_pass" ? "admin" : "rescue AP")).join(" and ")} passwords on ${new Set(req.nodeIds).size} unit(s)`,
    params: { secrets, comment: req.comment ?? null }, userId, enc: true,
    guardFor: () => (secrets.includes("sys.admin_pass") ? ["login"] : []),
  });
}

/**
 * Starts the wave job that brings units to their config set's HaLow unit defaults (CONFIG-SETS.md 1.5; services/setunits.ts
 * picks the units): kind `template` without a template (`params.setId`, `setRev`), waves of 2, each change with a revert
 * timer. [units]: each unit with the key paths it gets (its mesh's left out) and the hash of their values (its
 * node_set_state.failed_hash when it fails). [userId] null: the system started it. The guard rules the changes hit count
 * as acknowledged (the admin who saved the set stood for them); each is recorded with the job.
 */
export async function createSetJob(c: JC, req: { setId: string; setRev: number; setName: string; units: { nodeId: string; paths: string[]; hash: string }[];
  userId: string | null; manual: boolean }): Promise<string> {
  const cfg = await setRevisionHalow(c.db, c.ring, req.setId, req.setRev);
  if (!cfg) throw notFound("no such config set revision");
  const byId = new Map(req.units.map((u) => [u.nodeId, u]));
  return createWaveJob(c, "template", req.units.map((u) => u.nodeId), {
    waveSize: 2, confirmS: CONFIRM_S_DEFAULT, acknowledge: [], templateId: null, ackAll: true,
    title: `Config set ${req.setName} (revision ${req.setRev}) on ${req.units.length} unit(s)`,
    params: { setId: req.setId, setRev: req.setRev, setName: req.setName, system: !req.userId, manual: req.manual }, userId: req.userId,
    enc: req.units.some((u) => u.paths.some((p) => p === "wifi.sta_pass" || p === "lora.link.key")),
    guardFor: (n, base) => {
      const after = withTemplate(base, setPartial(cfg, byId.get(n.id)?.paths ?? []));
      return guardHits(diffConfig(base, after).changed.filter(sendablePath), { board: n.board, before: base, after }).map((h) => h.rule);
    },
    unitData: (n) => ({ setPaths: byId.get(n.id)?.paths ?? [], setHash: byId.get(n.id)?.hash ?? null }),
  });
}

/**
 * After a step of a config set's job (CONFIG-SETS.md 1.5): each unit the job has finished with, and that node_set_state
 * still shows as syncing in it, becomes `in-sync` (it runs the set's values: its stored configuration has them at
 * every path) or `failed` (refused, reverted, or the unit keeps other values: not retried by itself for the same
 * values), or `pending` again when the job stopped before it.
 */
export async function reflectSetJob(c: Pick<C, "db" | "ring">, jobId: string): Promise<void> {
  const job = await getJobRow(c.db, jobId);
  if (!job || job.kind !== "template" || typeof job.params["setId"] !== "string") return;
  const rev = Number(job.params["setRev"]);
  const units = (await jobUnits(c.db, jobId)).filter((u) => isFinal(u.state));
  if (!units.length) return;
  const waiting = new Set((await many<{ node_id: string }>(c.db,
    "SELECT node_id FROM node_set_state WHERE job_id = $1::bigint AND status = 'syncing' AND node_id = ANY($2::uuid[])", [jobId, units.map((u) => u.node_id)]))
    .map((r) => r.node_id));
  if (!waiting.size) return;
  const cfg = await setRevisionHalow(c.db, c.ring, job.params["setId"], rev);
  for (const u of units) {
    if (!waiting.has(u.node_id)) continue;
    const hash = typeof u.data["setHash"] === "string" ? (u.data["setHash"] as string) : null;
    let status: "in-sync" | "failed" | "pending";
    let message: string | null = null;
    if (JOB_UNIT_OK.includes(u.state)) {
      // the unit's stored configuration (read back by the job) must now hold the set's values
      const stored = await storedConfig(c, u.node_id);
      const paths = (u.data["setPaths"] as string[] | undefined) ?? [];
      const off = cfg && stored ? paths.filter((p) => canonText(getPath(stored, p)) !== canonText(getPath(cfg, p))) : [];
      status = off.length ? "failed" : "in-sync";
      if (off.length) message = `the unit keeps other values at ${off.join(", ")} after job #${jobId}`;
    } else if (u.state === "cancelled") {
      status = "pending";
      message = `job #${jobId} stopped before it: it is changed at the next round`;
    } else {
      status = "failed";
      message = `job #${jobId}: ${u.message ?? u.state}`;
    }
    await exec(c.db,
      `UPDATE node_set_state SET status = $3, message = $4, failed_hash = CASE WHEN $3 = 'failed' THEN $5 ELSE NULL END,
              applied_rev = CASE WHEN $3 = 'in-sync' THEN $6 ELSE applied_rev END, synced_at = CASE WHEN $3 = 'in-sync' THEN now() ELSE synced_at END,
              updated_at = now()
        WHERE node_id = $1 AND job_id = $2::bigint AND status = 'syncing'`, [u.node_id, jobId, status, message, hash, rev]);
  }
}

/** One wave job step: applies the wave's units, follows them, moves to the next wave or stops. */
async function stepWaves(c: JC, job: JobRow, units: UnitRow[]): Promise<void> {
  const waveNo = job.wave ?? 0;
  const wave = units.filter((u) => u.wave === waveNo);
  for (const u of wave) {
    if (u.state === "waiting") await applyWaveUnit(c, job, u);
    else if (!isFinal(u.state)) {
      const p = await pendingOf(c.db, u.pending_id);
      if (p?.finished_at) await syncFromPending(c, job, u, p);
      else if (p && u.state === "applied" && p.verified_at) {
        await setUnit(c.db, job.id, u.node_id, { state: "verifying", message: "read back: being confirmed" });
      }
    }
  }
  const now = await jobUnits(c.db, job.id);
  const cur = now.filter((u) => u.wave === waveNo);
  if (!cur.every((u) => isFinal(u.state))) return;
  const bad = cur.filter((u) => !JOB_UNIT_OK.includes(u.state));
  if (bad.length) return failJob(c, job, `wave ${waveNo + 1} failed (${bad.map((u) => `${u.name}: ${u.message ?? u.state}`).join("; ")}): the later waves are not applied`);
  const waves = Math.max(...now.map((u) => u.wave)) + 1;
  if (waveNo + 1 < waves) {
    await setJob(c.db, job.id, { wave: waveNo + 1, message: `wave ${waveNo + 1} of ${waves} done` });
    await jobLog(c.db, job.id, null, "info", `wave ${waveNo + 1} of ${waves} done: starting wave ${waveNo + 2}`);
    return;
  }
  await setJob(c.db, job.id, { state: "done", phase: "done", settled: true, message: `every wave done (${now.filter((u) => u.state === "confirmed").length} changed)` });
  await jobLog(c.db, job.id, null, "info", "done: every wave");
  await jobAudit(c.db, job, "job.done", `job #${job.id} done: ${job.title}`);
}

async function applyWaveUnit(c: JC, job: JobRow, u: UnitRow): Promise<void> {
  const n = await getNodeRow(c.db, u.node_id);
  const fail = async (msg: string) => {
    await setUnit(c.db, job.id, u.node_id, { state: "failed", message: msg });
    await jobLog(c.db, job.id, u.node_id, "error", `${u.name}: ${msg}`);
  };
  if (!n) return fail("gone");
  // out of reach before anything was sent (a unit it is reached through restarting in the wave before): it waits
  const since = typeof u.data?.["unreachedSince"] === "number" ? (u.data["unreachedSince"] as number) : null;
  const notReached = async (msg: string) => {
    const grace = unreachedGraceS();
    const span = grace >= 120 ? `${Math.round(grace / 60)} minutes` : `${grace} s`;
    if (since !== null && Date.now() - since >= grace * 1000) return fail(`${msg} (not reached for ${span})`);
    await setUnit(c.db, job.id, u.node_id, { state: "waiting", message: `not reached yet: ${msg}; trying again`, data: { unreachedSince: since ?? Date.now() } });
    if (since === null) await jobLog(c.db, job.id, u.node_id, "warn", `${u.name}: not reached yet (${msg}): trying again for up to ${span}`);
  };
  const ps = unitProblems(c.agents, n, { confirm: true, enc: true, jobId: job.id });
  if (ps.length) return ps.every((p) => p === "offline" || p === "its phone is not connected") ? notReached(ps.join("; ")) : fail(ps.join("; "));
  await setUnit(c.db, job.id, u.node_id, { state: "checking" });
  let base: J;
  try {
    base = await freshConfig(c, n);
  } catch (e) {
    return unreachedNow(e) ? notReached(errText(e)) : fail(`could not be read: ${errText(e)}`);
  }
  let target: J;
  let acknowledge = job.acknowledge;
  if (job.kind === "template" && typeof job.params["setId"] === "string") {
    // a config set's job: the set revision's values at the unit's paths
    const cfg = await setRevisionHalow(c.db, c.ring, job.params["setId"], Number(job.params["setRev"]));
    if (!cfg) return fail("the config set (or that revision of it) was deleted");
    target = withTemplate(base, setPartial(cfg, (u.data?.["setPaths"] as string[] | undefined) ?? []));
    // started for the set: the guard rules its change hits count as acknowledged (the set's admin stood for them)
    const hits = guardHits(diffConfig(base, target).changed.filter(sendablePath), { board: n.board, before: base, after: target }).map((h) => h.rule);
    acknowledge = [...new Set([...acknowledge, ...hits])];
  } else if (job.kind === "template") {
    const tpl = job.template_id ? await templateClear(c.db, c.ring, job.template_id) : null;
    if (!tpl) return fail("the template was deleted");
    target = withTemplate(base, tpl.config);
  } else {
    target = structuredClone(base);
    const secrets = (job.params["secrets"] ?? []) as string[];
    if (secrets.includes("sys.admin_pass")) {
      target["sys"] = { ...((target["sys"] as J) ?? {}), admin_pass: newAdminPass() };
      acknowledge = [...new Set([...acknowledge, "login"])];
    }
    if (secrets.includes("wifi.ap_pass") && hasWifi(n, base)) target["wifi"] = { ...((target["wifi"] as J) ?? {}), ap_pass: newApPass() };
  }
  // what the ESP32 device it is plugged into sets stays as that one has it
  const owner = ownerOf(n);
  const left = owner ? diffConfig(base, target).changed.filter((p) => ownsPath(owner.parts, p)) : [];
  for (const p of left) setPath(target, p, getPath(base, p));
  if (left.length) await jobLog(c.db, job.id, n.id, "warn", `${nodeName(n)}: left out ${left.join(", ")}: set by ${owner!.deviceName}`);
  const changed = diffConfig(base, target).changed.filter(sendablePath);
  if (!changed.length) {
    await setUnit(c.db, job.id, u.node_id, { state: "skipped",
      message: left.length ? `nothing to change here: ${left.join(", ")} is set by ${owner!.deviceName}` : "nothing to change: it has these settings" });
    return;
  }
  try {
    const { result, pending } = await applyToUnit(c, job, u, n, target, { confirmS: u.confirm_s ?? CONFIRM_S_DEFAULT, hold: false, acknowledge });
    if (!pending) {
      await setUnit(c.db, job.id, u.node_id, { state: result.paths.length ? "confirmed" : "skipped", paths: result.paths, message: result.message });
      return;
    }
    await setUnit(c.db, job.id, u.node_id, { state: "applied", paths: result.paths, pendingId: pending.id, unitRev: pending.unit_rev, deadline: pending.deadline,
      message: "applied: the server confirms it once it reads it back" });
    await jobLog(c.db, job.id, n.id, "info", `${nodeName(n)}: applied (${job.kind === "rotate" ? "new passwords" : result.paths.join(", ")})`);
  } catch (e) {
    // the phone could not open the way to it: the change never left (a read may time out after it arrived: that fails)
    return notOpened(e) ? notReached(errText(e)) : fail(errText(e));
  }
}

/* ---------------------------------------------------------------- firmware rollouts */

/** The lane of [n] in a rollout: its access point (itself when it is one, its parent when that is one), else itself. */
function laneOf(n: NodeRow, byId: Map<string, NodeRow>): string {
  if (n.halow_mode === "ap") return n.id;
  const p = n.parent_id ? byId.get(n.parent_id) : null;
  if (p && p.halow_mode === "ap") return p.id;
  return n.parent_id ?? n.id;
}

interface FwRead {
  fw: ReturnType<typeof parseFwup>;
  raw: J | null;
}

async function readFwup(c: JC, n: NodeRow, timeoutMs = 8_000): Promise<FwRead> {
  const r = await signedCall(c.db, c.ring, c.agents, n, { method: "GET", path: "/api/fwup", timeoutMs }, c.log);
  const raw = r.status === 200 && r.json && typeof r.json === "object" ? (r.json as J) : null;
  const fw = raw ? parseFwup(raw) : null;
  if (fw) await recordMgmt(c.db, n.id, { fwup: { ...fw, at: new Date().toISOString() } });
  return { fw, raw };
}

/**
 * Problems of a unit's update state before an install: busy, an error, no clock (from the release channel only: an image
 * from the server needs none), a firmware still on trial.
 */
function fwupProblems(read: FwRead, image = false): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const f = read.fw;
  if (!f) return { problems: ["its update state could not be read"], warnings };
  if (f.state && f.state !== "idle") problems.push(`its updater is busy (${f.state})`);
  if (f.error) problems.push(`its updater reports an error: ${f.error}`);
  if (f.pendingVerify) problems.push("its current firmware still waits for its verify");
  const auto = read.raw?.["auto"];
  if (!image && auto && typeof auto === "object" && (auto as J)["clock"] === false) problems.push("its clock is not set (no time from the network yet): it can't check the release");
  return { problems, warnings };
}

/** The image of a rollout ([imageId]) and its version; 400 when [version] is given and is not the image's. */
async function rolloutSource(c: JC, req: { version?: string | undefined; imageId?: string | undefined }): Promise<{ version: string; img: ImageMeta | null }> {
  const img = req.imageId ? await imageMeta(c.db, req.imageId) : null;
  if (img && req.version && req.version !== img.version) throw badRequest(`the image is version ${img.version}, not ${req.version}`);
  const version = img?.version ?? req.version;
  if (!version) throw badRequest("a version (from the release channel) or an imageId (a firmware image on the server)");
  return { version, img };
}

/**
 * What a rollout on [ids] would do (POST /jobs/firmware/plan): of [req.version] from the release channel, or of the server
 * image [req.imageId] (its version; each unit must take signed uploads, through an agent that holds images, and be of the
 * image's board).
 */
export async function planFirmware(c: JC, ids: string[], req: { version?: string | undefined; imageId?: string | undefined }): Promise<FirmwarePlan> {
  const { version, img } = await rolloutSource(c, req);
  const rows = await nodeRows(c, [...new Set(ids)]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const lanes = new Map<string, FirmwarePlanUnit[]>();
  const problems: string[] = [];
  for (const n of orderUnits(rows)) {
    const ps = unitProblems(c.agents, n, { fwVerify: true });
    if (img) ps.push(...imageProblems(c.agents, n, img));
    const warnings: string[] = [];
    let fwNow = n.fw;
    let latest: string | null = null;
    if (!ps.length) {
      try {
        const read = await readFwup(c, n);
        fwNow = read.fw?.installed ?? fwNow;
        latest = read.fw?.latest ?? null;
        const f = fwupProblems(read, !!img);
        ps.push(...f.problems);
        warnings.push(...f.warnings);
      } catch (e) {
        ps.push(`could not be read: ${errText(e)}`);
      }
    }
    const skip = !!fwNow && fwNow === version;
    const older = !skip && !!fwNow && versionCmp(version, fwNow) <= 0;
    // an uploaded image needs no force: the unit takes whatever image it is sent (of its board)
    const notLatest = !skip && !older && !!latest && latest !== version;
    const force = !img && (older || notLatest);
    if (older) warnings.push(`${version} is not newer than ${fwNow}: ${img ? "" : "installed with force ("}a reinstall or a downgrade${img ? "" : ")"}`);
    else if (force) warnings.push(`${version} is not the newest stable release (${latest}): installed with force`);
    const lane = laneOf(n, byId);
    const unit: FirmwarePlanUnit = { nodeId: n.id, name: nodeName(n), role: n.halow_mode === "ap" ? "ap" : n.parent_id ? "station" : "unit",
      online: n.online, fw: fwNow, force, skip, ok: !ps.length, problems: ps, warnings };
    lanes.set(lane, [...(lanes.get(lane) ?? []), unit]);
  }
  const out: FirmwarePlan["lanes"] = [];
  for (const [lane, units] of lanes) {
    // stations first, the AP last
    units.sort((a, b) => (a.role === "ap" ? 1 : 0) - (b.role === "ap" ? 1 : 0));
    out.push({ lane, name: nodeName(byId.get(lane) ?? rows.find((r) => r.id === lane) ?? { name: lane, hostname: lane }), units });
  }
  return {
    ok: !problems.length && out.every((l) => l.units.every((u) => u.ok)), version, lanes: out, problems,
    image: img ? { id: img.id, version: img.version, board: img.board, size: img.size, sha256: img.sha256, filename: img.filename } : null,
  };
}

/** Starts a firmware rollout (POST /jobs/firmware): refused (409 job_refused) unless every unit passes its checks. */
export async function createFirmwareJob(c: JC, req: { nodeIds: string[]; version?: string | undefined; imageId?: string | undefined; confirmS?: number | undefined;
  comment?: string | undefined }, userId: string): Promise<string> {
  const plan = await planFirmware(c, req.nodeIds, req);
  const bad = plan.lanes.flatMap((l) => l.units).filter((u) => !u.ok);
  if (bad.length) throw refused(bad.map((u) => ({ nodeId: u.nodeId, name: u.name, problems: u.problems })));
  const confirmS = req.confirmS ?? 300;
  const version = plan.version;
  const img = plan.image;
  const units = plan.lanes.flatMap((l) => l.units);
  const row = await one<{ id: string }>(c.db,
    `INSERT INTO node_jobs (kind, state, phase, title, params, user_id, version, started_at) VALUES ('firmware', 'running', 'rolling', $1, $2, $3, $4, now())
     RETURNING id::text AS id`,
    [`Firmware ${version}${img ? ` (server image ${img.filename})` : ""} on ${units.length} unit(s)`,
      JSON.stringify({ version, confirmS, comment: req.comment ?? null, lanes: plan.lanes.length,
        ...(img ? { imageId: img.id, imageSha256: img.sha256, imageFile: img.filename, blobs: {} } : {}) }),
      userId, version]);
  const id = row!.id;
  for (const lane of plan.lanes) {
    for (let i = 0; i < lane.units.length; i++) {
      const u = lane.units[i]!;
      await exec(c.db, `INSERT INTO node_job_units (job_id, node_id, role, lane, wave, seq, confirm_s, data) VALUES ($1::bigint, $2, $3, $4, $5, $5, $6, $7)`,
        [id, u.nodeId, u.role, lane.lane, i, confirmS, JSON.stringify({ fwBefore: u.fw, force: u.force })]);
    }
  }
  const job = (await getJobRow(c.db, id))!;
  await jobLog(c.db, id, null, "info", `started: ${units.length} unit(s) in ${plan.lanes.length} lane(s), one unit at a time per AP, stations first, a ${confirmS} s verify timer` +
    (img ? `; from the server image ${img.filename} (SHA-256 ${img.sha256.slice(0, 12)}…), handed once to each phone or router the units are reached through` : ""));
  await jobAudit(c.db, job, "job.create", `started a firmware rollout: ${job.title}`,
    { version, units: units.map((u) => u.nodeId), confirmS, ...(img ? { imageId: img.id, sha256: img.sha256 } : {}) }, userId);
  void pushJob(c, id);
  return id;
}

/** One rollout step: each lane's current unit moves on; no unit starts once the rollout is stopping. */
async function stepFirmware(c: JC, job: JobRow, units: UnitRow[]): Promise<void> {
  const lanes = new Map<string, UnitRow[]>();
  for (const u of units) lanes.set(u.lane ?? u.node_id, [...(lanes.get(u.lane ?? u.node_id) ?? []), u]);
  for (const lane of lanes.values()) {
    lane.sort((a, b) => a.seq - b.seq);
    const cur = lane.find((u) => !isFinal(u.state));
    if (!cur) continue;
    const stopping = job.params["stop"] !== undefined;
    if (cur.state === "waiting") {
      if (stopping) {
        for (const u of lane.filter((x) => x.state === "waiting")) await setUnit(c.db, job.id, u.node_id, { state: "cancelled", message: "not started: the rollout stopped" });
        continue;
      }
      await startFirmwareUnit(c, job, cur);
    } else {
      await followFirmwareUnit(c, job, cur);
    }
  }
  const now = await jobUnits(c.db, job.id);
  await dropUnneededBlobs(c, job, now);
  const bad = now.filter((u) => u.state === "failed" || u.state === "reverted");
  if (bad.length && job.params["stop"] === undefined) {
    const why = `${bad[0]!.name}: ${bad[0]!.message ?? bad[0]!.state}`;
    await setJob(c.db, job.id, { params: { stop: why }, message: `stopping: ${why}; the units under way finish, no other starts` });
    await jobLog(c.db, job.id, null, "error", `stopping the rollout: ${why}`);
    job.params["stop"] = why;
  }
  if (!now.every((u) => isFinal(u.state))) return;
  await dropUnneededBlobs(c, job, now, true);
  if (bad.length || job.params["stop"] !== undefined) {
    await setJob(c.db, job.id, { state: "failed", phase: "done", settled: true, message: `stopped: ${String(job.params["stop"] ?? bad[0]?.message ?? "a unit failed")}` });
    await jobAudit(c.db, job, "job.failed", `job #${job.id} failed: ${String(job.params["stop"] ?? "a unit failed")}`);
    return;
  }
  await setJob(c.db, job.id, { state: "done", phase: "done", settled: true, message: `every unit runs ${job.version}` });
  await jobLog(c.db, job.id, null, "info", `done: every unit runs ${job.version}`);
  await jobAudit(c.db, job, "job.done", `job #${job.id} done: ${job.title}`);
}

/** The blobs a rollout from a server image put on agents: agent device id → blob id. */
const jobBlobs = (job: JobRow): Record<string, string> => {
  const b = job.params["blobs"];
  return b && typeof b === "object" && !Array.isArray(b) ? { ...(b as Record<string, string>) } : {};
};

/**
 * A rollout from a server image: drops the image on each agent no unit of the rollout still has to be installed through
 * (every unit reached through it is done, or [all]: the rollout is over).
 */
async function dropUnneededBlobs(c: JC, job: JobRow, units: UnitRow[], all = false): Promise<void> {
  const blobs = jobBlobs(job);
  if (!Object.keys(blobs).length) return;
  const needed = new Set<string>();
  if (!all) {
    for (const u of units) {
      if (isFinal(u.state) || (u.state !== "waiting" && u.state !== "checking" && u.state !== "applying")) continue;
      const n = await getNodeRow(c.db, u.node_id);
      if (n?.via_device_id) needed.add(n.via_device_id);
    }
  }
  let changed = false;
  for (const [deviceId, blobId] of Object.entries(blobs)) {
    if (needed.has(deviceId)) continue;
    await dropBlob(c.agents, deviceId, blobId);
    delete blobs[deviceId];
    changed = true;
    await jobLog(c.db, job.id, null, "info", "the firmware image was dropped from a phone or router: no unit left to install through it");
  }
  if (changed) {
    await exec(c.db, "UPDATE node_jobs SET params = jsonb_set(params, '{blobs}', $2::jsonb), updated_at = now() WHERE id = $1::bigint", [job.id, JSON.stringify(blobs)]);
    job.params["blobs"] = blobs;
  }
}

/**
 * Installs the rollout's server image [img] on unit [n] (a signed upload, services/images.ts uploadImage). The agent it
 * goes through gets the image first, once per rollout (blob `job<id>-…`, recorded in the job's params), kept for the next
 * units behind it.
 */
async function uploadRolloutImage(c: JC, job: JobRow, n: NodeRow, img: ImageMeta, confirmS: number): Promise<{ status: number; json: J }> {
  const blobId = blobIdFor(img, `job${job.id}`);
  return uploadImage(c, n, img, { confirmS, blobId, onAgent: async (deviceId) => {
    const blobs = jobBlobs(job);
    if (blobs[deviceId] === blobId) return;
    blobs[deviceId] = blobId;
    await exec(c.db, "UPDATE node_jobs SET params = jsonb_set(params, '{blobs}', $2::jsonb), updated_at = now() WHERE id = $1::bigint", [job.id, JSON.stringify(blobs)]);
    job.params["blobs"] = blobs;
  } });
}

/** A rollout waits this long (tries × ms) for the release check it asked a unit for. */
const CHECK_WAIT_TRIES = 15;
const CHECK_WAIT_MS = 2_000;

async function startFirmwareUnit(c: JC, job: JobRow, u: UnitRow): Promise<void> {
  const version = job.version!;
  const n = await getNodeRow(c.db, u.node_id);
  const fail = async (msg: string) => {
    await setUnit(c.db, job.id, u.node_id, { state: "failed", message: msg });
    await jobLog(c.db, job.id, u.node_id, "error", `${u.name}: ${msg}`);
  };
  if (!n) return fail("gone");
  if (typeof job.params["imageId"] === "string") return startImageUnit(c, job, u, n, job.params["imageId"], fail);
  const ps = unitProblems(c.agents, n, { fwVerify: true, jobId: job.id });
  if (ps.length) return fail(ps.join("; "));
  await setUnit(c.db, job.id, u.node_id, { state: "checking", message: "checking its update state" });
  let read: FwRead;
  try {
    // the release channel first (the unit asks GitHub), then its state
    await signedCall(c.db, c.ring, c.agents, n, { method: "POST", path: "/api/fwup/check", timeoutMs: 30_000 }, c.log).catch(() => null);
    read = await readFwup(c, n);
    // that check runs a few seconds on the unit (it asks GitHub): its updater is `checking` until it is done
    for (let i = 0; i < CHECK_WAIT_TRIES && read.fw?.state === "checking"; i++) {
      await new Promise((r) => setTimeout(r, CHECK_WAIT_MS));
      read = await readFwup(c, n);
    }
  } catch (e) {
    return fail(`its update state could not be read: ${errText(e)}`);
  }
  const f = fwupProblems(read);
  if (f.problems.length) return fail(f.problems.join("; "));
  const installed = read.fw?.installed ?? n.fw;
  if (installed === version) {
    await setUnit(c.db, job.id, u.node_id, { state: "skipped", message: `already runs ${version}`, data: { fwBefore: installed, fwAfter: installed } });
    return;
  }
  // HaLowRouter installs only its newest stable release without force: a reinstall, a downgrade or another version
  // (a pre-release) needs it
  const latest = read.fw?.latest ?? null;
  const force = !installed || versionCmp(version, installed) <= 0 || (!!latest && latest !== version);
  // its uptime now (a restart since shows as a shorter one); an AP: the stations it has now must all be back before its
  // new firmware is kept
  const st = await readUnit(c, n.id);
  const stations = u.role === "ap" ? halowClients(st.raw) : [];
  const uptime = parseStatus(st.raw)?.uptimeS ?? null;
  const boot = statusBoot(st.raw);
  await setUnit(c.db, job.id, u.node_id, { state: "applying", message: `installing ${version}${force ? " (force)" : ""}` });
  try {
    const query: Record<string, string> = { version, confirm_s: String(u.confirm_s ?? 300), ...(force ? { force: "1" } : {}) };
    const r = await signedCall(c.db, c.ring, c.agents, n, { method: "POST", path: "/api/fwup/install", query, timeoutMs: 30_000 }, c.log);
    const j = (r.json && typeof r.json === "object" ? r.json : {}) as J;
    if (r.status >= 300 || j["ok"] === false) throw new HttpError(502, "device_error", `the unit refused the install (${r.status}): ${String(j["error"] ?? "")}`.trim());
    const p = await openFirmwarePending(c.db, n, job.user_id, version, u.confirm_s ?? 300, installed, boot, { id: job.id, hold: true });
    await setUnit(c.db, job.id, u.node_id, { state: "installing", pendingId: p?.id ?? null, deadline: p?.deadline ?? null, message: "downloading and flashing",
      data: { fwBefore: installed, stations, installAt: Date.now(), uptime, boot, force } });
    await jobLog(c.db, job.id, n.id, "info", `${nodeName(n)}: installing ${version}${force ? " with force" : ""} (${installed ?? "?"} before)`);
    await audit(c.db, { userId: job.user_id, action: "node.fwup-install", targetType: "node", targetId: n.id,
      summary: `job #${job.id}: install firmware ${version} on ${nodeName(n)}`, details: { jobId: job.id, args: query, ok: true } });
  } catch (e) {
    await audit(c.db, { userId: job.user_id, action: "node.fwup-install", targetType: "node", targetId: n.id,
      summary: `job #${job.id}: installing firmware ${version} on ${nodeName(n)} failed: ${errText(e)}`, details: { jobId: job.id, ok: false } });
    return fail(errText(e));
  }
}

/** A rollout unit from a server image: checked, the image handed to its agent (once), uploaded signed, followed. */
async function startImageUnit(c: JC, job: JobRow, u: UnitRow, n: NodeRow, imageId: string, fail: (msg: string) => Promise<void>): Promise<void> {
  const version = job.version!;
  let img: ImageMeta;
  try {
    img = await imageMeta(c.db, imageId);
  } catch {
    return fail("the firmware image was deleted");
  }
  if (typeof job.params["imageSha256"] === "string" && job.params["imageSha256"] !== img.sha256) return fail("the firmware image changed since the rollout started");
  const ps = [...unitProblems(c.agents, n, { fwVerify: true, jobId: job.id }), ...imageProblems(c.agents, n, img)];
  if (ps.length) return fail(ps.join("; "));
  await setUnit(c.db, job.id, u.node_id, { state: "checking", message: "checking its update state" });
  let read: FwRead;
  try {
    read = await readFwup(c, n);
  } catch (e) {
    return fail(`its update state could not be read: ${errText(e)}`);
  }
  const f = fwupProblems(read, true);
  if (f.problems.length) return fail(f.problems.join("; "));
  const installed = read.fw?.installed ?? n.fw;
  if (installed === version) {
    await setUnit(c.db, job.id, u.node_id, { state: "skipped", message: `already runs ${version}`, data: { fwBefore: installed, fwAfter: installed } });
    return;
  }
  // its boot and uptime now (a restart since shows as another boot id, else a shorter uptime); an AP: the stations it has
  // now must all be back before its new firmware is kept
  const st = await readUnit(c, n.id);
  const stations = u.role === "ap" ? halowClients(st.raw) : [];
  const uptime = parseStatus(st.raw)?.uptimeS ?? null;
  const boot = statusBoot(st.raw);
  const confirmS = u.confirm_s ?? 300;
  await setUnit(c.db, job.id, u.node_id, { state: "applying", message: `uploading the image of ${version}` });
  try {
    const r = await uploadRolloutImage(c, job, n, img, confirmS);
    const refusedBy = uploadRefusal(r);
    if (refusedBy) throw refusedBy;
    const p = await openFirmwarePending(c.db, n, job.user_id, version, confirmS, installed, boot, { id: job.id, hold: true });
    await setUnit(c.db, job.id, u.node_id, { state: "installing", pendingId: p?.id ?? null, deadline: p?.deadline ?? null, message: "the image is written: restarting into it",
      data: { fwBefore: installed, stations, installAt: Date.now(), uptime, boot, force: false, image: img.id } });
    await jobLog(c.db, job.id, n.id, "info", `${nodeName(n)}: the server image of ${version} uploaded (${installed ?? "?"} before)`);
    await audit(c.db, { userId: job.user_id, action: "node.fwup-image", targetType: "node", targetId: n.id,
      summary: `job #${job.id}: install the server image of firmware ${version} on ${nodeName(n)}`,
      details: { jobId: job.id, imageId: img.id, sha256: img.sha256, version, confirmS, ok: true } });
  } catch (e) {
    await audit(c.db, { userId: job.user_id, action: "node.fwup-image", targetType: "node", targetId: n.id,
      summary: `job #${job.id}: installing the server image of firmware ${version} on ${nodeName(n)} failed: ${errText(e)}`,
      details: { jobId: job.id, imageId: img.id, sha256: img.sha256, ok: false, error: e instanceof HttpError ? { code: e.code, message: e.message } : { message: errText(e) } } });
    return fail(errText(e));
  }
}

async function followFirmwareUnit(c: JC, job: JobRow, u: UnitRow): Promise<void> {
  const version = job.version!;
  const p = await pendingOf(c.db, u.pending_id);
  const n = await getNodeRow(c.db, u.node_id);
  if (!n) return;
  if (!p) {
    if (u.state === "applying" || u.state === "checking") {
      await setUnit(c.db, job.id, u.node_id, { state: "failed", message: "the server restarted while it started the install: check the unit (an install it got rolls back by itself)" });
    }
    return;
  }
  if (p.finished_at) return syncFromPending(c, job, u, p);
  let read: FwRead | null = null;
  try {
    read = await readFwup(c, n);
  } catch {
    read = null;
  }
  const fw = read?.fw ?? null;
  if (!fw) {
    if (Date.now() > new Date(p.deadline).getTime() + SETTLE_GIVE_UP_S * 1000) {
      await finish(c, p, n, "failed", "the unit has not answered since the end of its verify window: check it");
      await syncFromPending(c, job, u, (await pendingOf(c.db, u.pending_id))!);
    } else if (u.state !== "installing") {
      await setUnit(c.db, job.id, u.node_id, { state: "installing", message: "restarting into the new firmware" });
    }
    return;
  }
  if (fw.installed) await exec(c.db, "UPDATE nodes SET fw = $2 WHERE id = $1 AND fw IS DISTINCT FROM $2", [n.id, fw.installed]);
  const before = typeof u.data["fwBefore"] === "string" ? (u.data["fwBefore"] as string) : p.fw_before;
  if (fw.installed === version) {
    if (!fw.pendingVerify) {
      await finish(c, p, n, "confirmed", `the unit runs ${version} and keeps it`);
      return syncFromPending(c, job, u, (await pendingOf(c.db, u.pending_id))!);
    }
    // on trial: kept only once the unit is back healthy on it (an AP: every station it had is back)
    const st = await readUnit(c, n.id);
    let healthy = !!st.raw;
    let waiting = st.raw ? "" : "its status can't be read yet";
    if (healthy && u.role === "ap") {
      const want = (u.data["stations"] as string[] | undefined) ?? [];
      const have = new Set(halowClients(st.raw));
      const missing = want.filter((m) => !have.has(m));
      if (missing.length) {
        healthy = false;
        waiting = `waiting for ${missing.length} station(s) to come back`;
        const since = typeof u.data["trialSince"] === "number" ? (u.data["trialSince"] as number) : Date.now();
        if (u.data["trialSince"] === undefined) await setUnit(c.db, job.id, u.node_id, { data: { trialSince: since } });
        if (Date.now() - since > FW_STATIONS_WAIT_S * 1000) waiting += " (too long: it is left to roll back)";
      }
    }
    if (!healthy) {
      await setUnit(c.db, job.id, u.node_id, { state: "verifying", message: `runs ${version} on trial: ${waiting}` });
      return;
    }
    try {
      const r = await signedCall(c.db, c.ring, c.agents, n, { method: "POST", path: "/api/fwup/confirm", timeoutMs: 10_000 }, c.log);
      if (r.status < 300) {
        await finish(c, p, n, "confirmed", `job #${job.id}: the unit is back healthy on ${version}, kept`);
        await setUnit(c.db, job.id, u.node_id, { state: "confirmed", message: `runs ${version}`, data: { fwAfter: version } });
        await jobLog(c.db, job.id, n.id, "info", `${nodeName(n)}: back healthy on ${version}, kept`);
      } else {
        await setUnit(c.db, job.id, u.node_id, { state: "verifying", message: `the unit answered ${r.status} to the confirm` });
      }
    } catch (e) {
      await setUnit(c.db, job.id, u.node_id, { state: "verifying", message: `the confirm did not go through: ${errText(e)}` });
    }
    return;
  }
  if (fw.state === "error" && fw.error) {
    await finish(c, p, n, "failed", `the install failed: ${fw.error}`);
    return syncFromPending(c, job, u, (await pendingOf(c.db, u.pending_id))!);
  }
  if (fw.installed && fw.installed === before && (fw.state === "idle" || !fw.state) && !fw.installing) {
    // on the old version and idle: rolled back when it restarted since the install began
    const st = await readUnit(c, n.id);
    const installAt = typeof u.data["installAt"] === "number" ? (u.data["installAt"] as number) : new Date(p.created_at).getTime();
    const upBefore = typeof u.data["uptime"] === "number" ? (u.data["uptime"] as number) : null;
    const upNow = parseStatus(st.raw)?.uptimeS ?? null;
    const boot = bootTime(st.raw);
    const bootBefore = typeof u.data["boot"] === "string" ? (u.data["boot"] as string) : null;
    const bootId = statusBoot(st.raw);
    // restarted since the install: another boot id (sys.boot, 1.10), else a shorter uptime than then plus the time since
    // (else a boot time after the install)
    const restarted = bootBefore && bootId ? bootId !== bootBefore
      : upBefore !== null && upNow !== null ? upNow < upBefore + (Date.now() - installAt) / 1000 - 1.5
      : boot !== null && boot > installAt / 1000 + 1;
    if (restarted) {
      await finish(c, p, n, "reverted", `the unit runs ${before} again: the new firmware was rolled back`);
      return syncFromPending(c, job, u, (await pendingOf(c.db, u.pending_id))!);
    }
  }
  const pct = fw.total ? Math.round(((fw.done ?? 0) * 100) / fw.total) : null;
  if (fw.state && fw.state !== "idle") await setUnit(c.db, job.id, u.node_id, { state: "installing", message: `${fw.state}${pct !== null ? ` ${pct} %` : ""}` });
}

/* ---------------------------------------------------------------- the runner */

/**
 * Moves every job that is not settled one step (in the background, every few seconds; tests call tick()). One step per
 * job at a time. The first time a process sees a job it checks what a restart may have cut short (resume()).
 */
export class JobRunner {
  private timer: NodeJS.Timeout | null = null;
  private busy = new Set<string>();
  private seen = new Set<string>();
  private started = false;

  constructor(private c: JC) {}

  start(everyMs = 3_000) {
    this.started = true;
    this.timer = setInterval(() => void this.tick().catch((e) => this.c.log.warn({ err: e }, "job round failed")), everyMs);
  }

  stop() {
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A job was created or changed: run a round soon (when started). */
  kick() {
    if (this.started) setTimeout(() => void this.tick().catch((e) => this.c.log.warn({ err: e }, "job round failed")), 10);
  }

  /** One round over every job that is not settled; returns how many are left. */
  async tick(): Promise<number> {
    const jobs = await many<JobRow>(this.c.db, `${JOB_SELECT} WHERE NOT j.settled ORDER BY j.id`);
    await Promise.all(jobs.map((j) => this.step(j)));
    return (await one<{ n: number }>(this.c.db, "SELECT count(*)::int AS n FROM node_jobs WHERE NOT settled"))?.n ?? 0;
  }

  private async step(job: JobRow): Promise<void> {
    if (this.busy.has(job.id)) return;
    this.busy.add(job.id);
    try {
      let units = await jobUnits(this.c.db, job.id);
      if (!this.seen.has(job.id)) {
        this.seen.add(job.id);
        const resumed = await this.resume(job, units);
        if (resumed) {
          job = (await getJobRow(this.c.db, job.id)) ?? job;
          units = await jobUnits(this.c.db, job.id);
        }
      }
      if (job.state !== "running") await settle(this.c, job, units);
      else if (job.kind === "network") {
        if (job.phase === "applying") await applyNetwork(this.c, job, units);
        else await verifyNetwork(this.c, job, units);
      } else if (job.kind === "mesh") {
        if (job.phase === "applying") await applyMesh(this.c, job, units);
        else await verifyMesh(this.c, job, units);
      } else if (job.kind === "firmware") await stepFirmware(this.c, job, units);
      else await stepWaves(this.c, job, units);
      // a config set's job: the units it finished with show it in their set state
      if (job.kind === "template") await reflectSetJob(this.c, job.id);
    } catch (e) {
      this.c.log.warn({ err: e, jobId: job.id }, "job step failed");
      await jobLog(this.c.db, job.id, null, "warn", `a step failed: ${errText(e)}`).catch(() => {});
    } finally {
      this.busy.delete(job.id);
      void pushJob(this.c, job.id);
    }
  }

  /**
   * The first look at a running job in this process: what a restart of the server cut short. A network job that was
   * applying stops (what reached the units reverts by itself); one confirming whose AP is not confirmed yet verifies
   * again from fresh reads; a unit of a wave or a rollout that was being sent fails (it reverts by itself if it got
   * it). Returns whether it changed anything.
   */
  private async resume(job: JobRow, units: UnitRow[]): Promise<boolean> {
    if (job.state !== "running") return false;
    if (job.kind === "network" || job.kind === "mesh") {
      if (job.phase === "applying" && units.some((u) => u.state !== "waiting")) {
        await failJob(this.c, job, "the server restarted while it applied the change: nothing more is applied or confirmed; the units that took it go back by themselves");
        return true;
      }
      // the AP of a network job, the gateways of a mesh job that change: confirmed first
      const heads = units.filter((u) => u.role === "ap" && u.paths.length);
      if (job.phase === "confirming" && heads.some((h) => h.state !== "confirmed")) {
        await setJob(this.c.db, job.id, { phase: "verifying", arm: null, message: "the server restarted: verifying every unit again before any confirm" });
        await exec(this.c.db, `UPDATE node_job_units SET state = CASE WHEN paths = '{}' THEN 'verifying' ELSE 'applied' END, verified_at = NULL
                                WHERE job_id = $1::bigint AND state IN ('verified', 'confirming')`, [job.id]);
        await jobLog(this.c.db, job.id, null, "warn", job.kind === "mesh"
          ? "the server restarted before the gateways were confirmed: every member is verified again before any confirm"
          : "the server restarted before the AP was confirmed: every unit is verified again before any confirm");
        return true;
      }
      if (job.phase === "verifying") await jobLog(this.c.db, job.id, null, "info", "the server restarted: verifying goes on from fresh reads");
      return false;
    }
    const cut = units.filter((u) => u.state === "applying" && !u.pending_id);
    for (const u of cut) {
      await setUnit(this.c.db, job.id, u.node_id, { state: "failed", message: "the server restarted while it sent this unit its change: it reverts by itself if it got it" });
      await jobLog(this.c.db, job.id, u.node_id, "warn", `${u.name}: cut short by a restart of the server`);
    }
    // nothing was sent yet to a unit being checked: it starts again
    const checking = units.filter((u) => u.state === "checking");
    for (const u of checking) await exec(this.c.db, "UPDATE node_job_units SET state = 'waiting', message = NULL WHERE job_id = $1::bigint AND node_id = $2", [job.id, u.node_id]);
    return cut.length > 0 || checking.length > 0;
  }
}

/** For tests: units of a job as stored. */
export const _jobUnits = jobUnits;
