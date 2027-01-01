/* Which devices were given which unit's login (node_login_holders): what a removed device still knows. */
import { exec, iso, many, type Queryable } from "../db.js";
import type { DeviceRemoval, LoginHolder } from "@segap/shared";

/**
 * click: an admin gave it; marked: the device gets logins; approved: for this unit; prepared: a new login set while the
 * unit was on its USB; used: the server's own calls to the unit went through it with the login.
 */
export type GivenHow = "click" | "marked" | "approved" | "prepared" | "used";

/** By unit: the devices [loginUsed] has written down, so that it does so once and not at every call. */
const used = new Map<string, Set<string>>();

export async function loginGiven(db: Queryable, nodeId: string, deviceId: string, how: GivenHow): Promise<void> {
  await exec(db, `INSERT INTO node_login_holders (node_id, device_id, how) VALUES ($1, $2, $3)
    ON CONFLICT (node_id, device_id) DO UPDATE SET given_at = now(), how = EXCLUDED.how, renewed_at = NULL`, [nodeId, deviceId, how]);
}

/** A call with the unit's login is about to go through the device. */
export async function loginUsed(db: Queryable, nodeId: string, deviceId: string): Promise<void> {
  if (used.get(nodeId)?.has(deviceId)) return;
  await exec(db, `INSERT INTO node_login_holders (node_id, device_id, how) VALUES ($1, $2, 'used')
    ON CONFLICT (node_id, device_id) DO UPDATE SET given_at = now(), how = 'used', renewed_at = NULL WHERE node_login_holders.renewed_at IS NOT NULL`, [nodeId, deviceId]);
  used.set(nodeId, (used.get(nodeId) ?? new Set()).add(deviceId));
}

/** The unit has a new login: what the devices were given before is worth nothing now. */
export async function loginRenewed(db: Queryable, nodeId: string): Promise<void> {
  await exec(db, "UPDATE node_login_holders SET renewed_at = now() WHERE node_id = $1 AND renewed_at IS NULL", [nodeId]);
  used.delete(nodeId);
}

/** Who was given unit [nodeId]'s login, the latest first (GET /nodes/:id, admins). */
export async function holdersOf(db: Queryable, nodeId: string): Promise<LoginHolder[]> {
  const rows = await many<{ id: string; name: string; removed: boolean; how: GivenHow; given_at: Date; renewed_at: Date | null }>(db,
    `SELECT d.id, d.name, d.deleted_at IS NOT NULL AS removed, h.how, h.given_at, h.renewed_at
       FROM node_login_holders h JOIN devices d ON d.id = h.device_id WHERE h.node_id = $1 ORDER BY h.given_at DESC`, [nodeId]);
  return rows.map((r) => ({ deviceId: r.id, deviceName: r.name, removed: r.removed, how: r.how, since: iso(r.given_at)!, renewedAt: iso(r.renewed_at) }));
}

/** The units whose login device [deviceId] knows: given to it, used through it, or on its USB now (it may have had the login before the server kept this list). */
export async function loginsHeldBy(db: Queryable, deviceId: string): Promise<DeviceRemoval["logins"]> {
  const rows = await many<{ id: string; name: string; paired: boolean; given_at: Date | null }>(db,
    `SELECT n.id, coalesce(n.name, n.hostname) AS name, n.mgmt_key_enc IS NOT NULL AS paired, h.given_at
       FROM nodes n LEFT JOIN node_login_holders h ON h.node_id = n.id AND h.device_id = $1 AND h.renewed_at IS NULL
      WHERE h.node_id IS NOT NULL OR (n.via_device_id = $1 AND n.via_serial IS NOT NULL AND n.credentials_enc IS NOT NULL)
      ORDER BY lower(coalesce(n.name, n.hostname))`, [deviceId]);
  return rows.map((r) => ({ nodeId: r.id, name: r.name, paired: r.paired, givenAt: iso(r.given_at) }));
}
