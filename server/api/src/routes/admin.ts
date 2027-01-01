/* Users, sites, enrollment codes, the audit log and server settings. */
import type { FastifyInstance } from "fastify";
import {
  ENROLLMENT_HOURS, enrollmentCreateSchema, retentionProblem, settingsSchema, siteCreateSchema, sitePatchSchema, userCreateSchema, userPatchSchema,
  type Enrollment, type EnrollmentCreated, type EnrollmentKind, type Site,
} from "@segap/shared";
import { z } from "zod";
import { audit, listAudit } from "../audit.js";
import { hashPassword, requireRole, toUser, type UserRow } from "../auth.js";
import type { Ctx } from "../context.js";
import { canonicalJson, newEnrollmentCode, normalizeCode, sha256 } from "../crypto.js";
import { exec, iso, many, one, tx, type Queryable } from "../db.js";
import { badRequest, conflict, idParam, notFound, parse } from "../http.js";
import { enrollmentPasswords } from "../services/linuxusers.js";
import { getSettings, saveSettings } from "../services/settings.js";
import { resyncAfterSiteRemoved } from "../services/configsets.js";

interface EnrollRow {
  id: string;
  kind: EnrollmentKind;
  name: string | null;
  site_id: string | null;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
  device_id: string | null;
  created_by_name: string | null;
}
const toEnrollment = (r: EnrollRow): Enrollment => ({
  id: r.id, kind: r.kind, name: r.name, siteId: r.site_id, createdAt: iso(r.created_at)!, expiresAt: iso(r.expires_at)!,
  usedAt: iso(r.used_at), deviceId: r.device_id, createdBy: r.created_by_name,
});

/**
 * Serialises user changes (PATCH, DELETE): SHARE ROW EXCLUSIVE conflicts with itself and with row writes, so
 * the "another active admin" count runs after any concurrent change committed. Taken first in every such
 * transaction, before any row lock: a transaction that held a users row and then waited for this lock while
 * another held it and waited for the row would deadlock.
 */
const lockUsers = (c: Queryable) => c.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");

export function adminRoutes(app: FastifyInstance, ctx: Ctx) {
  /* ---------------------------------------------------------------- users */
  app.get("/api/v1/users", async (req) => {
    requireRole(req, "admin");
    const rows = await many<UserRow>(ctx.db, "SELECT * FROM users ORDER BY lower(username)");
    return { users: rows.map(toUser) };
  });

  app.post("/api/v1/users", async (req) => {
    const me = requireRole(req, "admin");
    const b = parse(userCreateSchema, req.body);
    const exists = await one(ctx.db, "SELECT 1 FROM users WHERE lower(username) = lower($1)", [b.username]);
    if (exists) throw conflict("that username is taken");
    const u = await one<UserRow>(ctx.db,
      "INSERT INTO users (username, display_name, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING *",
      [b.username, b.displayName, await hashPassword(b.password), b.role]);
    await audit(ctx.db, { userId: me.id, action: "user.create", targetType: "user", targetId: u!.id, summary: `created ${b.username} (${b.role})`, ip: req.ip });
    return { user: toUser(u!) };
  });

  app.patch("/api/v1/users/:id", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const b = parse(userPatchSchema, req.body);
    const hash = b.password ? await hashPassword(b.password) : null;
    const user = await tx(ctx.db, async (c) => {
      // user changes run one at a time, so the count below sees the other one's result (two admins disabling
      // each other at once must not leave none); always and first, before the row lock (see lockUsers)
      await lockUsers(c);
      const cur = await one<UserRow>(c, "SELECT * FROM users WHERE id = $1 FOR UPDATE", [id]);
      if (!cur) throw notFound();
      const losesAdmin = cur.role === "admin" && ((b.role && b.role !== "admin") || b.disabled === true);
      if (losesAdmin) {
        const admins = await one<{ n: number }>(c, "SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND NOT disabled AND id <> $1", [id]);
        if ((admins?.n ?? 0) === 0) throw badRequest("there must be at least one active admin");
      }
      const u = await one<UserRow>(c,
        `UPDATE users SET display_name = coalesce($2, display_name), role = coalesce($3, role), disabled = coalesce($4, disabled),
                password_hash = coalesce($5, password_hash),
                password_changed_at = CASE WHEN $5::text IS NULL THEN password_changed_at ELSE now() END
          WHERE id = $1 RETURNING *`,
        [id, b.displayName ?? null, b.role ?? null, b.disabled ?? null, hash]);
      if (b.disabled || b.password) await exec(c, "DELETE FROM sessions WHERE user_id = $1", [id]);
      const what = Object.keys(b).map((k) => (k === "password" ? "password reset" : k)).join(", ");
      await audit(c, { userId: me.id, action: "user.update", targetType: "user", targetId: id, summary: `${cur.username}: ${what}`,
        details: { role: b.role, disabled: b.disabled }, ip: req.ip });
      return u!;
    });
    // their sessions ended above: so do their open live sockets; otherwise a new role applies to them at once
    if (b.disabled || b.password) ctx.live.closeUser(id);
    else ctx.live.updateUser(user);
    return { user: toUser(user) };
  });

  app.delete("/api/v1/users/:id", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    if (id === me.id) throw badRequest("you cannot delete yourself");
    await tx(ctx.db, async (c) => {
      await lockUsers(c);
      const cur = await one<UserRow>(c, "SELECT * FROM users WHERE id = $1 FOR UPDATE", [id]);
      if (!cur) throw notFound();
      if (cur.role === "admin") {
        const admins = await one<{ n: number }>(c, "SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND NOT disabled AND id <> $1", [id]);
        if ((admins?.n ?? 0) === 0) throw badRequest("there must be at least one active admin");
      }
      await exec(c, "DELETE FROM users WHERE id = $1", [id]);
      await audit(c, { userId: me.id, action: "user.delete", targetType: "user", targetId: id, summary: `deleted ${cur.username}`, ip: req.ip });
    });
    ctx.live.closeUser(id);
    return {};
  });

  /* ---------------------------------------------------------------- sites */
  const siteRows = () => many<{ id: string; name: string; notes: string; device_count: number; node_count: number; config_set_id: string | null }>(ctx.db,
    `SELECT s.id, s.name, s.notes, s.config_set_id,
            (SELECT count(*)::int FROM devices d WHERE d.site_id = s.id AND d.deleted_at IS NULL) AS device_count,
            (SELECT count(*)::int FROM nodes n WHERE n.site_id = s.id) AS node_count
       FROM sites s ORDER BY lower(s.name)`);
  const toSite = (r: { id: string; name: string; notes: string; device_count: number; node_count: number; config_set_id?: string | null }): Site =>
    ({ id: r.id, name: r.name, notes: r.notes, deviceCount: r.device_count, nodeCount: r.node_count, configSetId: r.config_set_id ?? null });

  app.get("/api/v1/sites", async (req) => {
    requireRole(req, "viewer");
    return { sites: (await siteRows()).map(toSite) };
  });

  app.post("/api/v1/sites", async (req) => {
    const me = requireRole(req, "admin");
    const b = parse(siteCreateSchema, req.body);
    const r = await one<{ id: string }>(ctx.db, "INSERT INTO sites (name, notes) VALUES ($1, $2) RETURNING id", [b.name, b.notes ?? ""]);
    await audit(ctx.db, { userId: me.id, action: "site.create", targetType: "site", targetId: r!.id, summary: `created site ${b.name}`, ip: req.ip });
    return { site: toSite((await siteRows()).find((s) => s.id === r!.id)!) };
  });

  app.patch("/api/v1/sites/:id", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const b = parse(sitePatchSchema, req.body);
    const n = await exec(ctx.db, "UPDATE sites SET name = coalesce($2, name), notes = coalesce($3, notes) WHERE id = $1", [id, b.name ?? null, b.notes ?? null]);
    if (!n) throw notFound();
    await audit(ctx.db, { userId: me.id, action: "site.update", targetType: "site", targetId: id, summary: `updated site ${b.name ?? ""}`.trim(), ip: req.ip });
    return { site: toSite((await siteRows()).find((s) => s.id === id)!) };
  });

  app.delete("/api/v1/sites/:id", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    // its devices and units that followed its config set follow the default one afterwards
    const members = await many<{ id: string; kind: "device" | "unit" }>(ctx.db,
      `SELECT id, 'device' AS kind FROM devices WHERE site_id = $1 AND deleted_at IS NULL UNION ALL SELECT id, 'unit' AS kind FROM nodes WHERE site_id = $1`, [id]);
    const n = await exec(ctx.db, "DELETE FROM sites WHERE id = $1", [id]);
    if (!n) throw notFound();
    await audit(ctx.db, { userId: me.id, action: "site.delete", targetType: "site", targetId: id, summary: "deleted a site", ip: req.ip });
    void resyncAfterSiteRemoved(ctx, members, me.id).catch((err: unknown) => ctx.log.warn({ err }, "config sets after a site was removed"));
    return {};
  });

  /* ---------------------------------------------------------------- enrollment */
  const enrollSelect = `SELECT e.*, u.username AS created_by_name FROM enrollments e LEFT JOIN users u ON u.id = e.created_by`;

  app.get("/api/v1/enrollments", async (req) => {
    requireRole(req, "admin");
    const rows = await many<EnrollRow>(ctx.db, `${enrollSelect} ORDER BY e.created_at DESC LIMIT 200`);
    return { enrollments: rows.map(toEnrollment) };
  });

  app.post("/api/v1/enrollments", async (req, reply) => {
    const me = requireRole(req, "admin");
    // the code, and passwords generated for a Linux board, are in this answer only
    void reply.header("cache-control", "no-store");
    const b = parse(enrollmentCreateSchema, req.body);
    const kind = b.kind ?? "device";
    const hours = b.hours ?? ENROLLMENT_HOURS[kind].default;
    const code = newEnrollmentCode();
    const linux = await enrollmentPasswords(ctx, b.linuxUsers);
    const r = await one<{ id: string }>(ctx.db,
      `INSERT INTO enrollments (code_hash, name, site_id, created_by, expires_at, kind, linux_users)
       VALUES ($1, $2, $3, $4, now() + make_interval(hours => $5), $6, $7) RETURNING id`,
      [sha256(normalizeCode(code)), b.name ?? null, b.siteId ?? null, me.id, hours, kind, linux.stored ? JSON.stringify(linux.stored) : null]);
    const row = await one<EnrollRow>(ctx.db, `${enrollSelect} WHERE e.id = $1`, [r!.id]);
    await audit(ctx.db, { userId: me.id, action: "enrollment.create", targetType: "enrollment", targetId: r!.id,
      summary: `${kind === "router" ? "router " : ""}enrollment code${b.name ? ` for ${b.name}` : ""}, valid ${hours} h`,
      details: { kind, hours, ...(linux.stored ? { linuxUsers: linux.kinds } : {}) }, ip: req.ip });
    // router codes: public enrollment (Tailscale Funnel) opens now in mode "auto"; the public URL once it is published
    const pe = kind === "router" && ctx.tailscale ? await ctx.tailscale.routerCodeCreated().catch(() => null) : null;
    const publicEnrollUrl = pe?.publicUrl ?? null;
    const link = `segap://mgmt/enroll?u=${encodeURIComponent(ctx.cfg.publicUrl)}&c=${encodeURIComponent(code)}`
      + (publicEnrollUrl ? `&p=${encodeURIComponent(publicEnrollUrl)}` : "");
    const out: EnrollmentCreated = { enrollment: toEnrollment(row!), code, link, serverUrl: ctx.cfg.publicUrl, publicEnrollUrl,
      publicEnroll: pe ? { mode: pe.mode, state: pe.state, error: pe.error } : null,
      ...(linux.stored ? { linuxPasswords: linux.generated } : {}) };
    return out;
  });

  app.delete("/api/v1/enrollments/:id", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const gone = await one<{ kind: EnrollmentKind }>(ctx.db, "DELETE FROM enrollments WHERE id = $1 RETURNING kind", [id]);
    if (!gone) throw notFound();
    await audit(ctx.db, { userId: me.id, action: "enrollment.delete", targetType: "enrollment", targetId: id,
      summary: `deleted ${gone.kind === "router" ? "a router" : "an"} enrollment code`, details: { kind: gone.kind }, ip: req.ip });
    // the last open router code gone: public enrollment closes now in mode "auto"
    if (gone.kind === "router") void ctx.tailscale?.kickFunnel();
    return {};
  });

  /* ---------------------------------------------------------------- audit */
  const auditQuery = z.object({
    limit: z.coerce.number().int().min(1).max(500).default(100),
    before: z.string().regex(/^\d+$/).optional(),
    userId: z.string().uuid().optional(),
    targetType: z.string().max(40).optional(),
    targetId: z.string().max(80).optional(),
  });
  app.get("/api/v1/audit", async (req) => {
    requireRole(req, "admin");
    const q = parse(auditQuery, req.query);
    return { entries: await listAudit(ctx.db, q) };
  });

  /* ---------------------------------------------------------------- settings */
  app.get("/api/v1/settings", async (req) => {
    requireRole(req, "admin");
    return getSettings(ctx.db);
  });

  app.put("/api/v1/settings", async (req) => {
    const me = requireRole(req, "admin");
    const s = parse(settingsSchema, req.body);
    // minimums (RETENTION_MIN) and raw ≤ 5-minute ≤ hourly: shorter would wipe aggregates being refreshed
    const problem = retentionProblem(s.retention);
    if (problem) throw badRequest(problem);
    const before = await getSettings(ctx.db);
    // a page from before this key was added leaves it out: it stays
    if (!s.boards && before.boards) s.boards = before.boards;
    await saveSettings(ctx.db, s);
    await audit(ctx.db, { userId: me.id, action: "settings.update", targetType: "settings", targetId: "main", summary: "changed server settings", details: s, ip: req.ip });
    // phones get telemetry settings only in `welcome`: ask the connected ones to reconnect (4004, PROTOCOL.md)
    if (canonicalJson(before.telemetry) !== canonicalJson(s.telemetry)) ctx.agents.reconnectAll(4004, "settings changed");
    return s;
  });
}
