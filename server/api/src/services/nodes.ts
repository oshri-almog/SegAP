/* Nodes (HaLowRouter units): identity, rows and their API summary. */
import { createHash } from "node:crypto";
import type pg from "pg";
import { ownsPath, type JobKind, type JobState, type NodeLink, type NodeSummary, type PositionSource } from "@segap/shared";
import { exec, iso, many, one, tx, type Db, type Queryable } from "../db.js";
import { readUnitDetails } from "../halow.js";
import { manageOf, mgmtSummary } from "./manage.js";
import { DEFAULT_SETTINGS } from "./settings.js";

/** The shortest [REPORT_WINDOW_SQL]: 3 minutes. */
export const NODE_ONLINE_S = 180;

/**
 * SQL (an interval) for how long a report of a unit counts: the unit is online while something reported it
 * within it, and a phone reaches the unit (keeps its route, keeps phones that are not approved off it) while it
 * reported the unit within it. [NODE_ONLINE_S], or 3 telemetry intervals when that is longer: the interval set in
 * the server's settings (`telemetry.intervalS`), read from the settings table by the statement itself, so a
 * changed interval counts at once. Phones report once per interval, so a fixed 3 minutes would let an online
 * approved phone lose its unit to another phone between two of its reports, and show units offline between them.
 */
export const REPORT_WINDOW_SQL = `make_interval(secs => greatest(${NODE_ONLINE_S}, 3 * coalesce(
    (SELECT (s.value #>> '{telemetry,intervalS}')::float8 FROM settings s
      WHERE s.key = 'main' AND jsonb_typeof(s.value #> '{telemetry,intervalS}') = 'number'),
    ${DEFAULT_SETTINGS.telemetry.intervalS})))`;

export interface NodeRow {
  id: string;
  hostname: string;
  name: string | null;
  factory_mac: string | null;
  halow_mac: string | null;
  site_id: string | null;
  board: string | null;
  backend: string | null;
  fw: string | null;
  halow_mode: string | null;
  ip: string | null;
  parent_id: string | null;
  via_device_id: string | null;
  via_device_name: string | null;
  via_device_online: boolean | null;
  via_serial: string | null;
  manageable: boolean;
  first_seen_at: Date;
  last_seen_at: Date;
  last_status: unknown;
  last_status_at: Date | null;
  link: NodeLink | null;
  battery_pct: number | null;
  battery_v: number | null;
  temp_c: number | null;
  lat: number | null;
  lon: number | null;
  position_source: PositionSource | null;
  position_at: Date | null;
  /** The name of the device or unit the position is from (phone, host-fixed, shared). */
  position_from: string | null;
  /** The parts of its configuration the ESP32 device it is plugged into sets (`rc32[].owns`), or null. */
  owns: unknown;
  fixed_lat: number | null;
  fixed_lon: number | null;
  credentials_enc: string | null;
  /** A login saved on the unit for its next restart (apply=0), encrypted like credentials_enc. */
  pending_credentials_enc: string | null;
  config_rev: string | null;
  /** The unit's details from its last clients list (shared UnitDetails, HaLowRouter 1.8.1+), as stored. */
  details: unknown;
  online: boolean;
  /**
   * Whether the phone the unit is reached through is approved for it ([approvedSql]): it may receive the unit's
   * login, and the server reads and changes the unit through it.
   */
  via_approved: boolean | null;
  /** The capabilities the phone the unit is reached through sent in its hello (`node.sign`: it relays signed calls). */
  via_caps: string[] | null;
  /** That phone has a node_trust row an admin made (pairing goes only through such a phone). */
  via_admin_approved: boolean | null;
  /** Signed management (migration 013): sys.caps, the state as last read (services/manage.ts MgmtState), the sharing's hint. */
  caps: unknown;
  mgmt: unknown;
  mgmt_hint: number | null;
  /** The unit's management key, encrypted (never returned, logged or audited). */
  mgmt_key_enc: string | null;
  mgmt_kid: string | null;
  mgmt_paired_at: Date | null;
  /** The unit's own id of its saved configuration (GET /api/config `rev`, HaLowRouter 1.9). */
  unit_rev: string | null;
  restart_pending: boolean;
  /** A new address from a clients list, waiting for a signed check before it becomes `ip` (paired units). */
  ip_candidate: string | null;
  ip_candidate_via: string | null;
  /** The open change waiting for its confirm, else the latest one that ended within 15 minutes (services/manage.ts PendingRow), or null. */
  pending: unknown;
  /** The via unit the server reached the unit through last (a tunnel, services/routing.ts), and its name; null: directly. */
  relay_node_id: string | null;
  relay_name: string | null;
  /** The unit's own uplink gateway, as its clients sharing entry says (`gw`). */
  uplink_gw: string | null;
  /** The job the unit is in now (a running job, or one still settling), or null: `{ id, kind, state }`. */
  job: { id: string; kind: string; state: string } | null;
}

/**
 * SQL that is true when phone [deviceExpr] is approved for the node [nodeAlias] (a row alias of nodes): it may
 * receive the unit's stored admin login, and the server reads and changes the unit through it. Approved are a
 * phone with a node_trust row for the unit (the first phone that reached it, or one an admin approved), a phone
 * in the same site as such a phone, and a phone in the unit's site. A removed phone is never approved, and its
 * node_trust rows approve nobody (also not through its site). Units are identified by what phones report, so a
 * phone can claim any unit: the unit's secrets and changes go only through phones approved for it.
 */
export const approvedSql = (nodeAlias: string, deviceExpr: string) =>
  `EXISTS (SELECT 1 FROM devices ad
            WHERE ad.id = ${deviceExpr} AND ad.deleted_at IS NULL
              AND ((${nodeAlias}.site_id IS NOT NULL AND ad.site_id = ${nodeAlias}.site_id)
                   OR EXISTS (SELECT 1 FROM node_trust t JOIN devices td ON td.id = t.device_id AND td.deleted_at IS NULL
                               WHERE t.node_id = ${nodeAlias}.id
                                 AND (td.id = ad.id OR (td.site_id IS NOT NULL AND td.site_id = ad.site_id)))))`;

/**
 * SQL that is true when some phone that is not removed is approved for the node with id [idExpr] and site
 * [siteExpr] ([approvedSql]): a node_trust row of such a phone, or such a phone in the node's site.
 */
export const hasApprovedPhoneSql = (idExpr: string, siteExpr: string) =>
  `(EXISTS (SELECT 1 FROM node_trust t JOIN devices td ON td.id = t.device_id AND td.deleted_at IS NULL
             WHERE t.node_id = ${idExpr})
    OR EXISTS (SELECT 1 FROM devices sd WHERE ${siteExpr} IS NOT NULL AND sd.site_id = ${siteExpr} AND sd.deleted_at IS NULL))`;

/**
 * SQL that is true when phone [deviceExpr] may set the identity of node [m] (a row alias of nodes): its factory
 * MAC and HaLow MAC, which decide which node later reports and status polls belong to ([findOrCreateNode],
 * [sameUnit]). That is a phone approved for the node, or any phone while no phone is approved for it yet (the
 * one that reaches it first then is). A phone that is not approved could otherwise give a unit that has no
 * factory MAC a made-up one, after which the unit's own status no longer matches it.
 */
export const mayIdentifySql = (m: string, deviceExpr: string) =>
  `(${approvedSql(m, deviceExpr)} OR NOT ${hasApprovedPhoneSql(`${m}.id`, `${m}.site_id`)})`;

/**
 * Wraps an UPDATE of nodes that may set via_device_id ([update], without RETURNING): when no phone that is not
 * removed is approved for the node ([hasApprovedPhoneSql]), the phone it is reached through now becomes
 * approved: the first phone that reached it. A phone enrolled again is a new phone: once every phone approved
 * before was removed, the first one that reaches the unit is approved. Not when another node with the same HaLow
 * MAC has an approved phone: a phone can report a board with a unit's HaLow MAC and name and a factory MAC of its
 * own making, which makes a second node (a twin, [findOrCreateNode]); only an admin approves a phone for that one.
 * [returning]: the node's id, via_device_id, site_id and halow_mac columns as the UPDATE names them.
 * The statement returns one row, `n`: how many nodes the UPDATE changed (0 when its WHERE refused the report).
 * Run it in [withUnit], so that it decides on what every other report of the node committed before it.
 */
export const firstPhoneApproved = (update: string, returning = "id, via_device_id, site_id, halow_mac") =>
  `WITH u AS (${update} RETURNING ${returning}),
   approve AS (
     INSERT INTO node_trust (node_id, device_id)
     SELECT u.id, u.via_device_id FROM u
      WHERE u.via_device_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM devices vd WHERE vd.id = u.via_device_id AND vd.deleted_at IS NULL)
        AND NOT ${hasApprovedPhoneSql("u.id", "u.site_id")}
        AND NOT EXISTS (SELECT 1 FROM nodes tw WHERE tw.halow_mac = u.halow_mac AND tw.id <> u.id
                          AND ${hasApprovedPhoneSql("tw.id", "tw.site_id")})
     ON CONFLICT DO NOTHING)
   SELECT count(*)::int AS n FROM u`;

/**
 * An admin approves device [deviceId] for the unit (also a first-reach approval becomes the admin's: pairing goes only
 * through devices an admin approved). Once the unit's row is free, like a phone's report of it ([withUnit]): a report
 * waiting for the row then sees the approval, and the approval waits for a report that came first. Returns whether it
 * changed anything.
 */
export async function approveDevice(db: Db, nodeId: string, deviceId: string, userId: string): Promise<boolean> {
  return tx(db, async (c) => {
    await c.query("SELECT 1 FROM nodes WHERE id = $1 FOR NO KEY UPDATE", [nodeId]);
    return (await exec(c,
      `INSERT INTO node_trust (node_id, device_id, approved_by, source)
       SELECT $1, d.id, $3, 'admin' FROM devices d WHERE d.id = $2 AND d.deleted_at IS NULL
       ON CONFLICT (node_id, device_id) DO UPDATE SET source = 'admin', approved_by = coalesce(node_trust.approved_by, EXCLUDED.approved_by)
         WHERE node_trust.source <> 'admin'`, [nodeId, deviceId, userId])) > 0;
  });
}

/**
 * The advisory-lock keys of identity [k] (bigints, as text), in the one order every transaction takes them
 * (ascending): one per key [findOrCreateNode] matches on, the factory MAC, the HaLow MAC and the hostname
 * (case-insensitive).
 */
function identityLocks(k: NodeKey): string[] {
  const names = [k.factoryMac ? `fm:${k.factoryMac}` : null, k.halowMac ? `hm:${k.halowMac}` : null, `hn:${k.hostname.toLowerCase()}`];
  const keys = new Set(names.filter((x): x is string => !!x).map((x) => createHash("sha256").update(x).digest().readBigInt64BE(0)));
  return [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(String);
}

/**
 * Runs [fn] on the node for [k] in one transaction, which first waits for every other transaction on that
 * identity and then for the node's row, always in that order:
 * 1. transaction-scoped advisory locks on [k]'s identity keys ([identityLocks]), held until commit;
 * 2. the node: [id] when the caller knows it, else [findOrCreateNode] for phone [deviceId];
 * 3. the node's row (FOR NO KEY UPDATE).
 * Every report and polled status of a unit writes what it says about the unit in [fn] on [c]: the route, a
 * first-reach approval ([firstPhoneApproved]), the phone's reach ([RECORD_REACH_SQL]), MACs, hostname, status.
 * Two reports of a unit no node exists for yet then make one node (the second finds the first one's row, with
 * its route and approval), no factory MAC is written twice, and a statement that waits for the row decides on
 * what the report before it committed: in READ COMMITTED a statement that waits for a row re-checks only that
 * row's own columns, its subqueries (node_trust, node_reach, devices) keep the snapshot taken before it waited.
 * One transaction holds one node's locks, and takes the advisory locks before the row lock in a fixed order, so
 * two such transactions never wait for each other in a cycle; approving a phone (routes/nodes.ts) takes only
 * the row lock.
 */
export async function withUnit<T>(db: Db, k: NodeKey, deviceId: string, fn: (c: pg.PoolClient, id: string) => Promise<T>,
  id?: string): Promise<{ id: string; out: T }> {
  return tx(db, async (c) => {
    for (const key of identityLocks(k)) await c.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
    const nodeId = id ?? (await findOrCreateNode(c, k, deviceId));
    await c.query("SELECT 1 FROM nodes WHERE id = $1 FOR NO KEY UPDATE", [nodeId]);
    return { id: nodeId, out: await fn(c, nodeId) };
  });
}

/**
 * Of the nodes [nodeIds], those phone [deviceId] is not approved for while some phone is ([hasApprovedPhoneSql]).
 * What such a phone uploaded from its buffer (telemetry of hours ago) adds no samples for them: whether an
 * approved phone reached the unit back then is not known, and the samples feed coverage, best-AP choices and
 * the BASE-order recommendations.
 */
export async function unapprovedOf(db: Queryable, nodeIds: string[], deviceId: string): Promise<Set<string>> {
  if (!nodeIds.length) return new Set();
  const rows = await many<{ id: string }>(db,
    `SELECT n.id FROM nodes n WHERE n.id = ANY($1::uuid[])
        AND NOT ${approvedSql("n", "$2::uuid")} AND ${hasApprovedPhoneSql("n.id", "n.site_id")}`, [nodeIds, deviceId]);
  return new Set(rows.map((r) => r.id));
}

/**
 * Records that phone $2 reached node $1 $3 seconds ago (server time): node_reach keeps each phone's latest report
 * of each unit, whether or not that report gave it the unit's route ([routeRefusedSql]). Run in [withUnit] of the
 * node, like everything else a report writes about it.
 */
export const RECORD_REACH_SQL =
  `INSERT INTO node_reach (node_id, device_id, seen_at) VALUES ($1, $2, now() - make_interval(secs => $3::float8))
   ON CONFLICT (node_id, device_id) DO UPDATE SET seen_at = greatest(node_reach.seen_at, EXCLUDED.seen_at)`;

/**
 * SQL that is true when phone [deviceExpr], which reports the node [m] (a row alias of nodes: on its USB or in
 * its network's list), is refused the unit's route: it is not approved for the unit ([approvedSql]), and
 * another phone that is approved for it, online and not removed reaches it (reported it within
 * [REPORT_WINDOW_SQL]): the phone the unit is reached through now (via_seen_at) or any other one (node_reach).
 * What the refused phone reports about the unit is not used at all (ingest.ts). Used in an UPDATE of that row run
 * in [withUnit]: then it decides on the row, approvals and reach as every report of the unit that came first
 * left them.
 */
export const routeRefusedSql = (m: string, deviceExpr: string) =>
  `(NOT ${approvedSql(m, deviceExpr)}
    AND ((${m}.via_device_id IS DISTINCT FROM ${deviceExpr}
          AND ${m}.via_seen_at > now() - ${REPORT_WINDOW_SQL}
          AND EXISTS (SELECT 1 FROM devices hd WHERE hd.id = ${m}.via_device_id AND hd.online AND hd.deleted_at IS NULL)
          AND ${approvedSql(m, `${m}.via_device_id`)})
         OR EXISTS (SELECT 1 FROM node_reach r JOIN devices rd ON rd.id = r.device_id AND rd.online AND rd.deleted_at IS NULL
                     WHERE r.node_id = ${m}.id AND r.device_id IS DISTINCT FROM ${deviceExpr}
                       AND r.seen_at > now() - ${REPORT_WINDOW_SQL}
                       AND ${approvedSql(m, "r.device_id")})))`;

/**
 * SQL that is true when the phone node [m] (a row alias of nodes) is reached through now keeps the route
 * against phone [deviceExpr], which reports the unit: on its USB when [usbClaim], else in its network's list.
 * The current phone keeps it when it is another phone, online, not removed and still reaching the unit
 * (reported it within [REPORT_WINDOW_SQL]), and:
 * - it is approved for the unit ([approvedSql]) and [deviceExpr] is not ([routeRefusedSql] refuses that report
 *   altogether);
 * - or both are approved, or neither, the current phone has the unit on its USB and [deviceExpr] only lists it.
 * An approved phone always takes the route from one that is not; among equals a USB claim takes it.
 */
export const keepsRouteSql = (m: string, deviceExpr: string, usbClaim: boolean) =>
  `(${m}.via_device_id IS NOT NULL AND ${m}.via_device_id IS DISTINCT FROM ${deviceExpr}
    AND ${m}.via_seen_at > now() - ${REPORT_WINDOW_SQL}
    AND EXISTS (SELECT 1 FROM devices vd WHERE vd.id = ${m}.via_device_id AND vd.online AND vd.deleted_at IS NULL)
    AND CASE WHEN (${approvedSql(m, `${m}.via_device_id`)}) <> (${approvedSql(m, deviceExpr)}) THEN ${approvedSql(m, `${m}.via_device_id`)}
             ELSE ${usbClaim ? "false" : `${m}.via_serial IS NOT NULL`} END)`;

export const NODE_SELECT = `SELECT n.id, n.hostname, n.name, n.factory_mac, n.halow_mac, n.site_id, n.board, n.backend, n.fw,
  n.halow_mode, n.ip, n.parent_id, n.via_device_id, d.name AS via_device_name,
  (d.online AND d.deleted_at IS NULL) AS via_device_online, n.via_serial,
  n.manageable, n.first_seen_at, n.last_seen_at, n.last_status, n.last_status_at, n.link, n.battery_pct, n.battery_v,
  n.temp_c, ST_Y(n.position::geometry) AS lat, ST_X(n.position::geometry) AS lon, n.position_source, n.position_at,
  coalesce((SELECT pd.name FROM devices pd WHERE pd.id::text = n.position_from),
           (SELECT coalesce(pn.name, pn.hostname) FROM nodes pn WHERE pn.id::text = n.position_from)) AS position_from,
  (SELECT r->'owns' FROM jsonb_array_elements(CASE WHEN n.via_serial IS NOT NULL AND jsonb_typeof(d.last_tel->'rc32') = 'array'
                                                   THEN d.last_tel->'rc32' ELSE '[]'::jsonb END) r
    WHERE r->>'serial' = n.via_serial LIMIT 1) AS owns,
  ST_Y(n.fixed_position::geometry) AS fixed_lat, ST_X(n.fixed_position::geometry) AS fixed_lon, n.credentials_enc,
  n.pending_credentials_enc, n.config_rev, n.details, (n.last_seen_at > now() - ${REPORT_WINDOW_SQL}) AS online,
  ${approvedSql("n", "n.via_device_id")} AS via_approved, d.caps AS via_caps,
  EXISTS (SELECT 1 FROM node_trust t WHERE t.node_id = n.id AND t.device_id = n.via_device_id AND t.source = 'admin') AS via_admin_approved,
  n.caps, n.mgmt, n.mgmt_hint, n.mgmt_key_enc, n.mgmt_kid, n.mgmt_paired_at, n.unit_rev, n.restart_pending, n.ip_candidate, n.ip_candidate_via,
  (SELECT to_jsonb(p) || jsonb_build_object('username', pu.username) FROM node_config_pending p LEFT JOIN users pu ON pu.id = p.user_id
    WHERE p.node_id = n.id AND (p.finished_at IS NULL OR p.finished_at > now() - interval '15 minutes')
    ORDER BY p.finished_at IS NULL DESC, p.id DESC LIMIT 1) AS pending,
  n.relay_node_id, (SELECT coalesce(rn.name, rn.hostname) FROM nodes rn WHERE rn.id = n.relay_node_id) AS relay_name, n.uplink_gw,
  (SELECT jsonb_build_object('id', j.id::text, 'kind', j.kind, 'state', j.state) FROM node_job_units ju JOIN node_jobs j ON j.id = ju.job_id
    WHERE ju.node_id = n.id AND (j.state = 'running' OR NOT j.settled) ORDER BY j.id DESC LIMIT 1) AS job
  FROM nodes n LEFT JOIN devices d ON d.id = n.via_device_id`;

/** Who else sets parts of unit [r]'s configuration: the ESP32 device it is plugged into, and which (null: nobody). */
export function ownerOf(r: Pick<NodeRow, "owns" | "via_device_id" | "via_device_name">): { deviceId: string; deviceName: string; parts: string[] } | null {
  const parts = Array.isArray(r.owns) ? r.owns.filter((x): x is string => typeof x === "string" && x !== "") : [];
  return parts.length && r.via_device_id ? { deviceId: r.via_device_id, deviceName: r.via_device_name ?? "?", parts } : null;
}

/** Why [paths] of unit [r]'s configuration can't be changed from here (null: they can). */
export function ownedProblem(r: Parameters<typeof ownerOf>[0], paths: readonly string[]): string | null {
  const o = ownerOf(r);
  const mine = o ? paths.filter((p) => ownsPath(o.parts, p)) : [];
  return mine.length ? `set by ${o!.deviceName}: change the network there (${mine.join(", ")})` : null;
}

export function toNodeSummary(r: NodeRow): NodeSummary {
  const usbAttached = !!r.via_serial && !!r.via_device_online;
  const manage = manageOf(r);
  return {
    id: r.id,
    name: r.name ?? r.hostname,
    factoryMac: r.factory_mac,
    halowMac: r.halow_mac,
    board: r.board,
    backend: r.backend,
    fw: r.fw,
    halowMode: r.halow_mode,
    siteId: r.site_id,
    online: r.online,
    lastSeenAt: iso(r.last_seen_at),
    via: r.via_device_id
      ? { deviceId: r.via_device_id, deviceName: r.via_device_name ?? "?", serial: r.via_serial, approved: !!r.via_approved,
          adminApproved: !!r.via_admin_approved, signs: (r.via_caps ?? []).includes("node.sign"), usbPair: (r.via_caps ?? []).includes("usb.pair"),
          blob: (r.via_caps ?? []).includes("node.blob") }
      : null,
    usbAttached,
    manageable: manage.path !== null,
    parentId: r.parent_id,
    ip: r.ip,
    link: r.link,
    battery: r.battery_pct != null || r.battery_v != null ? { pct: r.battery_pct, voltage: r.battery_v } : null,
    temperatureC: r.temp_c,
    position: r.lat != null && r.lon != null && r.position_source
      ? { lat: r.lat, lon: r.lon, source: r.position_source, at: iso(r.position_at)!, from: r.position_from }
      : null,
    fixedPosition: r.fixed_lat != null && r.fixed_lon != null ? { lat: r.fixed_lat, lon: r.fixed_lon } : null,
    details: readUnitDetails(r.details),
    owns: ownerOf(r),
    manage,
    mgmt: mgmtSummary(r),
    relay: r.relay_node_id ? { nodeId: r.relay_node_id, name: r.relay_name ?? "?" } : null,
    job: r.job ? { id: r.job.id, kind: r.job.kind as JobKind, state: r.job.state as JobState } : null,
  };
}

export const getNodeRow = (db: Queryable, id: string) => one<NodeRow>(db, `${NODE_SELECT} WHERE n.id = $1`, [id]);

export async function nodeSummary(db: Queryable, id: string): Promise<NodeSummary | null> {
  const r = await getNodeRow(db, id);
  return r ? toNodeSummary(r) : null;
}

export async function listNodes(db: Queryable, f: { siteId?: string; deviceId?: string } = {}): Promise<NodeSummary[]> {
  const where: string[] = [];
  const p: unknown[] = [];
  if (f.siteId) { p.push(f.siteId); where.push(`n.site_id = $${p.length}`); }
  if (f.deviceId) { p.push(f.deviceId); where.push(`n.via_device_id = $${p.length}`); }
  const rows = await many<NodeRow>(db, `${NODE_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY lower(coalesce(n.name, n.hostname))`, p);
  return rows.map(toNodeSummary);
}

export interface NodeKey {
  factoryMac?: string | null;
  halowMac?: string | null;
  hostname: string;
}

/**
 * ORDER BY items for nodes [m] that match one HaLow MAC ([findOrCreateNode]): the one phone [deviceExpr] is
 * approved for, then one some phone is approved for, then the most recently seen.
 */
const preferApproved = (m: string, deviceExpr: string) =>
  `${approvedSql(m, deviceExpr)} DESC, ${hasApprovedPhoneSql(`${m}.id`, `${m}.site_id`)} DESC, ${m}.last_seen_at DESC`;

/**
 * The node for [k], created when new. Matching order: factory MAC; then a node without a factory MAC by HaLow
 * MAC, then by hostname (case-insensitive). A hostname matches only a node whose HaLow MAC is compatible
 * (unknown on either side, or equal): two units with one name on different networks stay two nodes. A node
 * first seen only by hostname gets its factory MAC once a status of its own is accepted (ingest.ts writes it,
 * and only from a phone that may set it, [mayIdentifySql]): finding a node changes nothing of it, as the report
 * that names it may still be refused.
 * Several nodes can have one HaLow MAC: a phone can report a board with a unit's HaLow MAC and name and a factory
 * MAC of its own making (a twin). Of those, a HaLow MAC finds first the node phone [deviceId] is approved for,
 * then one that some phone (not removed) is approved for, then the most recently seen: the reports of an approved
 * phone keep landing on the unit it is approved for, however recent the twin's reports are.
 * Call it in [withUnit]: two reports of a new unit at once would make two nodes.
 */
export async function findOrCreateNode(db: Queryable, k: NodeKey, deviceId: string | null = null): Promise<string> {
  const halowMac = k.halowMac ?? null;
  if (k.factoryMac) {
    const hit = await one<{ id: string }>(db, "SELECT id FROM nodes WHERE factory_mac = $1", [k.factoryMac]);
    if (hit) return hit.id;
    const adopt = await one<{ id: string }>(db,
      `SELECT n.id FROM nodes n WHERE n.factory_mac IS NULL
          AND (($1::text IS NOT NULL AND n.halow_mac = $1)
               OR (lower(n.hostname) = lower($2) AND (n.halow_mac IS NULL OR $1::text IS NULL OR n.halow_mac = $1)))
        ORDER BY (n.halow_mac = $1) DESC NULLS LAST, ${preferApproved("n", "$3::uuid")} LIMIT 1`, [halowMac, k.hostname, deviceId]);
    if (adopt) return adopt.id;
    const ins = await one<{ id: string }>(db,
      "INSERT INTO nodes (hostname, factory_mac, halow_mac) VALUES ($1, $2, $3) RETURNING id", [k.hostname, k.factoryMac, halowMac]);
    return ins!.id;
  }
  if (halowMac) {
    const hit = await one<{ id: string }>(db,
      `SELECT n.id FROM nodes n WHERE n.halow_mac = $1 ORDER BY ${preferApproved("n", "$2::uuid")} LIMIT 1`, [halowMac, deviceId]);
    if (hit) return hit.id;
  }
  const byName = await one<{ id: string }>(db,
    `SELECT id FROM nodes WHERE lower(hostname) = lower($1) AND (halow_mac IS NULL OR $2::text IS NULL OR halow_mac = $2)
      ORDER BY last_seen_at DESC LIMIT 1`, [k.hostname, halowMac]);
  if (byName) return byName.id;
  const ins = await one<{ id: string }>(db,
    "INSERT INTO nodes (hostname, halow_mac) VALUES ($1, $2) RETURNING id", [k.hostname, halowMac]);
  return ins!.id;
}

/**
 * Whether a board's own /api/status ([st]) is from the unit stored as [row]: the same hostname
 * (case-insensitive) and, when both sides know it, the same factory MAC; without a factory MAC on either side,
 * HaLow MACs that are not different. An address can be handed to another unit, so a poll by IP checks this.
 */
export function sameUnit(row: { hostname: string; factory_mac: string | null; halow_mac: string | null },
  st: { hostname: string | null; factoryMac: string | null; halow: { mac: string | null } }): boolean {
  if (!st.hostname || st.hostname.toLowerCase() !== row.hostname.toLowerCase()) return false;
  if (row.factory_mac && st.factoryMac) return row.factory_mac === st.factoryMac;
  return !row.halow_mac || !st.halow.mac || row.halow_mac === st.halow.mac;
}

/** A position that moves with the unit (all but a typed one) counts for a sample taken at most this long before or after it. */
export const POSITION_FRESH_S = 600;

/**
 * SQL for where node [nodeExpr] was at the sample time [timeExpr] (both SQL expressions): its GPS position or that of the
 * device it is on when taken within [POSITION_FRESH_S] of that time, else its fixed position, else NULL.
 */
export const samplePositionSql = (nodeExpr: string, timeExpr: string) =>
  `(SELECT CASE WHEN p.position_source IN ('gps', 'phone', 'host-fixed', 'shared') AND p.position_at IS NOT NULL
                     AND abs(extract(epoch FROM p.position_at - ${timeExpr}::timestamptz)) <= ${POSITION_FRESH_S}
                THEN p.position ELSE p.fixed_position END
      FROM nodes p WHERE p.id = ${nodeExpr})`;

/** The phone and target a node can be reached through for node.http, or null. */
export function nodeRoute(r: NodeRow): { deviceId: string; target: { serial: string } | { ip: string } } | null {
  if (!r.via_device_id || !r.via_device_online) return null;
  if (r.via_serial) return { deviceId: r.via_device_id, target: { serial: r.via_serial } };
  if (r.ip) return { deviceId: r.via_device_id, target: { ip: r.ip } };
  return null;
}

export async function nodesOfDevice(db: Queryable, deviceId: string) {
  return many<NodeRow>(db, `${NODE_SELECT} WHERE n.via_device_id = $1`, [deviceId]);
}
