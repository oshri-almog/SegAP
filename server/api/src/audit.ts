/* The audit log: every state-changing action, who did it and when. */
import type { AuditEntry } from "@segap/shared";
import { iso, many, one, type Queryable } from "./db.js";

export interface AuditInput {
  userId: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  summary: string;
  details?: unknown;
  ip?: string | null;
}

type Listener = (e: AuditEntry) => void;
const listeners = new Set<Listener>();
export const onAudit = (l: Listener) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

interface AuditRow {
  id: number | string;
  at: Date;
  user_id: string | null;
  username: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  summary: string;
  details: unknown;
}

export const toAuditEntry = (r: AuditRow): AuditEntry => ({
  id: String(r.id),
  at: iso(r.at)!,
  user: r.user_id ? { id: r.user_id, username: r.username ?? "?" } : null,
  action: r.action,
  targetType: r.target_type,
  targetId: r.target_id,
  summary: r.summary,
  details: r.details ?? null,
});

export async function audit(db: Queryable, a: AuditInput): Promise<void> {
  const row = await one<AuditRow>(db,
    `WITH ins AS (
       INSERT INTO audit_log (user_id, action, target_type, target_id, summary, details, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *)
     SELECT ins.*, u.username FROM ins LEFT JOIN users u ON u.id = ins.user_id`,
    [a.userId, a.action, a.targetType ?? null, a.targetId ?? null, a.summary.slice(0, 500),
      a.details === undefined ? null : JSON.stringify(a.details), a.ip ?? null]);
  if (row) for (const l of listeners) l(toAuditEntry(row));
}

export async function listAudit(db: Queryable, f: { limit: number; before?: string; userId?: string; targetType?: string; targetId?: string }) {
  const where: string[] = [];
  const p: unknown[] = [];
  if (f.before) { p.push(f.before); where.push(`a.id < $${p.length}`); }
  if (f.userId) { p.push(f.userId); where.push(`a.user_id = $${p.length}`); }
  if (f.targetType) { p.push(f.targetType); where.push(`a.target_type = $${p.length}`); }
  if (f.targetId) { p.push(f.targetId); where.push(`a.target_id = $${p.length}`); }
  p.push(f.limit);
  const rows = await many<AuditRow>(db,
    `SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY a.id DESC LIMIT $${p.length}`, p);
  return rows.map(toAuditEntry);
}
