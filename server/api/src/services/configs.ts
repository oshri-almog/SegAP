/* Config revisions of phones (SegAP config.json) and nodes (HaLowRouter /api/config). */
import type { ConfigRevision, NodeHttpArgs, NodeHttpResult, RevisionSummary } from "@segap/shared";
import { configChangeResultSchema, configGetResultSchema, configPutResultSchema, nodeHttpResultSchema } from "@segap/shared";
import type { AgentHub } from "../agents/hub.js";
import {
  canonicalJson, clearSecretsSql, decrypt, decryptSecrets, deviceRevisionId, encrypt, encryptSecrets, maskSecrets, NODE_SECRET_PATHS,
  nodeRevision, revisionId, SEGAP_SECRET_PATHS, unmaskSecrets, type KeyRing, type SecretPath,
} from "../crypto.js";
import { exec, iso, many, one, type Queryable } from "../db.js";
import { audit } from "../audit.js";
import { badRequest, HttpError, notFound } from "../http.js";
import { getNodeRow, nodeRoute, type NodeRow } from "./nodes.js";

type Json = Record<string, unknown>;

type Log = { warn(o: unknown, msg?: string): void; info?(o: unknown, msg?: string): void };

interface RevRow {
  id: number;
  /** device: the phone's own rev (never shown); node: the server's id of the content (= rev_id). */
  rev: string;
  /** The id the API shows (null only in rows older than migration 003 until the startup pass). */
  rev_id: string | null;
  config: Json;
  source: "device" | "server" | "node";
  user_id: string | null;
  username: string | null;
  comment: string | null;
  created_at: Date;
}

const TABLES = {
  device: { table: "device_configs", key: "device_id", paths: SEGAP_SECRET_PATHS },
  node: { table: "node_configs", key: "node_id", paths: NODE_SECRET_PATHS },
} as const;
type Kind = keyof typeof TABLES;

/** The revision id the API shows for a stored row: never the phone's plain hash or an old plain node hash. */
function apiRev(ring: KeyRing, kind: Kind, r: { rev: string; rev_id: string | null }): string {
  if (r.rev_id) return r.rev_id;
  return kind === "device" ? deviceRevisionId(ring, r.rev) : revisionId(ring, "node", `legacy:${r.rev}`);
}

const toRevision = (ring: KeyRing, kind: Kind, r: RevRow, config: Json): ConfigRevision => ({
  id: String(r.id),
  rev: apiRev(ring, kind, r),
  config,
  source: r.source === "server" ? "server" : "device",
  createdAt: iso(r.created_at)!,
  user: r.user_id ? { id: r.user_id, username: r.username ?? "?" } : null,
  comment: r.comment,
});

async function latestRow(db: Queryable, kind: Kind, id: string): Promise<RevRow | null> {
  const t = TABLES[kind];
  return one<RevRow>(db,
    `SELECT c.*, u.username FROM ${t.table} c LEFT JOIN users u ON u.id = c.user_id WHERE c.${t.key} = $1 ORDER BY c.id DESC LIMIT 1`, [id]);
}

/** A stored row's id (`ConfigRevision.id`): digits, unlike revision ids (64 hex characters). */
const ROW_ID = /^\d{1,18}$/;

/**
 * The stored row for [key]: a row id (one exact row), or a revision id as the API shows it (the newest row with
 * it); for phones also the phone's own rev.
 */
async function revRow(db: Queryable, kind: Kind, id: string, key: string): Promise<RevRow | null> {
  const t = TABLES[kind];
  const where = ROW_ID.test(key) ? "c.id = $2::bigint" : "(c.rev_id = $2 OR c.rev = $2)";
  return one<RevRow>(db,
    `SELECT c.*, u.username FROM ${t.table} c LEFT JOIN users u ON u.id = c.user_id WHERE c.${t.key} = $1 AND ${where} ORDER BY c.id DESC LIMIT 1`,
    [id, key]);
}

/** The lists of a SegAP config.json and what each element is (the app's ConfigStore). */
const PHONE_LISTS: [string, "object" | "string"][] = [
  ["groups", "object"], ["profiles", "object"], ["staticLeases", "object"], ["usbLinks", "object"], ["blockedMacs", "string"],
];

/**
 * Why a config a phone sent cannot be a SegAP config.json (null when it can): an object whose lists, when
 * present, are arrays of objects (of strings for `blockedMacs`). The server reads these lists (names of
 * networks and profiles, change summaries); a phone must not be able to store something that breaks them.
 */
export function phoneConfigProblem(config: unknown): string | null {
  if (!config || typeof config !== "object" || Array.isArray(config)) return "the configuration is not an object";
  for (const [key, el] of PHONE_LISTS) {
    const v = (config as Json)[key];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v)) return `${key} is not a list`;
    if (v.some((x) => (el === "object" ? !x || typeof x !== "object" || Array.isArray(x) : typeof x !== "string"))) {
      return `${key} holds an entry that is not ${el === "object" ? "an object" : "a string"}`;
    }
  }
  return null;
}

/**
 * Stores a revision unless it equals the latest one. Returns true when stored. [rev]: for a phone its own rev
 * (the API shows an HMAC of it), for a node the server's id of the content (nodeRevision). A phone config that
 * is not a SegAP config.json ([phoneConfigProblem]) is refused (502 device_error).
 */
export async function storeRevision(db: Queryable, ring: KeyRing, kind: Kind, id: string, rev: string, config: Json,
  source: "device" | "server" | "node", userId: string | null, comment: string | null): Promise<boolean> {
  if (kind === "device") {
    const problem = phoneConfigProblem(config);
    if (problem) throw new HttpError(502, "device_error", `the phone sent a configuration the server cannot read: ${problem}`);
  }
  const latest = await latestRow(db, kind, id);
  if (latest && latest.rev === rev && source !== "server") return false;
  const t = TABLES[kind];
  await exec(db,
    `INSERT INTO ${t.table} (${t.key}, rev, rev_id, config, source, user_id, comment) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, rev, kind === "device" ? deviceRevisionId(ring, rev) : rev, JSON.stringify(encryptSecrets(ring, config, t.paths as SecretPath[])),
      source, userId, comment]);
  return true;
}

/** A stored revision for the UI: secrets in clear only when [secrets]. */
export function present(ring: KeyRing, kind: Kind, r: RevRow, secrets: boolean): ConfigRevision {
  const paths = TABLES[kind].paths as SecretPath[];
  const cfg = (secrets ? decryptSecrets(ring, r.config, paths) : maskSecrets(r.config, paths)) as Json;
  return toRevision(ring, kind, r, cfg);
}

export async function latestRevision(db: Queryable, ring: KeyRing, kind: Kind, id: string, secrets: boolean) {
  const r = await latestRow(db, kind, id);
  return r ? present(ring, kind, r, secrets) : null;
}

/** One stored revision by [key]: a row id or a revision id (see revRow). */
export async function revision(db: Queryable, ring: KeyRing, kind: Kind, id: string, key: string, secrets: boolean) {
  const r = await revRow(db, kind, id, key);
  return r ? present(ring, kind, r, secrets) : null;
}

export async function history(db: Queryable, ring: KeyRing, kind: Kind, id: string, limit = 200): Promise<RevisionSummary[]> {
  const t = TABLES[kind];
  const rows = await many<RevRow>(db,
    `SELECT c.*, u.username FROM ${t.table} c LEFT JOIN users u ON u.id = c.user_id WHERE c.${t.key} = $1 ORDER BY c.id DESC LIMIT $2`,
    [id, limit + 1]);
  // compared with their secrets in clear: each stored secret has its own random IV, so equal passwords never
  // have equal ciphertexts. A row whose secrets cannot be read (a key no longer configured) compares as stored:
  // its secrets show up as changed. Only the names of what changed are shown, never a value.
  const clear = rows.map((r) => {
    try {
      return decryptSecrets(ring, r.config, t.paths as SecretPath[]) as Json;
    } catch {
      return r.config;
    }
  });
  return rows.slice(0, limit).map((r, i) => ({
    id: String(r.id),
    rev: apiRev(ring, kind, r),
    source: r.source === "server" ? "server" : "device",
    createdAt: iso(r.created_at)!,
    user: r.user_id ? { id: r.user_id, username: r.username ?? "?" } : null,
    comment: r.comment,
    summary: rows[i + 1] ? summarize(kind, clear[i + 1]!, clear[i]!) : "first revision",
  }));
}

/* ---------------------------------------------------------------- change summaries */

function byId(v: unknown, key = "id"): Map<string, string> {
  const m = new Map<string, string>();
  if (Array.isArray(v)) for (const x of v) if (x && typeof x === "object") m.set(String((x as Json)[key]), canonicalJson(x));
  return m;
}

function listDiff(label: string, a: unknown, b: unknown, key = "id"): string | null {
  const A = byId(a, key);
  const B = byId(b, key);
  let add = 0, del = 0, chg = 0;
  for (const [k, v] of B) if (!A.has(k)) add++; else if (A.get(k) !== v) chg++;
  for (const k of A.keys()) if (!B.has(k)) del++;
  if (!add && !del && !chg) return null;
  return `${label} ${[add && `+${add}`, del && `−${del}`, chg && `~${chg}`].filter(Boolean).join(" ")}`;
}

/**
 * A one-line description of what changed from [a] to [b]: names and counts only, never a value. Give configs
 * with their secrets in clear (history() does): an encrypted secret differs from every other encryption of the
 * same value, so it would always show up as changed.
 */
export function summarize(kind: Kind, a: Json, b: Json): string {
  const parts: string[] = [];
  if (kind === "device") {
    const lists: [string, string, string?][] = [["networks", "groups"], ["profiles", "profiles"], ["fixed IPs", "staticLeases", "mac"], ["USB links", "usbLinks"]];
    for (const [label, k, key] of lists) {
      const d = listDiff(label, a[k], b[k], key);
      if (d) parts.push(d);
    }
    const blockedA = new Set(Array.isArray(a["blockedMacs"]) ? (a["blockedMacs"] as string[]) : []);
    const blockedB = new Set(Array.isArray(b["blockedMacs"]) ? (b["blockedMacs"] as string[]) : []);
    if (blockedA.size !== blockedB.size || [...blockedB].some((m) => !blockedA.has(m))) parts.push("blocked devices");
    if (a["activeProfile"] !== b["activeProfile"]) parts.push("profile in use");
    const skip = new Set(["groups", "profiles", "staticLeases", "usbLinks", "blockedMacs", "activeProfile"]);
    const scalars = new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => !skip.has(k) && canonicalJson(a[k]) !== canonicalJson(b[k])));
    if (scalars.size) parts.push(`hotspot settings (${[...scalars].slice(0, 4).join(", ")}${scalars.size > 4 ? ", …" : ""})`);
  } else {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) if (canonicalJson(a[k]) !== canonicalJson(b[k])) parts.push(k);
  }
  return parts.length ? parts.join("; ") : "no change";
}

/* ---------------------------------------------------------------- phones */

/** Fetches the phone's config and stores it when new (source "device"). */
export async function syncDeviceConfig(db: Queryable, ring: KeyRing, hub: AgentHub, deviceId: string): Promise<string> {
  const before = (await latestRow(db, "device", deviceId))?.id ?? null;
  const res = configGetResultSchema.parse(await hub.request(deviceId, "config.get", {}, 15_000));
  // a revision stored meanwhile (an admin's change, the phone's own event) is newer than this answer: it stays the
  // latest, and the device row keeps its rev
  const now = (await latestRow(db, "device", deviceId))?.id ?? null;
  if (String(now) !== String(before)) return res.rev;
  await storeRevision(db, ring, "device", deviceId, res.rev, res.config, "device", null, null);
  await exec(db, "UPDATE devices SET config_rev = $2 WHERE id = $1", [deviceId, res.rev]);
  return res.rev;
}

/** The id the API shows for the phone's own rev [rev]: that of its newest stored row (as device summaries show it). */
async function deviceApiRev(db: Queryable, ring: KeyRing, deviceId: string, rev: string): Promise<string> {
  const r = await one<{ rev_id: string | null }>(db,
    "SELECT rev_id FROM device_configs WHERE device_id = $1 AND rev = $2 ORDER BY id DESC LIMIT 1", [deviceId, rev]);
  return r?.rev_id ?? deviceRevisionId(ring, rev);
}

/** The phone's own rev for [key] (a revision id as the API shows it, or the phone's rev itself), or null. */
export async function phoneRev(db: Queryable, deviceId: string, key: string): Promise<string | null> {
  const r = await one<{ rev: string }>(db,
    "SELECT rev FROM device_configs WHERE device_id = $1 AND (rev_id = $2 OR rev = $2) ORDER BY id DESC LIMIT 1", [deviceId, key]);
  return r?.rev ?? null;
}

/** Whether [config] (as the phone sent it, secrets in clear) has the content of the stored row [row]. */
function sameContent(ring: KeyRing, row: RevRow | null, config: Json): boolean {
  if (!row) return false;
  try {
    return canonicalJson(decryptSecrets(ring, row.config, SEGAP_SECRET_PATHS) as Json) === canonicalJson(config);
  } catch {
    return false;
  }
}

/**
 * Pushes [config] (masked secrets = unchanged) to the phone on top of [baseRev] (a revision id as the API shows
 * it, or the phone's own rev). On a conflict the phone's current config is stored (and the device row's rev set to
 * it) and a 409 carries its id. Returns the new revision's id as the API shows it.
 *
 * A conflict over nothing anyone changed is not one: when the phone's current config has the content of the base
 * revision (the same content under another rev), or, with [opts.serverBase] (a rollback, whose base the server chose
 * from the device row, which a report taken before a change but ingested after it can set back), the content of the
 * latest revision the server stored, the config is sent once more on top of the phone's current rev.
 */
export async function pushDeviceConfig(db: Queryable, ring: KeyRing, hub: AgentHub, deviceId: string, config: Json,
  baseRev: string, userId: string, comment: string | null, opts: { serverBase?: boolean } = {}): Promise<{ rev: string; applied: boolean }> {
  const problem = phoneConfigProblem(config);
  if (problem) throw badRequest(problem);
  // unknown ids go to the phone as they are: it answers "conflict" with its current revision
  const base = (await phoneRev(db, deviceId, baseRev)) ?? baseRev;
  const latest = await latestRow(db, "device", deviceId);
  const previous = latest ? decryptSecrets(ring, latest.config, SEGAP_SECRET_PATHS) : {};
  let clear: Json;
  try {
    clear = unmaskSecrets(config, previous, SEGAP_SECRET_PATHS) as Json;
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  const put = (b: string) => hub.request(deviceId, "config.put", { config: clear, baseRev: b }, 30_000);
  /** The phone's answer to a conflict: its current config and rev (when it sent them). */
  const conflictOf = (e: unknown) => (e instanceof HttpError && e.code === "conflict"
    ? (e.details as { details?: { config?: Json; rev?: string } } | undefined)?.details ?? {} : null);
  let answer: unknown;
  try {
    try {
      answer = await put(base);
    } catch (e) {
      const d = conflictOf(e);
      if (!d || !d.config || typeof d.rev !== "string" || phoneConfigProblem(d.config)) throw e;
      const baseRow = await one<RevRow>(db, "SELECT * FROM device_configs WHERE device_id = $1 AND rev = $2 ORDER BY id DESC LIMIT 1", [deviceId, base]);
      const known = sameContent(ring, baseRow, d.config) || (opts.serverBase === true && sameContent(ring, latest, d.config));
      if (!known) throw e;
      answer = await put(d.rev);
    }
  } catch (e) {
    const d = conflictOf(e);
    if (d) {
      if (d.config && d.rev && !phoneConfigProblem(d.config)) {
        await storeRevision(db, ring, "device", deviceId, d.rev, d.config, "device", null, null);
        await exec(db, "UPDATE devices SET config_rev = $2 WHERE id = $1", [deviceId, d.rev]);
      }
      throw new HttpError(409, "conflict", "the configuration changed on the phone; reload and edit again",
        { rev: typeof d.rev === "string" ? await deviceApiRev(db, ring, deviceId, d.rev) : null });
    }
    throw e;
  }
  const res = configPutResultSchema.parse(answer);
  // the phone may normalise what it saves: keep its version under its rev (older apps send none)
  await storeRevision(db, ring, "device", deviceId, res.rev, res.config ?? clear, "server", userId, comment);
  await exec(db, "UPDATE devices SET config_rev = $2 WHERE id = $1", [deviceId, res.rev]);
  return { rev: await deviceApiRev(db, ring, deviceId, res.rev), applied: res.applied };
}

/**
 * A stored revision for a rollback, [key] as for revision(): its clear config, the revision id the API shows for
 * it (`rev`, never a phone's own hash), its row id (`id`), and `label`, how audit entries and comments name it:
 * the first 8 characters of `rev` and the row id ("a1b2c3d4 (#17)").
 */
export async function clearRevision(db: Queryable, ring: KeyRing, kind: Kind, id: string, key: string):
  Promise<{ config: Json; rev: string; id: string; label: string }> {
  const r = await revRow(db, kind, id, key);
  if (!r) throw notFound("no such revision");
  const rev = apiRev(ring, kind, r);
  return { config: decryptSecrets(ring, r.config, TABLES[kind].paths as SecretPath[]) as Json, rev, id: String(r.id),
    label: `${rev.slice(0, 8)} (#${r.id})` };
}

/* ---------------------------------------------------------------- nodes */

type Login = { user: string; pass: string };

/** A login stored encrypted (nodes.credentials_enc, pending_credentials_enc), or undefined. */
function storedLogin(ring: KeyRing, enc: string | null): Login | undefined {
  if (!enc) return undefined;
  try {
    return JSON.parse(decrypt(ring, enc)) as Login;
  } catch {
    return undefined;
  }
}

/** The admin login the server keeps for the node (whoever it may be sent to: see nodeHttp). */
export const nodeAuth = (ring: KeyRing, n: NodeRow): Login | undefined => storedLogin(ring, n.credentials_enc);

/** The login saved on the node for its next restart (a config pushed with apply=0), if any. */
export const pendingNodeAuth = (ring: KeyRing, n: NodeRow): Login | undefined => storedLogin(ring, n.pending_credentials_enc);

const sameLogin = (a: Login | undefined, b: Login | undefined) => !!a && !!b && a.user === b.user && a.pass === b.pass;

/**
 * Refuses (403 node_unapproved) when the phone node [n] is reached through now is not approved for it
 * (`via_approved`): through such a phone the server sends no login, reads no configuration and changes nothing.
 * The message says what an admin can do about it. No route at all is left to the call itself (423 offline).
 */
export function requireApprovedRoute(n: NodeRow): void {
  if (!nodeRoute(n) || n.via_approved) return;
  throw new HttpError(403, "node_unapproved",
    `the phone this unit is reached through now (${n.via_device_name ?? "?"}) is not approved for it: the server neither ` +
    "sends it the unit's login nor reads or changes the unit through it. To allow it, an admin approves the phone on the " +
    "unit's page, or puts the phone and the unit in the same site");
}

export interface NodeHttpOptions {
  /** Given: when the unit refuses the login and one is saved for its next restart, that one is tried and kept. */
  db?: Queryable;
  log?: Log;
}

/**
 * An HTTP call to a node through the phone it is reachable from. The stored login goes along only when that
 * phone is approved for the node (`via_approved`); otherwise the phone uses the login it keeps itself. With
 * [opts.db]: a 401 while a login is pending (saved with apply=0, the unit has restarted since) is retried with
 * the pending login, which becomes the node's login when the unit takes it (the phone of a USB board is told).
 */
export async function nodeHttp(hub: AgentHub, ring: KeyRing, n: NodeRow, call: Omit<NodeHttpArgs, "target">,
  opts: NodeHttpOptions = {}): Promise<NodeHttpResult> {
  const route = nodeRoute(n);
  if (!route) {
    throw new HttpError(423, "offline", n.via_device_id
      ? "the phone this unit is seen through is not connected"
      : "no phone reaches this unit");
  }
  const send = async (auth: Login | undefined): Promise<NodeHttpResult> => {
    const args: NodeHttpArgs = { ...call, target: route.target, ...(auth ? { auth } : {}) };
    try {
      return nodeHttpResultSchema.parse(await hub.request(route.deviceId, "node.http", args as unknown as Record<string, unknown>,
        (call.timeoutMs ?? 10_000) + 2_000));
    } catch (e) {
      const agentCode = (e as HttpError).details && ((e as HttpError).details as { agentCode?: string }).agentCode;
      if ("ip" in route.target && e instanceof HttpError && (e.status === 504 || agentCode === "timeout" || agentCode === "unavailable")) {
        throw new HttpError(504, "node_unreachable",
          `the phone cannot open this unit's web API at ${route.target.ip}. HaLowRouter units accept admin connections only ` +
          "from their own LAN unless remote admin is on (System page of the unit); also check that the phone's USB link lists " +
          "the unit's network under \"Networks behind the RC32\"");
      }
      throw e;
    }
  };
  // the unit's login goes only through a phone approved for it (any phone can claim to reach a unit)
  const auth = n.via_approved ? nodeAuth(ring, n) : undefined;
  const res = await send(auth);
  if (res.status !== 401 || !opts.db || !n.via_approved) return res;
  const pending = pendingNodeAuth(ring, n);
  if (!pending || sameLogin(pending, auth)) return res;
  // refused (nothing happened on the unit): it restarted with the login saved for its next restart
  const retry = await send(pending);
  // let in (every answer but 401 and 403 comes after the unit's login check): it is the unit's login now
  if (retry.status !== 401 && retry.status !== 403) await adoptBoardLogin(opts.db, ring, hub, n, pending, opts.log, n.pending_credentials_enc);
  return retry.status === 401 ? res : retry;
}

/**
 * A node's answer as JSON, or an error that says why not (403: remote admin off; 401: wrong login). Only
 * through a phone approved for the node (else 403 node_unapproved): these are the admin calls of the UI
 * (configuration, actions), and what such a phone answered could not be trusted either.
 */
export async function nodeJson(hub: AgentHub, ring: KeyRing, db: Queryable, n: NodeRow, call: Omit<NodeHttpArgs, "target">,
  log?: Log): Promise<unknown> {
  requireApprovedRoute(n);
  const res = await nodeHttp(hub, ring, n, call, { db, log });
  const text = res.body ?? "";
  if (res.status === 403 && /WAN/i.test(text)) {
    await exec(db, "UPDATE nodes SET manageable = false WHERE id = $1", [n.id]);
    throw new HttpError(403, "node_forbidden", "this unit refuses admin calls from its uplink side: turn on remote admin on it (or wait for HaLowRouter 1.8)");
  }
  if (res.status === 401) throw new HttpError(403, "node_auth", "the unit refused the login: set its admin login on the node page");
  if (res.status >= 400) throw new HttpError(502, "device_error", `the unit answered ${res.status}: ${text.slice(0, 300)}`);
  if (!n.via_serial) await exec(db, "UPDATE nodes SET manageable = true WHERE id = $1 AND NOT manageable", [n.id]);
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { text };
  }
}

/**
 * Reads the node's config from the board (stored as a revision when new). When the board cannot be read (its
 * phone offline, the unit offline or refusing, a timeout…) and [allowStored], the last stored revision is
 * returned with `fetchError` saying why; the error is thrown only when nothing is stored. A unit nothing has
 * reported for minutes is not asked when a copy is stored (it would only cost a timeout).
 * [allowStored] false (for a change made on top of it): the board's current config or the error.
 * Through a phone not approved for the node the board is not read at all (node_unapproved, see nodeJson): what
 * such a phone answers never becomes a stored revision, so it is never the base of a later push (the blank
 * `admin_pass` carry-over below, unmaskSecrets, the login a push adopts).
 */
export async function fetchNodeConfig(db: Queryable, ring: KeyRing, hub: AgentHub, nodeId: string, secrets: boolean,
  allowStored = true, log?: Log): Promise<ConfigRevision> {
  const n = await getNodeRow(db, nodeId);
  if (!n) throw notFound();
  let failure: unknown = null;
  try {
    if (allowStored && !n.online && (await latestRow(db, "node", nodeId))) {
      throw new HttpError(423, "offline", `the unit is offline (last seen ${iso(n.last_seen_at)})`);
    }
    const cfg = (await nodeJson(hub, ring, db, n, { method: "GET", path: "/api/config", timeoutMs: 10_000 }, log)) as Json;
    // the board blanks its admin password: keep the stored one so the revision stays complete
    const latest = await latestRow(db, "node", nodeId);
    const prev = latest ? (decryptSecrets(ring, latest.config, NODE_SECRET_PATHS) as Json) : null;
    const sys = cfg["sys"] as Json | undefined;
    const prevPass = (prev?.["sys"] as Json | undefined)?.["admin_pass"];
    if (sys && sys["admin_pass"] === "" && typeof prevPass === "string") sys["admin_pass"] = prevPass;
    const rev = nodeRevision(ring, cfg);
    await storeRevision(db, ring, "node", nodeId, rev, cfg, "node", null, null);
    await exec(db, "UPDATE nodes SET config_rev = $2 WHERE id = $1", [nodeId, rev]);
  } catch (e) {
    if (!allowStored) throw e;
    failure = e;
  }
  const r = await latestRevision(db, ring, "node", nodeId, secrets);
  if (!r) throw failure ?? new HttpError(423, "offline", "the unit is not reachable and no configuration is stored yet");
  if (failure) r.fetchError = failure instanceof Error && failure.message ? failure.message : "the unit could not be read";
  return r;
}

/** The message of a board's error answer ({"ok":false,"error":"…"} or plain text). */
export function boardError(text: string): string {
  try {
    const j = JSON.parse(text) as Json;
    for (const k of ["error", "msg", "message"]) if (typeof j[k] === "string") return j[k] as string;
  } catch {
    /* plain text */
  }
  return text.slice(0, 500);
}

/**
 * The admin login a pushed config gives the board when it differs from the one known: [prev] and [next] are
 * clear configs (on the board an empty `admin_pass` means "unchanged"), [cur] the login stored for the node.
 * Null when nothing changes, or when the new password is not known.
 */
export function changedBoardLogin(prev: Json, next: Json, cur: { user: string; pass: string } | undefined): { user: string; pass: string } | null {
  const val = (cfg: Json, k: string): string | null => {
    const sys = cfg["sys"];
    const v = sys && typeof sys === "object" && !Array.isArray(sys) ? (sys as Json)[k] : undefined;
    return typeof v === "string" && v !== "" ? v : null;
  };
  const newUser = val(next, "admin_user");
  const newPass = val(next, "admin_pass");
  const knownUser = cur?.user ?? val(prev, "admin_user");
  const knownPass = cur?.pass ?? val(prev, "admin_pass");
  if (!(newUser !== null && newUser !== knownUser) && !(newPass !== null && newPass !== knownPass)) return null;
  const pass = newPass ?? knownPass;
  return pass === null ? null : { user: newUser ?? knownUser ?? "admin", pass };
}

/**
 * The logins of a node around a config push: [cur] the one it runs (as the server knows it), [pending] one saved
 * for its next restart. [prev] and [next] are clear configs (an empty `admin_pass` keeps the saved one). Returns
 * the login the saved config holds after the push (undefined: not known), and whether it differs from [cur].
 */
export function boardLoginAfter(prev: Json, next: Json, cur: Login | undefined, pending: Login | undefined): { saved: Login | undefined; changed: boolean } {
  const before = pending ?? cur;
  const saved = changedBoardLogin(prev, next, before) ?? before;
  return { saved, changed: !!saved && !sameLogin(saved, cur) };
}

/**
 * The board now runs [login]: the server keeps it for its calls (no login is pending any more), and the phone
 * of a board on its USB gets it too (`rc32.login.set`, best effort: a failure is logged). [ifPending]: only
 * when the pending login stored is still this one (a 401 retry that raced with a newer push does nothing).
 */
async function adoptBoardLogin(db: Queryable, ring: KeyRing, hub: AgentHub, n: NodeRow, login: Login, log?: Log, ifPending?: string | null) {
  const changed = ifPending
    ? await exec(db, "UPDATE nodes SET credentials_enc = $2, pending_credentials_enc = NULL WHERE id = $1 AND pending_credentials_enc = $3",
      [n.id, encrypt(ring, JSON.stringify(login)), ifPending])
    : await exec(db, "UPDATE nodes SET credentials_enc = $2, pending_credentials_enc = NULL WHERE id = $1", [n.id, encrypt(ring, JSON.stringify(login))]);
  if (!changed) return;
  if (ifPending) {
    log?.info?.({ nodeId: n.id }, "the unit restarted with the admin login saved for it: the server uses that one now");
    await audit(db, { userId: null, action: "node.login.switched", targetType: "node", targetId: n.id,
      summary: `${n.name ?? n.hostname} restarted with the admin login saved for its next restart: the server${n.via_serial ? " and the phone" : ""} use it now` });
  }
  if (!n.via_serial || !n.via_device_id || !n.via_approved) return;
  try {
    await hub.request(n.via_device_id, "rc32.login.set", { serial: n.via_serial, user: login.user, pass: login.pass }, 10_000);
  } catch (e) {
    log?.warn({ err: e, nodeId: n.id, deviceId: n.via_device_id }, "could not give the phone the board's new admin login");
  }
}

/**
 * Saves [config] on the board (it reboots unless [apply] is false). Masked secrets = unchanged. Only through
 * a phone approved for the node (the config goes out with every password in clear): else 403 node_unapproved.
 * The board's admin login: applied now, the login its saved config holds becomes the node's login (the phone
 * of a USB board is told); saved for the next restart (apply=false), it is kept as pending and taken over when
 * the unit refuses the current one (nodeHttp).
 */
export async function pushNodeConfig(db: Queryable, ring: KeyRing, hub: AgentHub, nodeId: string, config: Json, apply: boolean,
  userId: string, comment: string | null, log?: Log): Promise<{ rev: string; message: string }> {
  const n = await getNodeRow(db, nodeId);
  if (!n) throw notFound();
  requireApprovedRoute(n);
  const latest = await latestRow(db, "node", nodeId);
  const previous = latest ? decryptSecrets(ring, latest.config, NODE_SECRET_PATHS) : {};
  let clear: Json;
  try {
    clear = unmaskSecrets(config, previous, NODE_SECRET_PATHS) as Json;
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  const res = await nodeHttp(hub, ring, n, {
    method: "POST", path: "/api/config", query: apply ? {} : { apply: "0" },
    body: JSON.stringify(clear), contentType: "application/json", timeoutMs: 15_000,
  }, { db, log });
  const text = res.body ?? "";
  if (res.status === 400) throw badRequest(`the unit refused the configuration: ${boardError(text)}`);
  if (res.status === 403) throw new HttpError(403, "node_forbidden", "this unit refuses admin calls from its uplink side (remote admin off)");
  if (res.status === 401) throw new HttpError(403, "node_auth", "the unit refused the login");
  if (res.status >= 300) throw new HttpError(502, "device_error", `the unit answered ${res.status}: ${text.slice(0, 300)}`);
  const rev = nodeRevision(ring, clear);
  await storeRevision(db, ring, "node", nodeId, rev, clear, "server", userId, comment);
  await exec(db, "UPDATE nodes SET config_rev = $2 WHERE id = $1", [nodeId, rev]);
  let message = apply ? "saved; the unit restarts to apply it" : "saved; applies at the next restart";
  try {
    const j = JSON.parse(text) as Json;
    if (typeof j["msg"] === "string" && j["msg"] !== "ok") message = apply && j["reboot"] === true ? `${j["msg"]}; the unit restarts to apply it` : String(j["msg"]);
  } catch {
    /* plain text */
  }
  // the logins as they are now (the call above may have switched to the pending one)
  const now = (await getNodeRow(db, nodeId)) ?? n;
  const cur = nodeAuth(ring, now);
  const pending = pendingNodeAuth(ring, now);
  const after = boardLoginAfter(previous as Json, clear, cur, pending);
  if (apply) {
    // the unit restarts into its saved config, with the login it holds
    if (after.changed) {
      await adoptBoardLogin(db, ring, hub, now, after.saved!, log);
      message += "; the server and the phone use the new admin login";
    } else if (pending) {
      await exec(db, "UPDATE nodes SET pending_credentials_enc = NULL WHERE id = $1", [nodeId]);
    }
  } else if (after.changed) {
    await exec(db, "UPDATE nodes SET pending_credentials_enc = $2 WHERE id = $1", [nodeId, encrypt(ring, JSON.stringify(after.saved))]);
    message += "; the unit takes the new admin login when it restarts, and the server and the phone switch to it then";
  } else if (pending) {
    // saved back to the login it runs: nothing pending any more
    await exec(db, "UPDATE nodes SET pending_credentials_enc = NULL WHERE id = $1", [nodeId]);
  }
  return { rev, message };
}

/** profile.select / network.enable changed the phone's config: store the result under the user who asked. */
export async function storeChangeResult(db: Queryable, ring: KeyRing, deviceId: string, data: unknown, userId: string, comment: string) {
  const r = configChangeResultSchema.safeParse(data);
  if (!r.success || !r.data.rev || !r.data.config) return;
  await storeRevision(db, ring, "device", deviceId, r.data.rev, r.data.config, "server", userId, comment);
  await exec(db, "UPDATE devices SET config_rev = $2 WHERE id = $1", [deviceId, r.data.rev]);
}

/* ---------------------------------------------------------------- startup */

/**
 * Run at startup, idempotent: encrypts secrets left in clear in stored revisions (a secret field added to the
 * secret paths later, e.g. `lora.link.key`), and gives rows older than migration 003 their revision ids (a
 * node's plain SHA-256 rev is replaced by its HMAC id, also in nodes.config_rev). Returns what it changed.
 */
export async function secureStoredConfigs(db: Queryable, ring: KeyRing): Promise<{ encrypted: number; revIds: number }> {
  let encrypted = 0;
  let revIds = 0;
  for (const kind of ["device", "node"] as const) {
    const t = TABLES[kind];
    const paths = t.paths as SecretPath[];
    const rows = await many<{ id: number; config: Json }>(db, `SELECT id, config FROM ${t.table} WHERE ${clearSecretsSql("config", paths)}`);
    for (const r of rows) {
      await exec(db, `UPDATE ${t.table} SET config = $2 WHERE id = $1`, [r.id, JSON.stringify(encryptSecrets(ring, r.config, paths))]);
      encrypted++;
    }
  }
  const devRows = await many<{ id: number; rev: string }>(db, "SELECT id, rev FROM device_configs WHERE rev_id IS NULL");
  for (const r of devRows) {
    await exec(db, "UPDATE device_configs SET rev_id = $2 WHERE id = $1", [r.id, deviceRevisionId(ring, r.rev)]);
    revIds++;
  }
  const nodeRows = await many<{ id: number; node_id: string; rev: string; config: Json }>(db,
    "SELECT id, node_id, rev, config FROM node_configs WHERE rev_id IS NULL ORDER BY id");
  for (const r of nodeRows) {
    let rev: string;
    try {
      rev = nodeRevision(ring, decryptSecrets(ring, r.config, NODE_SECRET_PATHS));
    } catch {
      rev = revisionId(ring, "node", `legacy:${r.rev}`); // a secret of a key no longer configured
    }
    await exec(db, "UPDATE node_configs SET rev = $2, rev_id = $2 WHERE id = $1", [r.id, rev]);
    await exec(db, "UPDATE nodes SET config_rev = $3 WHERE id = $1 AND config_rev = $2", [r.node_id, r.rev, rev]);
    revIds++;
  }
  return { encrypted, revIds };
}
