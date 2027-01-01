/*
 * HaLow units in config sets (CONFIG-SETS.md 1.5): each unit following a set gets the set's `halow.config` (minus the
 * key paths its mesh owns) through jobs in waves, started by the system; drift is put back at the next round.
 *
 * Which set a unit follows: nodes.config_set_mode `set` (nodes.config_set_id), `inherit` (its site's set, else the
 * default set) or `none`. The server compares the unit's stored configuration with the set's values at the set's key
 * paths, leaving out the paths its mesh owns (shared meshOwnsPath) and those of a section the unit does not have (a
 * XIAO has no `wifi`, for one); the units that differ and can be changed now go into one wave job (kind `template`
 * without a template, params.setId / setRev: services/jobs.ts createSetJob), waves of 2, each change with a revert
 * timer. node_set_state keeps each unit's state: `in-sync`, `pending` (offline, in another job, not managed signed,
 * its configuration not known yet), `syncing` (in the set's job), `drift` (it ran the set's values and no longer
 * does: put back at the next round), `failed` (refused or reverted: not retried by itself for the same values,
 * failed_hash, only by Sync now or when the set's values change) or `none` (it follows no set). The job's outcome is
 * written back by services/jobs.ts reflectSetJob. Rounds: when a set is saved (services/configsets.ts calls syncUnits),
 * every 5 minutes (unitRound, called by the other rounds' interval), on Sync now (manual) and when a unit's set changes.
 */
import {
  canonText, CONFIG_SET_MODES, getPath, meshOwnsPath, ownsPath, sendablePath, setHalowPathProblem, templatePathProblem, validateUnitConfig,
  type ConfigSetCheckResult, type ConfigSetDoc, type ConfigSetMode, type ConfigSetSyncResult, type ConfigSetVia, type MeshDoc, type NodeSetState,
  type SetSyncStatus, type SetUnitState,
} from "@segap/shared";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import { decryptSecrets, NODE_SECRET_PATHS, revisionId } from "../crypto.js";
import { exec, iso, many, one, type Queryable } from "../db.js";
import { badRequest, notFound } from "../http.js";
import { fetchNodeConfig, latestRow } from "./configs.js";
import { createSetJob, reflectSetJob, unitProblems } from "./jobs.js";
import { mgmtCapsOf } from "./manage.js";
import { getNodeRow, ownerOf, type NodeRow } from "./nodes.js";
import { clearHalow, halowLeaves, setPartial } from "./setconfig.js";

type J = Record<string, unknown>;

/* ---------------------------------------------------------------- what a unit follows */

interface FollowRow {
  node_id: string;
  name: string;
  board: string | null;
  mode: ConfigSetMode;
  site_name: string | null;
  set_id: string | null;
  via: ConfigSetVia;
}

/**
 * Each unit with the set it follows and why: its own (`unit`), its site's (`site`), the default set (`default`), or
 * none. A unit whose named set is gone inherits.
 */
const FOLLOW_SQL = `
  SELECT n.id AS node_id, coalesce(n.name, n.hostname) AS name, n.board, n.config_set_mode AS mode, s.name AS site_name,
    CASE WHEN n.config_set_mode = 'none' THEN NULL
         WHEN n.config_set_mode = 'set' AND n.config_set_id IS NOT NULL THEN n.config_set_id
         WHEN s.config_set_id IS NOT NULL THEN s.config_set_id
         ELSE (SELECT d.id FROM config_sets d WHERE d.is_default LIMIT 1) END AS set_id,
    CASE WHEN n.config_set_mode = 'none' THEN 'none'
         WHEN n.config_set_mode = 'set' AND n.config_set_id IS NOT NULL THEN 'unit'
         WHEN s.config_set_id IS NOT NULL THEN 'site'
         ELSE 'default' END AS via
  FROM nodes n LEFT JOIN sites s ON s.id = n.site_id`;

interface SetRow {
  id: string;
  name: string;
  rev: number;
  doc: J;
}

interface StateRow {
  node_id: string;
  set_id: string | null;
  status: SetSyncStatus;
  message: string | null;
  paths: string[];
  job_id: string | null;
  applied_rev: number | null;
  desired_hash: string | null;
  failed_hash: string | null;
  synced_at: Date | null;
  /** The state's job is over (settled), or there is none. */
  job_over: boolean;
}

interface MeshOf {
  id: string;
  name: string;
  role: "gateway" | "point";
  doc: Pick<MeshDoc, "txPower">;
}

const STATE_SELECT = `SELECT st.*, st.job_id::text AS job_id, coalesce((SELECT j.settled FROM node_jobs j WHERE j.id = st.job_id), true) AS job_over
  FROM node_set_state st`;

const getSet = (db: Queryable, id: string) => one<SetRow>(db, "SELECT id, name, rev, doc FROM config_sets WHERE id = $1", [id]);
const followOf = (db: Queryable, nodeId: string) => one<FollowRow>(db, `SELECT * FROM (${FOLLOW_SQL}) f WHERE f.node_id = $1`, [nodeId]);
const followersOf = (db: Queryable, setId: string) =>
  many<FollowRow>(db, `SELECT * FROM (${FOLLOW_SQL}) f WHERE f.set_id = $1 ORDER BY lower(f.name), f.node_id`, [setId]);

async function statesOf(db: Queryable, ids: string[]): Promise<Map<string, StateRow>> {
  if (!ids.length) return new Map();
  const rows = await many<StateRow>(db, `${STATE_SELECT} WHERE st.node_id = ANY($1::uuid[])`, [ids]);
  return new Map(rows.map((r) => [r.node_id, r]));
}

async function meshesOf(db: Queryable, ids: string[]): Promise<Map<string, MeshOf>> {
  if (!ids.length) return new Map();
  const rows = await many<{ node_id: string; id: string; name: string; role: "gateway" | "point"; tx: unknown }>(db,
    `SELECT mm.node_id, m.id, m.name, mm.role, m.doc->'txPower' AS tx FROM mesh_members mm JOIN meshes m ON m.id = mm.mesh_id WHERE mm.node_id = ANY($1::uuid[])`, [ids]);
  return new Map(rows.map((r) => [r.node_id, { id: r.id, name: r.name, role: r.role, doc: typeof r.tx === "number" ? { txPower: r.tx } : {} }]));
}

async function storedConfigOf(ctx: Pick<Ctx, "db" | "ring">, nodeId: string): Promise<J | null> {
  const latest = await latestRow(ctx.db, "node", nodeId);
  return latest ? (decryptSecrets(ctx.ring, latest.config, NODE_SECRET_PATHS) as J) : null;
}

/* ---------------------------------------------------------------- comparing */

/** What a unit gets from a set: the set's values at the paths that apply to it, and what differs from its stored configuration. */
interface Evaluation {
  /** The set's values (nested, secrets in clear). */
  config: J;
  /** The key paths the set manages on the unit (its mesh's, those the ESP32 device it is on sets, and the sections it lacks left out). */
  paths: string[];
  /** Those whose value differs in its stored configuration (all of them when it is not known). */
  differs: string[];
  /** A keyed hash of the values at [paths]: a failed change is not retried by itself for the same one. */
  hash: string;
  stored: J | null;
}

function evaluate(ctx: Pick<Ctx, "ring">, config: J, stored: J | null, mesh: MeshOf | null, n: NodeRow | null): Evaluation {
  const owns = n ? ownerOf(n)?.parts ?? [] : [];
  const all = [...halowLeaves(config).keys()].sort();
  const paths = all.filter((p) => !(mesh && meshOwnsPath(p, mesh.doc)) && !ownsPath(owns, p) && (!stored || getPath(stored, p.split(".")[0]!) !== undefined));
  const differs = paths.filter((p) => !stored || canonText(getPath(stored, p)) !== canonText(getPath(config, p)));
  const hash = revisionId(ctx.ring, "node", `config-set:${canonText(setPartial(config, paths))}`);
  return { config, paths, differs, hash, stored };
}

/** The set's `halow.config`, nested and with its secrets in clear. */
const setHalow = (ctx: Pick<Ctx, "ring">, doc: unknown): J => clearHalow(ctx.ring, (doc as ConfigSetDoc | null)?.halow?.config ?? {});

/** Problems of a set's `halow.config` (template rules, no mesh keys, sendable paths), each "<path>: <why>". */
export function halowConfigProblems(config: Record<string, unknown>): string[] {
  const out: string[] = [];
  const leaves = halowLeaves(config);
  for (const p of leaves.keys()) {
    const why = templatePathProblem(p) ?? setHalowPathProblem(p) ?? (sendablePath(p) ? null : "never sent to a unit");
    if (why) out.push(`${p}: ${why}`);
  }
  // the firmware's field rules (types, ranges) on what the set sets; secrets are checked as text only
  const nested: J = {};
  for (const [p, v] of leaves) {
    if (v && typeof v === "object" && !Array.isArray(v)) continue; // an encrypted secret
    const steps = p.split(".");
    let cur: J = nested;
    for (const s of steps.slice(0, -1)) cur = (cur[s] && typeof cur[s] === "object" ? cur[s] : (cur[s] = {})) as J;
    cur[steps[steps.length - 1]!] = v;
  }
  for (const msg of validateUnitConfig(nested, { masked: true })) {
    const path = msg.split(":")[0]!;
    if (leaves.has(path) && !out.some((x) => x.startsWith(`${path}:`))) out.push(msg);
  }
  return out;
}

/** Why unit [n] cannot be changed now ([] when it can), for a change of [paths]. */
function blockers(ctx: Ctx, n: NodeRow, paths: string[]): string[] {
  const enc = paths.some((p) => p === "wifi.sta_pass" || p === "lora.link.key");
  const ps = unitProblems(ctx.agents, n, { confirm: true, enc });
  // a template-style job sends every unit's change with its secrets encrypted
  if (!ps.length && !mgmtCapsOf(n)?.enc) ps.push("its firmware can't take encrypted secrets");
  return ps;
}

/** A unit's state for the set it follows, from its node_set_state row (or its comparison when it has none for this set). */
function stateOf(row: StateRow | undefined, setId: string | null, ev: Evaluation | null): { status: SetSyncStatus; message: string | null } {
  if (!setId) return { status: "none", message: null };
  if (row && row.set_id === setId) {
    if (row.status === "syncing" && row.job_over) return { status: "pending", message: row.message };
    if (row.status === "in-sync" && ev && ev.differs.length) return { status: "drift", message: `differs at ${ev.differs.join(", ")}: put back at the next round` };
    return { status: row.status, message: row.message };
  }
  if (!ev) return { status: "pending", message: null };
  if (!ev.stored && ev.paths.length) return { status: "pending", message: "its configuration is not known yet" };
  return ev.differs.length ? { status: "pending", message: `differs at ${ev.differs.join(", ")}` } : { status: "in-sync", message: null };
}

async function writeState(db: Queryable, nodeId: string, s: { setId: string | null; status: SetSyncStatus; message: string | null; paths?: string[];
  jobId?: string | null; hash?: string | null; synced?: boolean; appliedRev?: number | null; clearFailed?: boolean }): Promise<void> {
  await exec(db,
    `INSERT INTO node_set_state (node_id, set_id, status, message, paths, job_id, desired_hash, applied_rev, synced_at, updated_at)
     VALUES ($1, $2, $3, $4, coalesce($5::text[], '{}'), $6::bigint, $7, $8, CASE WHEN $9::boolean THEN now() END, now())
     ON CONFLICT (node_id) DO UPDATE SET set_id = $2, status = $3, message = $4, paths = coalesce($5::text[], node_set_state.paths),
       job_id = CASE WHEN $10::boolean THEN $6::bigint ELSE node_set_state.job_id END,
       desired_hash = coalesce($7, node_set_state.desired_hash),
       applied_rev = CASE WHEN $9::boolean THEN $8 WHEN node_set_state.set_id IS DISTINCT FROM $2 THEN NULL ELSE node_set_state.applied_rev END,
       synced_at = CASE WHEN $9::boolean THEN now() ELSE node_set_state.synced_at END,
       failed_hash = CASE WHEN $11::boolean OR node_set_state.set_id IS DISTINCT FROM $2 THEN NULL ELSE node_set_state.failed_hash END,
       updated_at = now()`,
    [nodeId, s.setId, s.status, s.message, s.paths ?? null, s.jobId ?? null, s.hash ?? null, s.appliedRev ?? null, s.synced === true,
      s.jobId !== undefined, s.clearFailed === true]);
}

/* ---------------------------------------------------------------- the interface */

/** The units following set [setId] with their sync state. */
export async function unitStates(ctx: Ctx, setId: string): Promise<SetUnitState[]> {
  const set = await getSet(ctx.db, setId);
  if (!set) return [];
  const followers = await followersOf(ctx.db, setId);
  const ids = followers.map((f) => f.node_id);
  const [states, meshes] = await Promise.all([statesOf(ctx.db, ids), meshesOf(ctx.db, ids)]);
  const config = setHalow(ctx, set.doc);
  const out: SetUnitState[] = [];
  for (const f of followers) {
    const n = await getNodeRow(ctx.db, f.node_id);
    const row = states.get(f.node_id);
    const ev = evaluate(ctx, config, await storedConfigOf(ctx, f.node_id), meshes.get(f.node_id) ?? null, n);
    const st = stateOf(row, setId, ev);
    const mine = row && row.set_id === setId;
    out.push({
      nodeId: f.node_id, name: f.name, board: f.board, online: !!n?.online, via: f.via, siteName: f.site_name, status: st.status, message: st.message,
      jobId: mine ? row.job_id : null, appliedRev: mine ? row.applied_rev : null, syncedAt: mine ? iso(row.synced_at) : null,
    });
  }
  return out;
}

/** What saving [doc] as set [setId] would do to its units (nothing is changed). */
export async function checkUnits(ctx: Ctx, setId: string, doc: ConfigSetDoc): Promise<{ problems: string[]; units: ConfigSetCheckResult["units"] }> {
  const raw = doc.halow?.config ?? {};
  const problems = halowConfigProblems(raw);
  const config = setHalow(ctx, doc);
  const followers = await followersOf(ctx.db, setId);
  const meshes = await meshesOf(ctx.db, followers.map((f) => f.node_id));
  const units: ConfigSetCheckResult["units"] = [];
  for (const f of followers) {
    const n = await getNodeRow(ctx.db, f.node_id);
    if (!n) continue;
    const ev = evaluate(ctx, config, await storedConfigOf(ctx, f.node_id), meshes.get(f.node_id) ?? null, n);
    if (!ev.differs.length) {
      units.push({ nodeId: f.node_id, name: f.name, change: "none", paths: [], problems: [] });
      continue;
    }
    if (!ev.stored) {
      units.push({ nodeId: f.node_id, name: f.name, change: "pending", paths: ev.differs, problems: ["its configuration is not known yet"] });
      continue;
    }
    const block = blockers(ctx, n, ev.differs);
    const hard = block.filter((p) => /encrypted secrets|revert timer/.test(p));
    if (hard.length) units.push({ nodeId: f.node_id, name: f.name, change: "problem", paths: ev.differs, problems: hard });
    else if (block.length) units.push({ nodeId: f.node_id, name: f.name, change: "pending", paths: ev.differs, problems: block });
    else units.push({ nodeId: f.node_id, name: f.name, change: "change", paths: ev.differs, problems: [] });
  }
  return { problems, units };
}

/**
 * Syncs the units of set [setId] (all of them, or [nodeIds]) with its current revision: one job for the units that
 * differ. [manual]: also retries failed ones. [userId] null: the system.
 */
export async function syncUnits(ctx: Ctx, setId: string, opts: { nodeIds?: string[]; manual: boolean; userId: string | null }):
  Promise<{ units: ConfigSetSyncResult["units"]; jobId: string | null }> {
  const set = await getSet(ctx.db, setId);
  if (!set) throw notFound("no such config set");
  const config = setHalow(ctx, set.doc);
  let followers = await followersOf(ctx.db, setId);
  if (opts.nodeIds) {
    const want = new Set(opts.nodeIds);
    followers = followers.filter((f) => want.has(f.node_id));
  }
  const ids = followers.map((f) => f.node_id);
  const [states, meshes] = await Promise.all([statesOf(ctx.db, ids), meshesOf(ctx.db, ids)]);
  const results: ConfigSetSyncResult["units"] = [];
  const candidates: { f: FollowRow; ev: Evaluation }[] = [];
  for (const f of followers) {
    const row = states.get(f.node_id);
    const mine = !!row && row.set_id === setId;
    // in the set's job now: it shows the job's outcome when that is over
    if (mine && row.status === "syncing" && !row.job_over) {
      results.push({ nodeId: f.node_id, name: f.name, result: "job", message: `in job #${row.job_id}` });
      continue;
    }
    const n = await getNodeRow(ctx.db, f.node_id);
    if (!n) continue;
    let stored = await storedConfigOf(ctx, f.node_id);
    if (!stored && n.online && halowLeaves(config).size) {
      // never read yet: read it now (the comparison needs it)
      await fetchNodeConfig(ctx.db, ctx.ring, ctx.agents, n.id, false, true, ctx.log).catch(() => null);
      stored = await storedConfigOf(ctx, f.node_id);
    }
    const ev = evaluate(ctx, config, stored, meshes.get(f.node_id) ?? null, n);
    if (!ev.paths.length || (ev.stored && !ev.differs.length)) {
      await writeState(ctx.db, f.node_id, { setId, status: "in-sync", message: null, paths: ev.paths, hash: ev.hash, synced: true, appliedRev: set.rev, clearFailed: true });
      results.push({ nodeId: f.node_id, name: f.name, result: "unchanged", message: null });
      continue;
    }
    if (mine && row.status === "failed" && row.failed_hash === ev.hash && !opts.manual) {
      results.push({ nodeId: f.node_id, name: f.name, result: "failed", message: row.message });
      continue;
    }
    // it ran the set's values before: a local change (drift), put back once it can be changed
    const wasInSync = mine && (row.status === "in-sync" || row.status === "drift");
    const block = ev.stored ? blockers(ctx, n, ev.differs) : ["its configuration is not known yet"];
    if (block.length) {
      const message = `${wasInSync ? `differs at ${ev.differs.join(", ")}; ` : ""}waits: ${block.join("; ")}`;
      await writeState(ctx.db, f.node_id, { setId, status: wasInSync ? "drift" : "pending", message, paths: ev.paths, hash: ev.hash });
      results.push({ nodeId: f.node_id, name: f.name, result: "pending", message });
      continue;
    }
    candidates.push({ f, ev });
  }
  let jobId: string | null = null;
  if (candidates.length) {
    try {
      jobId = await createSetJob(ctx, {
        setId, setRev: set.rev, setName: set.name, manual: opts.manual, userId: opts.userId,
        units: candidates.map(({ f, ev }) => ({ nodeId: f.node_id, paths: ev.paths, hash: ev.hash })),
      });
    } catch (e) {
      const message = `the job could not start: ${e instanceof Error ? e.message : String(e)}`;
      for (const { f, ev } of candidates) {
        await writeState(ctx.db, f.node_id, { setId, status: "pending", message, paths: ev.paths, hash: ev.hash });
        results.push({ nodeId: f.node_id, name: f.name, result: "pending", message });
      }
    }
    if (jobId) {
      for (const { f, ev } of candidates) {
        await writeState(ctx.db, f.node_id, { setId, status: "syncing", message: `job #${jobId}: ${ev.differs.join(", ")}`, paths: ev.paths, jobId, hash: ev.hash,
          clearFailed: true });
        results.push({ nodeId: f.node_id, name: f.name, result: "job", message: `job #${jobId}` });
      }
      // (a step the runner made meanwhile is reflected too)
      await reflectSetJob(ctx, jobId);
      ctx.jobs?.kick();
    }
  }
  if (jobId || opts.manual) {
    await audit(ctx.db, { userId: opts.userId, action: "config-set.units.sync", targetType: "config_set", targetId: setId,
      summary: `${opts.manual ? "synced" : "the server synced"} the HaLow units of config set ${set.name}${jobId ? `: job #${jobId} for ${candidates.length} unit(s)` : ": nothing to change"}`,
      details: { rev: set.rev, jobId, manual: opts.manual, automatic: !opts.userId, results: results.map((r) => ({ nodeId: r.nodeId, result: r.result })) } });
  }
  return { units: results, jobId };
}

/**
 * The periodic round (every 5 minutes): units in drift or pending that can be changed now. Before it compares, the
 * configuration of each online unit that ran its set's values is read again (a change made on the unit itself shows
 * as drift).
 */
export async function unitRound(ctx: Ctx): Promise<void> {
  const sets = await many<SetRow>(ctx.db, "SELECT id, name, rev, doc FROM config_sets ORDER BY id");
  for (const set of sets) {
    try {
      if (!halowLeaves(setHalow(ctx, set.doc)).size) {
        // a set that sets nothing on the units: every follower is in sync
        await syncUnits(ctx, set.id, { manual: false, userId: null });
        continue;
      }
      const followers = await followersOf(ctx.db, set.id);
      const states = await statesOf(ctx.db, followers.map((f) => f.node_id));
      for (const f of followers) {
        const row = states.get(f.node_id);
        if (!row || row.set_id !== set.id || row.status !== "in-sync") continue;
        const n = await getNodeRow(ctx.db, f.node_id);
        if (!n?.online || n.job) continue;
        await fetchNodeConfig(ctx.db, ctx.ring, ctx.agents, n.id, false, true, ctx.log).catch(() => null);
      }
      await syncUnits(ctx, set.id, { manual: false, userId: null });
    } catch (e) {
      ctx.log.warn({ err: e, setId: set.id }, "config set: the units' round failed");
    }
  }
}

/** A unit's set and sync state (the unit page). */
export async function nodeSetState(ctx: Ctx, nodeId: string): Promise<NodeSetState> {
  const f = await followOf(ctx.db, nodeId);
  if (!f) throw notFound("no such unit");
  const meshes = await meshesOf(ctx.db, [nodeId]);
  const mesh = meshes.get(nodeId) ?? null;
  const meshOut = mesh ? { id: mesh.id, name: mesh.name, role: mesh.role } : null;
  const row = (await statesOf(ctx.db, [nodeId])).get(nodeId);
  const set = f.set_id ? await getSet(ctx.db, f.set_id) : null;
  if (!set) {
    return { nodeId, mode: f.mode, set: null, via: "none", status: "none", message: null, paths: [], jobId: row?.job_id ?? null, appliedRev: null, syncedAt: null,
      mesh: meshOut };
  }
  const ev = evaluate(ctx, setHalow(ctx, set.doc), await storedConfigOf(ctx, nodeId), mesh, await getNodeRow(ctx.db, nodeId));
  const st = stateOf(row, set.id, ev);
  const mine = !!row && row.set_id === set.id;
  return {
    nodeId, mode: f.mode, set: { id: set.id, name: set.name, rev: set.rev }, via: f.via, status: st.status, message: st.message, paths: ev.paths,
    jobId: mine ? row.job_id : null, appliedRev: mine ? row.applied_rev : null, syncedAt: mine ? iso(row.synced_at) : null, mesh: meshOut,
  };
}

/**
 * Assigns unit [nodeId] ([mode] `inherit`, `set` with [setId], or `none`; PUT /nodes/:id/config-set): audited; the unit
 * then syncs with the set it follows now (it keeps its configuration either way: a set only ever set values).
 */
export async function assignUnit(ctx: Ctx, nodeId: string, a: { mode: ConfigSetMode; setId?: string | null | undefined }, userId: string): Promise<NodeSetState> {
  if (!(CONFIG_SET_MODES as readonly string[]).includes(a.mode)) throw badRequest("mode: inherit, set or none");
  const n = await getNodeRow(ctx.db, nodeId);
  if (!n) throw notFound("no such unit");
  const setId = a.mode === "set" ? a.setId ?? null : null;
  if (a.mode === "set") {
    if (!setId) throw badRequest("pick the set");
    if (!(await getSet(ctx.db, setId))) throw badRequest("no such config set");
  }
  const before = await followOf(ctx.db, nodeId);
  await exec(ctx.db, "UPDATE nodes SET config_set_mode = $2, config_set_id = $3 WHERE id = $1", [nodeId, a.mode, setId]);
  const after = await followOf(ctx.db, nodeId);
  const set = after?.set_id ? await getSet(ctx.db, after.set_id) : null;
  await audit(ctx.db, { userId, action: "node.config-set", targetType: "node", targetId: nodeId,
    summary: `${n.name ?? n.hostname} follows ${a.mode === "none" ? "no config set" : `config set ${set?.name ?? "?"}${after?.via === "unit" ? "" : ` (${after?.via})`}`}`,
    details: { mode: a.mode, setId, before: before ? { setId: before.set_id, via: before.via } : null, after: after ? { setId: after.set_id, via: after.via } : null } });
  if (!after?.set_id) {
    await writeState(ctx.db, nodeId, { setId: null, status: "none", message: null, paths: [], jobId: null, clearFailed: true });
  } else if (after.set_id !== before?.set_id || after.via !== before?.via) {
    try {
      await syncUnits(ctx, after.set_id, { nodeIds: [nodeId], manual: false, userId });
    } catch (e) {
      ctx.log.warn({ err: e, nodeId }, "config set: syncing a unit after its assignment failed");
    }
  }
  return nodeSetState(ctx, nodeId);
}
