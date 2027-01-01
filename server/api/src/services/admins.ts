/*
 * The first admin and a lost admin password: what the setup page does, and what someone at the server itself may do
 * without logging in (tools/mgmtctl.ts: docker compose exec, or the package's segap-mgmt command and USB console).
 */
import { audit, type AuditInput } from "../audit.js";
import { hashPassword, type UserRow } from "../auth.js";
import { exec, one, tx, type Db, type Queryable } from "../db.js";

/** Where a change came from, for its audit entry. */
export type Origin = Pick<AuditInput, "details" | "ip">;

/** Creates the first user, an admin; null when there is a user already (also one made at the same moment). */
export async function createFirstAdmin(db: Db, b: { username: string; displayName: string; password: string }, by: Origin): Promise<UserRow | null> {
  const hash = await hashPassword(b.password);
  return tx(db, async (c) => {
    await c.query("LOCK TABLE users IN EXCLUSIVE MODE");
    const n = await one<{ n: number }>(c, "SELECT count(*)::int AS n FROM users");
    if ((n?.n ?? 0) > 0) return null;
    const u = await one<UserRow>(c,
      `INSERT INTO users (username, display_name, password_hash, role) VALUES ($1, $2, $3, 'admin') RETURNING *`,
      [b.username, b.displayName, hash]);
    await audit(c, { userId: u!.id, action: "setup", targetType: "user", targetId: u!.id, summary: `first admin ${b.username}`, ...by });
    return u!;
  });
}

/** Users and whether an admin can log in. */
export const countUsers = (db: Queryable) => one<{ users: number; admins: number }>(db,
  "SELECT count(*)::int AS users, count(*) FILTER (WHERE role = 'admin' AND NOT disabled)::int AS admins FROM users");

/**
 * Gives the admin [username] (upper or lower case) a new password and ends all of their sessions, as PATCH /users/:id
 * does for another admin. A disabled admin stays disabled. Returns why not as a string: "unknown", or "role" for a user
 * who is no admin (their password is an admin's business, on the page). A running server closes the live pages of the
 * ended sessions at its next check (live.ts LIVE_RECHECK_MS).
 */
export async function resetAdminPassword(db: Db, username: string, password: string, by: Origin): Promise<UserRow | "unknown" | "role"> {
  const hash = await hashPassword(password);
  return tx(db, async (c) => {
    // the same lock, first, as every other change of users (routes/admin.ts lockUsers)
    await c.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
    const cur = await one<UserRow>(c, "SELECT * FROM users WHERE lower(username) = lower($1) FOR UPDATE", [username]);
    if (!cur) return "unknown";
    if (cur.role !== "admin") return "role";
    const u = await one<UserRow>(c, "UPDATE users SET password_hash = $2, password_changed_at = now() WHERE id = $1 RETURNING *", [cur.id, hash]);
    await exec(c, "DELETE FROM sessions WHERE user_id = $1", [cur.id]);
    await audit(c, { userId: null, action: "user.update", targetType: "user", targetId: cur.id, summary: `${cur.username}: password reset`, ...by });
    return u!;
  });
}
