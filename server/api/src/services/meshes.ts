/*
 * HaLow meshes (CONFIG-SETS.md section 2; API.md "HaLow meshes and units in config sets"): an 802.11s mesh of RC32
 * units (Heltec backend) planned by the server (shared meshes/plan.ts: gateway numbers, the gateways' addresses and
 * DHCP pools, the points' gateway choice, peers) and applied as one job of kind `mesh` (services/jobs.ts: the points
 * first with the longer revert timer, the gateways last, confirmed gateways first once every member is back with the
 * change; any failure stops the confirms and every member goes back by itself). A unit is a member of at most one
 * mesh (mesh_members). The password is kept encrypted (meshes.doc, mesh_revisions.doc) and shown masked.
 *
 * Also the live view (each member's `halow.mesh` from a fresh signed status read, else its stored status), a point's
 * Use gateway / Auto (POST /api/mesh/use on the unit, until it restarts) and the HaLow networks list (access points
 * with their stations, and the meshes).
 */
import { randomBytes } from "node:crypto";
import {
  CONFIRM_S_MAX, MESH_TX_POWERS, planMesh, SECRET_MASK, stationsFirst, unacknowledged,
  type HalowNetworkSummary, type MeshDoc, type MeshDocInput, type MeshLive, type MeshLiveUnit, type MeshPlan, type MeshPlanNode, type MeshStatus,
  type MeshSummary, type MeshView,
} from "@segap/shared";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import { decryptSecrets, encryptSecrets, maskSecrets, NODE_SECRET_PATHS, type SecretPath } from "../crypto.js";
import { exec, iso, many, one, tx, type Queryable } from "../db.js";
import { parseMeshStatus, parseStatus } from "../halow.js";
import { badRequest, conflict, HttpError, notFound } from "../http.js";
import { callPath, fetchNodeConfig, latestRow, nodeJson, readUnitStatus } from "./configs.js";
import { createMeshJob, unitProblems, type MeshJobUnit } from "./jobs.js";
import { approvedSql, getNodeRow, NODE_SELECT, ownedProblem, type NodeRow } from "./nodes.js";

type J = Record<string, unknown>;

/** The mesh document's secret: its password. */
const PASS_PATH: SecretPath[] = [["pass"]];
/** A mesh job's revert timers by default: the gateways' (as a network job's AP), the points' (longer, by their number). */
export const MESH_GATEWAY_CONFIRM_DEFAULT = 240;
export const MESH_TIMER_GAP_S = 120;
export function meshTimers(points: number, gateway?: number, point?: number): { gateway: number; point: number } {
  const g = gateway ?? MESH_GATEWAY_CONFIRM_DEFAULT;
  return { gateway: g, point: point ?? Math.min(CONFIRM_S_MAX, g + Math.max(240, 45 * points)) };
}

interface MeshRow {
  id: string;
  name: string;
  description: string;
  rev: number;
  doc: J;
  applied_rev: number | null;
  job_id: string | null;
  job_state: string | null;
  job_rev: string | null;
  updated_at: Date;
}

const MESH_SELECT = `SELECT m.id, m.name, m.description, m.rev, m.doc, m.applied_rev, m.job_id::text AS job_id, m.updated_at,
  j.state AS job_state, j.params->>'meshRev' AS job_rev FROM meshes m LEFT JOIN node_jobs j ON j.id = m.job_id`;

const getMeshRow = (db: Queryable, id: string) => one<MeshRow>(db, `${MESH_SELECT} WHERE m.id = $1`, [id]);
const nodeName = (n: Pick<NodeRow, "name" | "hostname">) => n.name ?? n.hostname;
const errText = (e: unknown) => (e instanceof Error && e.message ? e.message : String(e));

/** The stored document with its password in clear. */
const clearDoc = (ctx: Pick<Ctx, "ring">, doc: J): MeshDoc => decryptSecrets(ctx.ring, doc, PASS_PATH) as MeshDoc;
/** The document as the API shows it: the password masked. */
const maskedDoc = (doc: J): MeshDoc => maskSecrets(doc, PASS_PATH) as MeshDoc;

function statusOf(r: MeshRow): MeshStatus {
  if (r.job_id && r.job_state === "running") return "applying";
  if (r.applied_rev === r.rev) return "applied";
  if (r.job_id && (r.job_state === "failed" || r.job_state === "cancelled") && Number(r.job_rev) === r.rev) return "failed";
  return r.applied_rev === null ? "never" : "changed";
}

/** An applied mesh whose members no longer all run it (their stored configurations differ from the plan): drift. */
function driftOf(status: MeshStatus, plan: MeshPlan): MeshStatus {
  return status === "applied" && plan.units.some((u) => u.changes.length > 0) ? "drift" : status;
}

async function summaryOf(db: Queryable, r: MeshRow): Promise<MeshSummary> {
  const doc = r.doc as unknown as MeshDoc;
  const members = Array.isArray(doc.members) ? doc.members : [];
  const ids = members.map((m) => m.nodeId);
  const online = ids.length ? (await one<{ n: number }>(db, `SELECT count(*)::int AS n FROM (${NODE_SELECT} WHERE n.id = ANY($1::uuid[])) x WHERE x.online`, [ids]))?.n ?? 0 : 0;
  return {
    id: r.id, name: r.name, description: r.description, rev: r.rev, appliedRev: r.applied_rev, status: statusOf(r), jobId: r.job_id,
    members: members.length, gateways: members.filter((m) => m.role === "gateway").length, points: members.filter((m) => m.role === "point").length,
    online, subnet: doc.subnet, region: doc.region, channel: doc.channel, updatedAt: iso(r.updated_at)!,
  };
}

/* ---------------------------------------------------------------- planning */

/** What the planner needs to know of the members' units (their rows too), [meshId] the mesh they would be in. */
async function planNodes(ctx: Ctx, doc: MeshDoc, meshId: string | null, readUnknown: boolean): Promise<{ nodes: MeshPlanNode[]; rows: Map<string, NodeRow> }> {
  const ids = [...new Set(doc.members.map((m) => m.nodeId))];
  const rows = new Map<string, NodeRow>();
  for (const id of ids) {
    let n = await getNodeRow(ctx.db, id);
    if (!n) continue;
    if (readUnknown && (!n.board || !n.backend) && n.online) {
      // a unit the server has not read signed yet: its board and HaLow backend decide whether it can mesh
      try {
        if (callPath(ctx.agents, n) === "signed") {
          await readUnitStatus(ctx.db, ctx.ring, ctx.agents, n, ctx.log);
          n = (await getNodeRow(ctx.db, id)) ?? n;
        }
      } catch {
        /* the plan says what is not known */
      }
    }
    rows.set(id, n);
  }
  const other = ids.length
    ? await many<{ node_id: string; id: string; name: string }>(ctx.db,
      `SELECT mm.node_id, m.id, m.name FROM mesh_members mm JOIN meshes m ON m.id = mm.mesh_id WHERE mm.node_id = ANY($1::uuid[]) AND m.id IS DISTINCT FROM $2::uuid`,
      [ids, meshId])
    : [];
  const otherOf = new Map(other.map((o) => [o.node_id, { id: o.id, name: o.name }]));
  const nodes: MeshPlanNode[] = [...rows.values()].map((n) => {
    const caps = n.caps && typeof n.caps === "object" ? (n.caps as J) : null;
    return {
      nodeId: n.id, name: nodeName(n), board: n.board, backend: n.backend,
      meshGwMax: typeof caps?.["mesh_gw_max"] === "number" ? (caps["mesh_gw_max"] as number) : null,
      halowMac: n.halow_mac, otherMesh: otherOf.get(n.id) ?? null,
    };
  });
  return { nodes, rows };
}

const storedConfig = async (ctx: Pick<Ctx, "db" | "ring">, nodeId: string): Promise<J | null> => {
  const latest = await latestRow(ctx.db, "node", nodeId);
  return latest ? (decryptSecrets(ctx.ring, latest.config, NODE_SECRET_PATHS) as J) : null;
};

/**
 * The plan of [doc] (password in clear) for mesh [meshId]: the planner's, with what the server knows of each unit now
 * ([readiness]: why it cannot be in a job now: offline, not managed signed, in another job…) as problems (`strict`,
 * an apply or a plan preview) or warnings (the mesh's view), and the timers. [fresh]: the members' configurations are
 * read from the units first (an apply).
 */
async function planFor(ctx: Ctx, doc: MeshDoc, meshId: string | null, o: { strict: boolean; fresh: boolean; jobId?: string | null }):
  Promise<{ plan: MeshPlan; rows: Map<string, NodeRow> }> {
  const { nodes, rows } = await planNodes(ctx, doc, meshId, o.strict);
  const configs: Record<string, J | null> = {};
  const readErr = new Map<string, string>();
  for (const n of rows.values()) {
    if (o.fresh && n.online) {
      try {
        await fetchNodeConfig(ctx.db, ctx.ring, ctx.agents, n.id, false, false, ctx.log);
      } catch (e) {
        readErr.set(n.id, `its configuration could not be read: ${errText(e)}`);
      }
    }
    configs[n.id] = await storedConfig(ctx, n.id);
  }
  const plan = planMesh(doc, nodes, configs);
  const memberIds = new Set(doc.members.map((m) => m.nodeId));
  for (const u of plan.units) {
    const n = rows.get(u.nodeId);
    if (!n) continue;
    const ready = unitProblems(ctx.agents, n, { confirm: u.changes.length > 0, enc: u.changes.includes("halow.pass"), ...(o.jobId ? { jobId: o.jobId } : {}) });
    if (readErr.has(n.id)) ready.push(readErr.get(n.id)!);
    const owned = ownedProblem(n, u.changes);
    if (owned) u.problems.push(owned);
    (o.strict ? u.problems : u.warnings).push(...ready);
    // an access point whose stations are not in the mesh: they lose it
    if (n.halow_mode === "ap") {
      const kids = await many<{ id: string; name: string }>(ctx.db,
        "SELECT id, coalesce(name, hostname) AS name FROM nodes WHERE parent_id = $1 AND id <> $1", [n.id]);
      const left = kids.filter((k) => !memberIds.has(k.id));
      if (left.length) u.warnings.push(`it is a HaLow access point: its stations not in the mesh (${left.map((k) => k.name).join(", ")}) lose it`);
    }
  }
  // members reached only over the mesh: the device a USB-attached gateway is on must route the mesh's subnet behind it
  // (a network job updates that route itself; a mesh job does not), else they are reached through a tunnel at best
  const overMesh = doc.members.filter((m) => !rows.get(m.nodeId)?.via_serial);
  if (overMesh.length) {
    for (const u of plan.units) {
      const n = rows.get(u.nodeId);
      if (u.role !== "gateway" || !n?.via_serial || !n.via_device_id) continue;
      const dev = await latestRow(ctx.db, "device", n.via_device_id);
      const links = Array.isArray(dev?.config?.["usbLinks"]) ? (dev!.config["usbLinks"] as J[]) : [];
      const l = links.find((x) => String(x["serial"] ?? "").toUpperCase() === n.via_serial!.toUpperCase());
      const behind = Array.isArray(l?.["remoteSubnets"]) ? (l!["remoteSubnets"] as unknown[]).map(String) : [];
      if (!behind.includes(doc.subnet)) {
        u.warnings.push(`${n.via_device_name ?? "the device it is on"} does not route ${doc.subnet} behind this board (its USB link's "Networks behind the RC32": ${behind.join(", ") || "none"}): ` +
          "the members reached only over the mesh are then reached through a tunnel at best; add the mesh's subnet there");
      }
    }
  }
  // a point is reached through the device of whichever gateway it uses: one that is not approved for it can't change it
  const hubs = plan.units.map((u) => rows.get(u.nodeId)).filter((n): n is NodeRow => !!n?.via_serial && !!n.via_device_id);
  for (const u of plan.units) {
    const n = rows.get(u.nodeId);
    if (!n || n.via_serial || !hubs.length) continue;
    const not = await many<{ name: string }>(ctx.db,
      `SELECT d.name FROM devices d, nodes n WHERE n.id = $1 AND d.id = ANY($2::uuid[]) AND NOT ${approvedSql("n", "d.id")} ORDER BY d.name`,
      [n.id, [...new Set(hubs.map((h) => h.via_device_id))]]);
    for (const d of not) {
      const gws = hubs.filter((h) => h.via_device_name === d.name).map((h) => h.name ?? h.hostname);
      u.warnings.push(`${d.name} is not approved for it: while the mesh takes it through ${gws.join(", ")}, the server can't change it, and a change of the mesh can fail; ` +
        `an admin approves ${d.name} on the unit's page once it is reached through it`);
    }
  }
  // a unit that is no member but runs this mesh (a removed member keeps its configuration): it stays in it
  const others = await many<{ id: string; name: string }>(ctx.db,
    "SELECT id, coalesce(name, hostname) AS name FROM nodes WHERE halow_mode IN ('gate', 'mesh') AND NOT (id = ANY($1::uuid[])) ORDER BY 2", [[...memberIds]]);
  for (const n of others) {
    const h = (await storedConfig(ctx, n.id))?.["halow"] as J | undefined;
    if (!h || !String(h["mode"]).startsWith("mesh") || h["ssid"] !== doc.ssid || h["channel"] !== doc.channel || !!h["open"] !== doc.open) continue;
    if (!doc.open && h["pass"] !== doc.pass) continue;
    plan.warnings.push(`${n.name} is not a member but runs this mesh (a member that was removed keeps its settings): ` +
      (h["mode"] === "mesh_gw" ? "points can still use it as their gateway, and a change of the mesh can fail" : "it stays in the mesh") +
      ". Change its HaLow mode on its page, or give the mesh a new password");
  }
  plan.ok = !plan.problems.length && plan.units.every((u) => !u.problems.length);
  plan.timers = meshTimers(plan.units.filter((u) => u.role === "point").length);
  return { plan, rows };
}

/* ---------------------------------------------------------------- reads */

export async function listMeshes(ctx: Ctx): Promise<MeshSummary[]> {
  const rows = await many<MeshRow>(ctx.db, `${MESH_SELECT} ORDER BY lower(m.name)`);
  return Promise.all(rows.map(async (r) => {
    const s = await summaryOf(ctx.db, r);
    if (s.status !== "applied") return s;
    const { plan } = await planFor(ctx, clearDoc(ctx, r.doc), r.id, { strict: false, fresh: false, jobId: r.job_id });
    return { ...s, status: driftOf(s.status, plan) };
  }));
}

export async function getMesh(ctx: Ctx, id: string): Promise<MeshView> {
  const r = await getMeshRow(ctx.db, id);
  if (!r) throw notFound("no such mesh");
  const { plan } = await planFor(ctx, clearDoc(ctx, r.doc), id, { strict: false, fresh: false, jobId: r.job_id });
  const summary = await summaryOf(ctx.db, r);
  return { ...summary, status: driftOf(summary.status, plan), doc: maskedDoc(r.doc), plan };
}

/* ---------------------------------------------------------------- writes */

/** A new random WPA3-SAE password (24 characters). */
const newMeshPass = () => randomBytes(18).toString("base64url");

/** [input] as the server keeps it: the password resolved ([prev]: the stored one, for the mask). */
function resolveDoc(input: MeshDocInput, prev: string | null): MeshDoc {
  let pass: string | null = null;
  if (!input.open) {
    if (input.pass === SECRET_MASK) {
      if (!prev) throw badRequest("the mesh has no stored password to keep: type one, or generate one");
      pass = prev;
    } else if (input.pass && typeof input.pass === "object") pass = newMeshPass();
    else if (typeof input.pass === "string") pass = input.pass;
    else throw badRequest("a closed mesh needs a password");
  }
  if (input.txPower !== undefined && !(MESH_TX_POWERS as readonly number[]).includes(input.txPower)) throw badRequest("txPower: 0, 27, 24, 20, 15, 10, 5 or 1 dBm");
  const members = input.members.map((m) => {
    const out: J = { nodeId: m.nodeId, role: m.role };
    for (const k of ["gw", "prio", "select", "failbackS", "failS", "peers"] as const) if (m[k] !== undefined) out[k] = m[k];
    return out as MeshDoc["members"][number];
  });
  const doc: MeshDoc = { region: input.region, channel: input.channel, bw: input.bw, ssid: input.ssid, pass, open: input.open, subnet: input.subnet,
    restrictPeers: input.restrictPeers, members };
  if (input.txPower !== undefined) doc.txPower = input.txPower;
  return doc;
}

/** Refuses members that are not units, or that are in another mesh (409, details.units). */
async function checkMembers(db: Queryable, doc: MeshDoc, meshId: string | null): Promise<void> {
  const ids = [...new Set(doc.members.map((m) => m.nodeId))];
  if (ids.length !== doc.members.length) throw badRequest("a unit is listed twice");
  if (!ids.length) return;
  const known = new Set((await many<{ id: string }>(db, "SELECT id FROM nodes WHERE id = ANY($1::uuid[])", [ids])).map((r) => r.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) throw badRequest(`no such unit: ${unknown.join(", ")}`);
  const taken = await many<{ node_id: string; unit: string; mesh: string }>(db,
    `SELECT mm.node_id, coalesce(n.name, n.hostname) AS unit, m.name AS mesh FROM mesh_members mm JOIN meshes m ON m.id = mm.mesh_id JOIN nodes n ON n.id = mm.node_id
      WHERE mm.node_id = ANY($1::uuid[]) AND m.id IS DISTINCT FROM $2::uuid`, [ids, meshId]);
  if (taken.length) {
    throw conflict(`a unit is a member of one mesh only: ${taken.map((t) => `${t.unit} is in mesh ${t.mesh}`).join("; ")}`, { units: taken.map((t) => t.node_id) });
  }
}

async function writeMembers(c: Queryable, meshId: string, doc: MeshDoc): Promise<void> {
  await exec(c, "DELETE FROM mesh_members WHERE mesh_id = $1", [meshId]);
  for (const m of doc.members) await exec(c, "INSERT INTO mesh_members (mesh_id, node_id, role) VALUES ($1, $2, $3)", [meshId, m.nodeId, m.role]);
}

const summaryDetails = (doc: MeshDoc) => ({
  region: doc.region, channel: doc.channel, bw: doc.bw, ssid: doc.ssid, open: doc.open, subnet: doc.subnet, txPower: doc.txPower ?? null,
  restrictPeers: doc.restrictPeers, members: doc.members.map((m) => ({ nodeId: m.nodeId, role: m.role, gw: m.gw ?? null })),
});

export async function createMesh(ctx: Ctx, body: { name: string; description?: string | undefined; doc: MeshDocInput }, userId: string): Promise<MeshView> {
  const doc = resolveDoc(body.doc, null);
  await checkMembers(ctx.db, doc, null);
  const enc = JSON.stringify(encryptSecrets(ctx.ring, doc, PASS_PATH));
  const id = await tx(ctx.db, async (c) => {
    if (await one(c, "SELECT 1 FROM meshes WHERE lower(name) = lower($1)", [body.name.trim()])) throw conflict("a mesh with that name exists");
    const row = await one<{ id: string }>(c, "INSERT INTO meshes (name, description, doc, updated_by) VALUES ($1, $2, $3, $4) RETURNING id",
      [body.name.trim(), body.description ?? "", enc, userId]);
    await exec(c, "INSERT INTO mesh_revisions (mesh_id, rev, name, doc, user_id, comment) VALUES ($1, 1, $2, $3, $4, 'created')", [row!.id, body.name.trim(), enc, userId]);
    await writeMembers(c, row!.id, doc);
    return row!.id;
  });
  await audit(ctx.db, { userId, action: "mesh.create", targetType: "mesh", targetId: id, summary: `created HaLow mesh ${body.name.trim()}`,
    details: { ...summaryDetails(doc), pass: doc.open ? null : body.doc.pass && typeof body.doc.pass === "object" ? "generated" : "set" } });
  return getMesh(ctx, id);
}

export async function updateMesh(ctx: Ctx, id: string, body: { name: string; description: string; doc: MeshDocInput; baseRev: number }, userId: string): Promise<MeshView> {
  const r = await getMeshRow(ctx.db, id);
  if (!r) throw notFound("no such mesh");
  if (body.baseRev !== r.rev) throw conflict(`the mesh changed since you loaded it (revision ${r.rev}): reload and edit again`, { rev: r.rev });
  const prev = clearDoc(ctx, r.doc);
  const doc = resolveDoc(body.doc, prev.pass);
  await checkMembers(ctx.db, doc, id);
  const enc = JSON.stringify(encryptSecrets(ctx.ring, doc, PASS_PATH));
  const rev = await tx(ctx.db, async (c) => {
    if (await one(c, "SELECT 1 FROM meshes WHERE lower(name) = lower($1) AND id <> $2", [body.name.trim(), id])) throw conflict("a mesh with that name exists");
    const row = await one<{ rev: number }>(c,
      "UPDATE meshes SET name = $2, description = $3, doc = $4, rev = rev + 1, updated_at = now(), updated_by = $5 WHERE id = $1 AND rev = $6 RETURNING rev",
      [id, body.name.trim(), body.description, enc, userId, body.baseRev]);
    if (!row) throw conflict("the mesh changed since you loaded it: reload and edit again", { rev: (await one<{ rev: number }>(c, "SELECT rev FROM meshes WHERE id = $1", [id]))?.rev });
    await exec(c, "INSERT INTO mesh_revisions (mesh_id, rev, name, doc, user_id) VALUES ($1, $2, $3, $4, $5)", [id, row.rev, body.name.trim(), enc, userId]);
    await writeMembers(c, id, doc);
    return row.rev;
  });
  const passChanged = doc.pass !== prev.pass || doc.open !== prev.open;
  await audit(ctx.db, { userId, action: "mesh.update", targetType: "mesh", targetId: id, summary: `changed HaLow mesh ${body.name.trim()} (revision ${rev})`,
    details: { rev, ...summaryDetails(doc), pass: passChanged ? (doc.open ? "open" : "new") : "kept" } });
  return getMesh(ctx, id);
}

export async function deleteMesh(ctx: Ctx, id: string, userId: string): Promise<void> {
  const r = await getMeshRow(ctx.db, id);
  if (!r) throw notFound("no such mesh");
  if (r.job_id && r.job_state === "running") throw conflict(`the mesh is being applied (job #${r.job_id}): delete it once that is over`, { jobId: r.job_id });
  await exec(ctx.db, "DELETE FROM meshes WHERE id = $1", [id]);
  await audit(ctx.db, { userId, action: "mesh.delete", targetType: "mesh", targetId: id, summary: `deleted HaLow mesh ${r.name} (its members keep their configuration)`,
    details: { rev: r.rev, appliedRev: r.applied_rev } });
}

/** What applying [input] as mesh [id] would do (nothing is saved): POST /meshes/:id/plan. */
export async function previewMesh(ctx: Ctx, id: string, input: MeshDocInput): Promise<MeshPlan> {
  const r = await getMeshRow(ctx.db, id);
  if (!r) throw notFound("no such mesh");
  const prev = clearDoc(ctx, r.doc);
  // a password to be generated: the plan shows it as a change, masked
  const doc = resolveDoc(input.pass && typeof input.pass === "object" ? { ...input, pass: "generated-password" } : input, prev.pass);
  return (await planFor(ctx, doc, id, { strict: true, fresh: false })).plan;
}

/**
 * Applies the mesh's current revision (POST /meshes/:id/apply): its members' configurations read fresh, the plan
 * clean (409 job_refused, details.plan), every guard rule acknowledged (409 guard_unacknowledged, details.guard); then
 * one job of kind `mesh`. Nothing to change: the members run it already (applied, no job: jobId null).
 */
export async function applyMesh(ctx: Ctx, id: string, req: { confirmS?: number | undefined; pointConfirmS?: number | undefined; acknowledge?: string[] | undefined;
  comment?: string | undefined }, userId: string): Promise<{ jobId: string | null }> {
  const r = await getMeshRow(ctx.db, id);
  if (!r) throw notFound("no such mesh");
  if (r.job_id && r.job_state === "running") throw conflict(`the mesh is being applied (job #${r.job_id})`, { jobId: r.job_id });
  const doc = clearDoc(ctx, r.doc);
  const { plan, rows } = await planFor(ctx, doc, id, { strict: true, fresh: true });
  if (!plan.ok) {
    const why = [...plan.problems, ...plan.units.flatMap((u) => u.problems.map((p) => `${u.name}: ${p}`))];
    throw new HttpError(409, "job_refused", `the mesh can't be applied: ${why.slice(0, 4).join("; ")}`, { plan });
  }
  const changing = plan.units.filter((u) => u.changes.length);
  if (!changing.length) {
    await exec(ctx.db, "UPDATE meshes SET applied_rev = rev WHERE id = $1 AND rev = $2", [id, r.rev]);
    await audit(ctx.db, { userId, action: "mesh.apply", targetType: "mesh", targetId: id, summary: `applied HaLow mesh ${r.name}: its members run revision ${r.rev} already`,
      details: { rev: r.rev, jobId: null, comment: req.comment ?? null } });
    return { jobId: null };
  }
  const missing = unacknowledged(plan.guard ?? [], req.acknowledge);
  if (missing.length) {
    throw new HttpError(409, "guard_unacknowledged",
      `this change needs an acknowledgement: it ${missing.map((h) => h.reason.replace(/:.*/, "")).join("; it ")}`, { guard: missing });
  }
  const timers = meshTimers(plan.units.filter((u) => u.role === "point").length, req.confirmS, req.pointConfirmS);
  const pointsChange = plan.units.some((u) => u.role === "point" && u.changes.length);
  if (pointsChange && timers.point - timers.gateway < MESH_TIMER_GAP_S) {
    throw badRequest(`the points' revert timer (${timers.point} s) must be at least ${MESH_TIMER_GAP_S} s longer than the gateways' (${timers.gateway} s)`);
  }
  // each group in its order: a member reached through another one before it (the one on the phone's USB last)
  const ordered = (role: "gateway" | "point") => stationsFirst(plan.units.filter((u) => u.role === role).map((u) => ({ id: u.nodeId, parentId: rows.get(u.nodeId)?.parent_id ?? null, u })))
    .map((x) => x.u);
  const units: MeshJobUnit[] = [...ordered("point"), ...ordered("gateway")].map((u) => ({ nodeId: u.nodeId, role: u.role, target: u.target, paths: u.changes }));
  const jobId = await createMeshJob(ctx, {
    meshId: id, meshName: r.name, rev: r.rev, units, timers, pass: changing.some((u) => u.changes.includes("halow.pass")) ? doc.pass : null,
    acknowledge: [...new Set((plan.guard ?? []).map((g) => g.rule as string))], comment: req.comment ?? null,
    warnings: [...plan.warnings, ...plan.units.flatMap((u) => u.warnings.map((w) => `${u.name}: ${w}`))], userId,
  });
  await exec(ctx.db, "UPDATE meshes SET job_id = $2::bigint WHERE id = $1", [id, jobId]);
  await audit(ctx.db, { userId, action: "mesh.apply", targetType: "mesh", targetId: id, summary: `applying HaLow mesh ${r.name} revision ${r.rev}: job #${jobId}`,
    details: { rev: r.rev, jobId, timers, acknowledge: req.acknowledge ?? [], comment: req.comment ?? null, changing: changing.map((u) => u.nodeId) } });
  ctx.jobs?.kick();
  return { jobId };
}

/* ---------------------------------------------------------------- live view, controls */

/** Each member's mesh state from its status: read fresh over the signed path when it can be, else the stored one. */
export async function meshLive(ctx: Ctx, id: string): Promise<MeshLive> {
  const r = await getMeshRow(ctx.db, id);
  if (!r) throw notFound("no such mesh");
  const doc = r.doc as unknown as MeshDoc;
  const units = await Promise.all(doc.members.map(async (m): Promise<MeshLiveUnit> => {
    const n = await getNodeRow(ctx.db, m.nodeId);
    if (!n) {
      return { nodeId: m.nodeId, name: m.nodeId, online: false, role: m.role, reportedMode: null, selectedGw: null, manual: false, heard: [], conflicts: [],
        rssi: null, statusAt: null };
    }
    let raw: unknown = n.last_status;
    let at: Date | null = n.last_status_at;
    let signed = false;
    try {
      signed = callPath(ctx.agents, n) === "signed";
    } catch {
      signed = false;
    }
    if (n.online && signed) {
      try {
        const fresh = await readUnitStatus(ctx.db, ctx.ring, ctx.agents, n, ctx.log);
        if (fresh) {
          raw = fresh;
          at = new Date();
        }
      } catch {
        /* the stored status, when there is one */
      }
    }
    const st = parseStatus(raw);
    const ms = parseMeshStatus(raw);
    return {
      nodeId: n.id, name: nodeName(n), online: n.online, role: m.role, reportedMode: st?.halow.mode ?? null,
      selectedGw: ms?.selectedId ?? null, manual: !!ms?.pinned && ms.pinned === ms.selectedId,
      heard: (ms?.heard ?? []).map((h) => ({ gw: h.gw, ip: h.ip, internet: h.internet, prio: h.prio })),
      conflicts: ms?.conflicts ?? [], rssi: st?.halow.rssi ?? null, statusAt: iso(at),
    };
  }));
  return { units, readAt: new Date().toISOString() };
}

/**
 * A point of mesh [id] uses gateway [gw] ("1"-"4") or chooses by itself again ("auto"), until it restarts: the unit's
 * POST /api/mesh/use, the call the `mesh-use` action makes. Refused for a unit in a job, or that is not a point of
 * the mesh. Audited, failures included.
 */
export async function meshUse(ctx: Ctx, id: string, nodeId: string, gw: string, userId: string, ip?: string): Promise<J> {
  const r = await getMeshRow(ctx.db, id);
  if (!r) throw notFound("no such mesh");
  const m = (r.doc as unknown as MeshDoc).members.find((x) => x.nodeId === nodeId);
  if (!m) throw notFound("that unit is not a member of this mesh");
  if (m.role !== "point") throw conflict("a gateway does not choose a gateway: only a mesh point does");
  const n = await getNodeRow(ctx.db, nodeId);
  if (!n) throw notFound("no such unit");
  if (n.job) throw new HttpError(409, "node_in_job", `this unit is in job #${n.job.id} (${n.job.kind}): no gateway choice until it is over`, { jobId: n.job.id });
  const summary = gw === "auto" ? `${nodeName(n)} chooses its mesh gateway by itself again` : `${nodeName(n)} uses mesh gateway ${gw} (until it restarts)`;
  try {
    const res = await nodeJson(ctx.agents, ctx.ring, ctx.db, n, { method: "POST", path: "/api/mesh/use", query: { gw }, body: "", timeoutMs: 10_000 }, ctx.log);
    await audit(ctx.db, { userId, action: "node.mesh-use", targetType: "node", targetId: nodeId, summary, details: { meshId: id, gw, ok: true }, ip: ip ?? null });
    void ctx.live?.pushNodes([nodeId]);
    return res && typeof res === "object" ? (res as J) : {};
  } catch (e) {
    await audit(ctx.db, { userId, action: "node.mesh-use", targetType: "node", targetId: nodeId, summary: `${summary} (failed: ${errText(e)})`,
      details: { meshId: id, gw, ok: false, error: e instanceof HttpError ? { code: e.code, message: e.message } : { message: errText(e) } }, ip: ip ?? null });
    throw e;
  }
}

/* ---------------------------------------------------------------- HaLow networks */

const numOr = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strOr = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** Global config → HaLow: each access point with its stations (as the server knows them), then each mesh. */
export async function halowNetworks(ctx: Ctx): Promise<HalowNetworkSummary[]> {
  const out: HalowNetworkSummary[] = [];
  const aps = await many<NodeRow>(ctx.db, `${NODE_SELECT} WHERE n.halow_mode = 'ap' ORDER BY lower(coalesce(n.name, n.hostname))`);
  for (const ap of aps) {
    const latest = await latestRow(ctx.db, "node", ap.id);
    const h = ((latest?.config?.["halow"] ?? {}) as J);
    const st = parseStatus(ap.last_status);
    const kids = await many<NodeRow>(ctx.db, `${NODE_SELECT} WHERE n.parent_id = $1 AND n.id <> $1 ORDER BY lower(coalesce(n.name, n.hostname))`, [ap.id]);
    out.push({
      kind: "ap", id: ap.id, name: nodeName(ap), ssid: strOr(h["ssid"]) ?? st?.halow.ssid ?? null, region: strOr(h["region"]),
      channel: numOr(h["channel"]) ?? st?.halow.channel ?? null, bw: numOr(h["bw"]) ?? st?.halow.bwMhz ?? null,
      units: [{ nodeId: ap.id, name: nodeName(ap), role: "ap", online: ap.online },
        ...kids.filter((k) => (k.link?.kind ?? "halow") === "halow").map((k) => ({ nodeId: k.id, name: nodeName(k), role: "station", online: k.online }))],
    });
  }
  const meshes = await many<MeshRow>(ctx.db, `${MESH_SELECT} ORDER BY lower(m.name)`);
  for (const m of meshes) {
    const doc = m.doc as unknown as MeshDoc;
    const units: HalowNetworkSummary["units"] = [];
    for (const mem of doc.members) {
      const n = await getNodeRow(ctx.db, mem.nodeId);
      units.push({ nodeId: mem.nodeId, name: n ? nodeName(n) : mem.nodeId, role: mem.role, online: !!n?.online });
    }
    out.push({ kind: "mesh", id: m.id, name: m.name, ssid: doc.ssid, region: doc.region, channel: doc.channel, bw: doc.bw, units });
  }
  return out;
}
