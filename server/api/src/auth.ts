/* Users, password hashing, sessions and role checks. */
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Role, User } from "@segap/shared";
import { newToken, sha256 } from "./crypto.js";
import { exec, iso, one, type Db } from "./db.js";
import { forbidden, HttpError } from "./http.js";

export const SESSION_COOKIE = "segap_sid";
/** The local console's session cookie (localConsole.ts): a session works only on the listener that made it. */
export const LOCAL_SESSION_COOKIE = "segap_local_sid";
/** Which listener a session belongs to: the main one (the tailnet) or the local console (migration 008). */
export type SessionScope = "main" | "local";
const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: Role;
  disabled: boolean;
  created_at: Date;
  last_login_at: Date | null;
}

export function toUser(r: UserRow): User {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    role: r.role,
    disabled: r.disabled,
    createdAt: iso(r.created_at)!,
    lastLoginAt: iso(r.last_login_at),
  };
}

// argon2id, OWASP 2024 minimum (19 MiB, t=2, p=1)
const ARGON = { memoryCost: 19456, timeCost: 2, parallelism: 1 };
export const hashPassword = (p: string) => argonHash(p, ARGON);
export async function verifyPassword(hash: string, p: string): Promise<boolean> {
  try {
    return await argonVerify(hash, p);
  } catch {
    return false;
  }
}
// a real hash to verify against for unknown users, so timing does not reveal which usernames exist
let dummyHash: Promise<string> | null = null;
export const dummyPasswordHash = () => (dummyHash ??= hashPassword("not-a-real-password-" + newToken()));

export async function createSession(db: Db, userId: string, hours: number, ip: string, ua: string | undefined,
  scope: SessionScope = "main"): Promise<string> {
  const token = newToken();
  await exec(db,
    `INSERT INTO sessions (id_hash, user_id, expires_at, ip, user_agent, scope)
     VALUES ($1, $2, now() + make_interval(hours => $3), $4, $5, $6)`,
    [sha256(token), userId, hours, ip, ua?.slice(0, 300) ?? null, scope]);
  return token;
}

export async function deleteSession(db: Db, token: string) {
  await exec(db, "DELETE FROM sessions WHERE id_hash = $1", [sha256(token)]);
}

/**
 * The user of a session token, or null (expired, unknown, disabled, or a session of the other listener: [scope]).
 * Slides last_seen_at.
 */
export async function sessionUser(db: Db, token: string, scope: SessionScope = "main"): Promise<UserRow | null> {
  const row = await one<UserRow & { expires_at: Date }>(db,
    `UPDATE sessions s SET last_seen_at = now() FROM users u
      WHERE s.id_hash = $1 AND s.scope = $2 AND s.expires_at > now() AND u.id = s.user_id AND NOT u.disabled
      RETURNING u.*, s.expires_at`, [sha256(token), scope]);
  return row;
}

declare module "fastify" {
  interface FastifyRequest {
    user: UserRow | null;
  }
}

export function requireUser(req: FastifyRequest): UserRow {
  if (!req.user) throw new HttpError(401, "unauthenticated", "log in first");
  return req.user;
}

export function requireRole(req: FastifyRequest, role: Role): UserRow {
  const u = requireUser(req);
  if (RANK[u.role] < RANK[role]) throw forbidden(`needs the ${role} role`);
  return u;
}

export const hasRole = (u: UserRow | null, role: Role) => !!u && RANK[u.role] >= RANK[role];

/**
 * Whether a WebSocket upgrade's Origin header may open a socket: the origin of the public URL or one of
 * [extraOrigins] (this server's own HTTPS address as Tailscale reports it, when MGMT_PUBLIC_URL names another);
 * in development (sources "any") also http://localhost:* and http://127.0.0.1:* (the Vite dev server). Browsers
 * always send Origin on a WebSocket; a missing one passes only when not [required] (the phones' OkHttp sends none).
 */
export function originAllowed(origin: string | undefined, cfg: { publicUrl: string; allowSources: string }, required: boolean,
  extraOrigins: string[] = []): boolean {
  if (origin === undefined || origin === "") return !required;
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  if (o.origin === "null") return false;
  if (o.origin === new URL(cfg.publicUrl).origin) return true;
  if (extraOrigins.some((x) => URL.canParse(x) && new URL(x).origin === o.origin)) return true;
  return cfg.allowSources === "any" && o.protocol === "http:" && (o.hostname === "localhost" || o.hostname === "127.0.0.1");
}

export function setSessionCookie(reply: FastifyReply, token: string, hours: number, secure: boolean, name = SESSION_COOKIE) {
  reply.setCookie(name, token, {
    path: "/",
    httpOnly: true,
    sameSite: "strict",
    secure,
    maxAge: hours * 3600,
  });
}
