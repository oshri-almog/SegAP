/* First-run setup, login, logout, the current user, password change; on the main listener and the local console. */
import type { FastifyInstance } from "fastify";
import { loginBodySchema, passwordBodySchema, setupBodySchema } from "@segap/shared";
import { audit } from "../audit.js";
import {
  createSession, deleteSession, dummyPasswordHash, hashPassword, LOCAL_SESSION_COOKIE, requireUser, SESSION_COOKIE, setSessionCookie,
  toUser, verifyPassword, type SessionScope, type UserRow,
} from "../auth.js";
import type { AppConfig } from "../config.js";
import type { Ctx } from "../context.js";
import { safeEqual, sha256 } from "../crypto.js";
import { exec, one, tx } from "../db.js";
import { HttpError, parse } from "../http.js";

/** How the session routes behave on a listener: its cookie and session scope, and the local console's limits. */
export interface SessionMode {
  cookie: string;
  scope: SessionScope;
  /** The cookie's Secure flag. */
  secure: boolean;
  /** How long a session lasts. */
  hours: number;
  /** Only admins may log in; every refused login gets the same 401. */
  adminOnly: boolean;
  /** Added to GET /setup/status, so the page knows it is the local console. */
  console?: "local";
  /** Whether POST /auth/password exists. */
  passwordRoute: boolean;
}

/** The main listener (the tailnet): as configured. */
export const mainSessionMode = (cfg: AppConfig): SessionMode => ({
  cookie: SESSION_COOKIE, scope: "main", secure: cfg.secureCookies, hours: cfg.sessionHours, adminOnly: false, passwordRoute: true,
});

/** The local console (localConsole.ts): plain http on the Docker host's loopback, admins only, 2 h, no password change. */
export const LOCAL_MODE: SessionMode = {
  cookie: LOCAL_SESSION_COOKIE, scope: "local", secure: false, hours: 2, adminOnly: true, console: "local", passwordRoute: false,
};

const WRONG_LOGIN = "wrong username or password";
const WRONG_LOGIN_LOCAL = "wrong username or password (the local console is for admins only)";

export function sessionRoutes(app: FastifyInstance, ctx: Ctx, mode: SessionMode = mainSessionMode(ctx.cfg)) {
  // what the audit rows of the local console carry
  const where = mode.console ? { console: mode.console } : undefined;

  app.get("/api/v1/setup/status", async () => {
    const r = await one<{ n: number }>(ctx.db, "SELECT count(*)::int AS n FROM users");
    return { needsSetup: (r?.n ?? 0) === 0, ...(mode.console ? { console: mode.console } : {}) };
  });

  app.post("/api/v1/setup", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = parse(setupBodySchema, req.body);
    const token = ctx.setup.token;
    if (!token || !safeEqual(sha256(b.token.trim()), sha256(token))) {
      throw new HttpError(403, "forbidden", "wrong setup token (it is in the server's log), or setup is already done");
    }
    const hash = await hashPassword(b.password);
    const user = await tx(ctx.db, async (c) => {
      await c.query("LOCK TABLE users IN EXCLUSIVE MODE");
      const n = await one<{ n: number }>(c, "SELECT count(*)::int AS n FROM users");
      if ((n?.n ?? 0) > 0) throw new HttpError(403, "forbidden", "setup is already done");
      const u = await one<UserRow>(c,
        `INSERT INTO users (username, display_name, password_hash, role) VALUES ($1, $2, $3, 'admin') RETURNING *`,
        [b.username, b.displayName, hash]);
      await audit(c, { userId: u!.id, action: "setup", targetType: "user", targetId: u!.id, summary: `first admin ${b.username}`, details: where,
        ip: req.ip });
      return u!;
    });
    ctx.setup.token = null;
    const sid = await createSession(ctx.db, user.id, mode.hours, req.ip, req.headers["user-agent"], mode.scope);
    setSessionCookie(reply, sid, mode.hours, mode.secure, mode.cookie);
    return { user: toUser(user) };
  });

  app.post("/api/v1/auth/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = parse(loginBodySchema, req.body);
    const u = await one<UserRow>(ctx.db, "SELECT * FROM users WHERE lower(username) = lower($1)", [b.username]);
    const ok = u ? await verifyPassword(u.password_hash, b.password) : (await verifyPassword(await dummyPasswordHash(), b.password), false);
    // on the local console a user who is not an admin gets the same answer as a wrong password
    if (!u || !ok || u.disabled || (mode.adminOnly && u.role !== "admin")) {
      await audit(ctx.db, { userId: u?.id ?? null, action: "auth.login.failed", targetType: "user", targetId: u?.id ?? null,
        summary: `failed login for ${b.username.slice(0, 40)}`, details: where, ip: req.ip });
      throw new HttpError(401, "unauthenticated", mode.adminOnly ? WRONG_LOGIN_LOCAL : WRONG_LOGIN);
    }
    await exec(ctx.db, "UPDATE users SET last_login_at = now() WHERE id = $1", [u.id]);
    const sid = await createSession(ctx.db, u.id, mode.hours, req.ip, req.headers["user-agent"], mode.scope);
    setSessionCookie(reply, sid, mode.hours, mode.secure, mode.cookie);
    await audit(ctx.db, { userId: u.id, action: "auth.login", targetType: "user", targetId: u.id,
      summary: `${u.username} logged in${mode.console ? " on the local console" : ""}`, details: where, ip: req.ip });
    return { user: toUser({ ...u, last_login_at: new Date() }) };
  });

  app.post("/api/v1/auth/logout", async (req, reply) => {
    const sid = req.cookies[mode.cookie];
    if (sid) {
      await deleteSession(ctx.db, sid);
      // the live sockets opened with this session end with it (the user's other sessions stay)
      ctx.live.closeSession(sha256(sid));
    }
    reply.clearCookie(mode.cookie, { path: "/" });
    return {};
  });

  app.get("/api/v1/auth/me", async (req) => ({ user: toUser(requireUser(req)) }));

  if (!mode.passwordRoute) return;
  app.post("/api/v1/auth/password", async (req) => {
    const u = requireUser(req);
    const b = parse(passwordBodySchema, req.body);
    if (!(await verifyPassword(u.password_hash, b.current))) throw new HttpError(400, "invalid", "the current password is wrong");
    await exec(ctx.db, "UPDATE users SET password_hash = $2, password_changed_at = now() WHERE id = $1", [u.id, await hashPassword(b.password)]);
    // other sessions of this user end
    const sid = req.cookies[mode.cookie];
    const keep = sid ? sha256(sid) : Buffer.alloc(0);
    await exec(ctx.db, "DELETE FROM sessions WHERE user_id = $1 AND id_hash <> $2", [u.id, keep]);
    ctx.live.closeUser(u.id, keep);
    await audit(ctx.db, { userId: u.id, action: "user.password", targetType: "user", targetId: u.id, summary: "changed own password", ip: req.ip });
    return {};
  });
}
