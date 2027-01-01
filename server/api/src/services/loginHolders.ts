/* Which devices were given which unit's login (node_login_holders): what a removed device still knows. */
import { exec, iso, many, type Queryable } from "../db.js";
import type { DeviceRemoval } from "@segap/shared";

/** click: an admin gave it; marked: the device gets logins; approved: for this unit; prepared: a new login set while the unit was on its USB. */
export type GivenHow = "click" | "marked" | "approved" | "prepared";

export async function loginGiven(db: Queryable, nodeId: string, deviceId: string, how: GivenHow): Promise<void> {
  await exec(db, `INSERT INTO node_login_holders (node_id, device_id, how) VALUES ($1, $2, $3)
    ON CONFLICT (node_id, device_id) DO UPDATE SET given_at = now(), how = EXCLUDED.how, renewed_at = NULL`, [nodeId, deviceId, how]);
}

/** The unit has a new login: what the devices were given before is worth nothing now. */
export async function loginRenewed(db: Queryable, nodeId: string): Promise<void> {
  await exec(db, "UPDATE node_login_holders SET renewed_at = now() WHERE node_id = $1 AND renewed_at IS NULL", [nodeId]);
}

/** The units whose login device [deviceId] knows: given to it, or on its USB now (it may have had the login before the server kept this list). */
export async function loginsHeldBy(db: Queryable, deviceId: string): Promise<DeviceRemoval["logins"]> {
  const rows = await many<{ id: string; name: string; paired: boolean; given_at: Date | null }>(db,
    `SELECT n.id, coalesce(n.name, n.hostname) AS name, n.mgmt_key_enc IS NOT NULL AS paired, h.given_at
       FROM nodes n LEFT JOIN node_login_holders h ON h.node_id = n.id AND h.device_id = $1 AND h.renewed_at IS NULL
      WHERE h.node_id IS NOT NULL OR (n.via_device_id = $1 AND n.via_serial IS NOT NULL AND n.credentials_enc IS NOT NULL)
      ORDER BY lower(coalesce(n.name, n.hostname))`, [deviceId]);
  return rows.map((r) => ({ nodeId: r.id, name: r.name, paired: r.paired, givenAt: iso(r.given_at) }));
}
