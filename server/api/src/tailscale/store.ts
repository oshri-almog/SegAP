/*
 * The one `tailscale_settings` row (migration 007): Tailscale API access, the stored auth key, automatic
 * re-login and this server's machine. Secrets (api_secret_enc, authkey_enc) are encrypt()ed with the key ring
 * and decrypted per use; they are never selected into anything that is returned, logged or audited, and never
 * kept in settings['main'] (PUT /settings audits its whole body). Times are written from the caller's clock, so
 * the service's injected `now` is what the decisions in logic.ts compare with.
 */
import { SECRET_MASK, type TsApiCredentialView, type TsAuthKeyView, type TsCredentials, type TsSettingsPatch } from "@segap/shared";
import { decrypt, encrypt, type KeyRing } from "../crypto.js";
import { exec, iso, many, one, type Queryable } from "../db.js";
import { apiAbility, hasTags, newTsRow, nodeKeyAbility, type AuthKeyCaps, type TsRow } from "./logic.js";
import type { TsCred } from "./tsapi.js";

export type { TsRow };

/** The columns applyRow may write: every column of the row except its id (and updated_at, set on each write). */
const COLUMNS = new Set(Object.keys(newTsRow()).filter((k) => k !== "id" && k !== "updated_at"));
const JSON_COLUMNS = new Set(["authkey_caps"]);

/** The row; a missing one (deleted by hand) is put back with the migration's defaults. */
export async function loadRow(db: Queryable): Promise<TsRow> {
  const row = await one<TsRow>(db, "SELECT * FROM tailscale_settings WHERE id = 1");
  if (row) return row;
  await exec(db, "INSERT INTO tailscale_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  return (await one<TsRow>(db, "SELECT * FROM tailscale_settings WHERE id = 1")) ?? newTsRow();
}

/**
 * Writes [set] (the output of the pure steps in logic.ts, or a service's own fields). Only known columns; an
 * empty set writes nothing.
 */
export async function applyRow(db: Queryable, set: Partial<TsRow>, at: Date = new Date()): Promise<void> {
  const keys = Object.keys(set).filter((k) => (set as Record<string, unknown>)[k] !== undefined);
  if (keys.length === 0) return;
  const params: unknown[] = [];
  const parts = keys.map((k) => {
    if (!COLUMNS.has(k)) throw new Error(`tailscale_settings has no column ${k}`);
    const v = (set as Record<string, unknown>)[k];
    params.push(JSON_COLUMNS.has(k) && v !== null ? JSON.stringify(v) : v);
    return `${k} = $${params.length}`;
  });
  params.push(at);
  await exec(db, `UPDATE tailscale_settings SET ${parts.join(", ")}, updated_at = $${params.length} WHERE id = 1`, params);
}

/* ---------------------------------------------------------------- Tailscale API access */

/** An encrypted value's key id ("v1:<keyId>:..."). */
const keyIdOf = (enc: string) => enc.split(":")[1] ?? "";

/** Decrypts [enc]; null (with one warning per value) when it cannot be read, e.g. after a MGMT_SECRET_KEY change. */
const warned = new Set<string>();
function open(ring: KeyRing, enc: string, what: string, log?: { warn(o: unknown, msg?: string): void }): string | null {
  try {
    return decrypt(ring, enc);
  } catch (err) {
    const k = `${what}:${keyIdOf(enc)}`;
    if (!warned.has(k)) {
      warned.add(k);
      log?.warn({ keyId: keyIdOf(enc), err: (err as Error).message }, `cannot decrypt the stored Tailscale ${what} (MGMT_SECRET_KEY changed?): store it again`);
    }
    return null;
  }
}

/** The stored API credential from [row], decrypted; null when none is stored or it cannot be decrypted. */
export function credFromRow(row: TsRow, ring: KeyRing, log?: { warn(o: unknown, msg?: string): void }): TsCred | null {
  if (!row.api_kind || !row.api_secret_enc) return null;
  const secret = open(ring, row.api_secret_enc, "API credential", log);
  if (secret == null) return null;
  return row.api_kind === "oauth"
    ? { kind: "oauth", clientId: row.api_id ?? "", secret, tags: [...row.api_tags] }
    : { kind: "token", token: secret };
}

export async function apiCredential(db: Queryable, ring: KeyRing, log?: { warn(o: unknown, msg?: string): void }): Promise<TsCred | null> {
  return credFromRow(await loadRow(db), ring, log);
}

export interface ApiCredentialInput {
  kind: "oauth" | "token";
  /** OAuth client ID, or the token's key ID. */
  id: string;
  secret: string;
  scopes: string[];
  tags: string[];
  expiresAt: Date | null;
}

/** Stores API access (replacing any): a new credential also restarts the count of failed automatic logins. */
export async function saveApiCredential(db: Queryable, ring: KeyRing, c: ApiCredentialInput, userId: string | null, at: Date): Promise<void> {
  await applyRow(db, {
    api_kind: c.kind, api_secret_enc: encrypt(ring, c.secret), api_id: c.id, api_scopes: c.scopes, api_tags: c.tags,
    api_expires_at: c.expiresAt, api_saved_at: at, api_saved_by: userId, api_last_ok_at: at, api_last_error: null,
    relogin_failures: 0,
  }, at);
}

export async function clearApiCredential(db: Queryable, at: Date): Promise<void> {
  await applyRow(db, {
    api_kind: null, api_secret_enc: null, api_id: null, api_scopes: [], api_tags: [], api_expires_at: null, api_saved_at: null,
    api_saved_by: null, api_last_ok_at: null, api_last_error: null, relogin_failures: 0,
  }, at);
}

/** After an API call: when it last worked, or its error (null [error]: it worked). */
export async function noteApiResult(db: Queryable, error: string | null, at: Date): Promise<void> {
  if (error == null) await exec(db, "UPDATE tailscale_settings SET api_last_ok_at = $1, api_last_error = NULL WHERE id = 1 AND api_kind IS NOT NULL", [at]);
  else await exec(db, "UPDATE tailscale_settings SET api_last_error = $1 WHERE id = 1 AND api_kind IS NOT NULL", [error.slice(0, 500)]);
}

/* ---------------------------------------------------------------- stored auth key */

export async function storedAuthKey(db: Queryable, ring: KeyRing, log?: { warn(o: unknown, msg?: string): void }): Promise<string | null> {
  const row = await loadRow(db);
  return row.authkey_enc && row.authkey_id ? open(ring, row.authkey_enc, "auth key", log) : null;
}

export interface AuthKeyInput {
  key: string;
  id: string;
  expiresAt: Date | null;
  /** What the API says the key may do; null: not known. */
  caps: AuthKeyCaps | null;
}

/** Stores an auth key (replacing any): authkey_id and authkey_enc are always set and cleared together. */
export async function saveAuthKey(db: Queryable, ring: KeyRing, k: AuthKeyInput, userId: string | null, at: Date): Promise<void> {
  await applyRow(db, {
    authkey_enc: encrypt(ring, k.key), authkey_id: k.id, authkey_expires_at: k.expiresAt, authkey_caps: k.caps,
    authkey_saved_at: at, authkey_saved_by: userId, authkey_used_at: null, authkey_result: null, authkey_failed: false,
  }, at);
}

export async function clearAuthKey(db: Queryable, at: Date): Promise<void> {
  await applyRow(db, {
    authkey_enc: null, authkey_id: null, authkey_expires_at: null, authkey_caps: null, authkey_saved_at: null,
    authkey_saved_by: null, authkey_used_at: null, authkey_result: null, authkey_failed: false,
  }, at);
}

/** The stored key was used: [ok], or refused (it is not tried again until replaced). */
export async function markAuthKey(db: Queryable, ok: boolean, result: string, at: Date): Promise<void> {
  await applyRow(db, { authkey_used_at: at, authkey_result: result.slice(0, 500), authkey_failed: !ok }, at);
}

/* ---------------------------------------------------------------- re-login */

/** Settings from the page; unpause clears a paused automatic re-login. */
export async function patchSettings(db: Queryable, p: TsSettingsPatch, at: Date): Promise<void> {
  const set: Partial<TsRow> = {};
  if (p.autoRelogin !== undefined) set.auto_relogin = p.autoRelogin;
  if (p.reclaimName !== undefined) set.reclaim_name = p.reclaimName;
  if (p.nodeTag !== undefined) set.node_tag = p.nodeTag;
  if (p.unpause) Object.assign(set, { relogin_paused: false, relogin_paused_at: null, relogin_paused_reason: null });
  await applyRow(db, set, at);
}

/** A key login this server starts now (self-approval is allowed for 60 min after it). */
export async function noteLoginStarted(db: Queryable, method: "oauth" | "authkey" | "key", at: Date): Promise<void> {
  await applyRow(db, { login_started_at: at, login_started_method: method, approve_attempts: 0, approve_last_at: null }, at);
}

/** A login attempt's result; [countFailure]: an automatic attempt (failures back the OAuth client off). */
export async function noteRelogin(db: Queryable, result: string, ok: boolean, at: Date, countFailure = true): Promise<void> {
  await exec(db,
    `UPDATE tailscale_settings SET relogin_last_at = $1, relogin_last_result = $2,
            relogin_failures = CASE WHEN $3 THEN 0 WHEN $4 THEN relogin_failures + 1 ELSE relogin_failures END, updated_at = $1
      WHERE id = 1`, [at, result.slice(0, 500), ok, countFailure]);
}

/** An automatic approval of this server's own machine is attempted now. */
export async function noteApprove(db: Queryable, at: Date): Promise<void> {
  await exec(db, "UPDATE tailscale_settings SET approve_attempts = approve_attempts + 1, approve_last_at = $1, updated_at = $1 WHERE id = 1", [at]);
}

/* ---------------------------------------------------------------- views */

const DAY = 86_400_000;

/** "it expires in 3 days" at 14, 7 and 1 days before; "it has expired" after. */
export function expiryWarning(at: Date | null, now: number, what: string): string | null {
  if (!at) return null;
  const left = at.getTime() - now;
  if (left <= 0) return `${what} has expired`;
  if (left > 14 * DAY) return null;
  const days = Math.ceil(left / DAY);
  const when = left <= DAY ? "within a day" : left <= 7 * DAY ? `in ${days} days (under a week)` : `in ${days} days`;
  return `${what} expires ${when}`;
}

/** The warnings for a stored auth key with [caps] on a server with [ownTags] (null caps: they could not be read). */
export function authKeyWarnings(caps: AuthKeyCaps | null, ownTags: string[], fresh: boolean): string[] {
  if (!caps) return ["could not read this key's settings: make sure it is reusable, pre-approved and not ephemeral"];
  const out: string[] = [];
  if (caps.reusable === false) out.push("it works for one login only");
  if (caps.ephemeral === true) out.push("the server would be removed from the tailnet whenever it goes offline");
  if (caps.preauthorized === false) out.push("with device approval on, the server would wait for approval after each login");
  if (caps.tags && caps.tags.length === 0) out.push("the server would log in as the key's creator, and its key would expire");
  if (caps.tags && caps.tags.length > 0 && !fresh && !hasTags(ownTags, caps.tags)) out.push(taggingWarning(caps.tags));
  return out;
}

/** Why a credential or key with [tags] does not log the server back in automatically yet. */
export function taggingWarning(tags: string[]): string {
  const t = tags.join(", ");
  return `This server is not tagged ${t}. Until it is, it will not log itself back in with this, because that would make it `
    + `tag-owned and could change who can reach it. Tag it from This server when convenient.`;
}

/** The usernames of who saved the credential and the key. */
export async function savedByNames(db: Queryable, row: TsRow): Promise<{ api: string | null; authkey: string | null }> {
  const ids = [row.api_saved_by, row.authkey_saved_by].filter((x): x is string => !!x);
  if (ids.length === 0) return { api: null, authkey: null };
  const rows = await many<{ id: string; username: string }>(db, "SELECT id, username FROM users WHERE id = ANY($1::uuid[])", [ids]);
  const name = (id: string | null) => (id ? rows.find((r) => r.id === id)?.username ?? null : null);
  return { api: name(row.api_saved_by), authkey: name(row.authkey_saved_by) };
}

/** What GET /tailscale/credentials shows: secrets are SECRET_MASK, never the value. */
export function credentialsView(row: TsRow, names: { api: string | null; authkey: string | null }, now: number): TsCredentials {
  let api: TsApiCredentialView | null = null;
  if (row.api_kind) {
    const a = apiAbility(row, now);
    api = {
      kind: row.api_kind, id: row.api_id ?? "", secret: SECRET_MASK, scopes: [...row.api_scopes], tags: [...row.api_tags],
      expiresAt: iso(row.api_expires_at), savedAt: iso(row.api_saved_at ?? row.updated_at)!, savedBy: names.api,
      lastOkAt: iso(row.api_last_ok_at),
      lastError: row.api_unusable ? "The stored secret cannot be decrypted (MGMT_SECRET_KEY changed?): store it again" : row.api_last_error,
      canRead: a.canRead, canAct: a.canAct, canMint: a.canMint, canReadKeys: a.canReadKeys, canReadPolicy: a.canReadPolicy, canWritePolicy: a.canWritePolicy,
    };
  }
  let authKey: TsAuthKeyView | null = null;
  if (row.authkey_id) {
    const caps = row.authkey_caps;
    const warnings = authKeyWarnings(caps, row.own_tags, !row.own_node_id);
    const exp = expiryWarning(row.authkey_expires_at, now, "it");
    if (exp) warnings.push(exp);
    authKey = {
      keyId: row.authkey_id, key: SECRET_MASK, expiresAt: iso(row.authkey_expires_at),
      reusable: caps?.reusable ?? null, ephemeral: caps?.ephemeral ?? null, preauthorized: caps?.preauthorized ?? null,
      tags: caps?.tags ?? null,
      savedAt: iso(row.authkey_saved_at ?? row.updated_at)!, savedBy: names.authkey, lastUsedAt: iso(row.authkey_used_at),
      lastResult: row.authkey_result, failed: row.authkey_failed, warnings,
    };
  }
  return {
    api, authKey, settings: { autoRelogin: row.auto_relogin, reclaimName: row.reclaim_name, nodeTag: row.node_tag ?? null },
    nodeKeys: nodeKeyAbility(row, now),
  };
}

/* ---------------------------------------------------------------- key rotation */

/**
 * Re-encrypts the stored secrets that were encrypted with another key than the ring's current one (after a
 * MGMT_SECRET_KEY rotation, with the old key in MGMT_SECRET_KEYS_OLD). Returns how many it re-encrypted; one it
 * cannot decrypt is left as it is (and reported once).
 */
export async function reencryptTailscaleSecrets(db: Queryable, ring: KeyRing, log?: { warn(o: unknown, msg?: string): void }): Promise<number> {
  const row = await loadRow(db);
  const set: Partial<TsRow> = {};
  for (const [col, what] of [["api_secret_enc", "API credential"], ["authkey_enc", "auth key"]] as const) {
    const enc = row[col];
    if (!enc || keyIdOf(enc) === ring.current.id) continue;
    const plain = open(ring, enc, what, log);
    if (plain != null) set[col] = encrypt(ring, plain);
  }
  await applyRow(db, set);
  return Object.keys(set).length;
}
