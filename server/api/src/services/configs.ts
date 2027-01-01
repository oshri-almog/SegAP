/* Config revisions of phones (SegAP config.json) and nodes (HaLowRouter /api/config). */
import type {
  ConfigDiff, ConfigRevision, GuardHit, GuardRule, MgmtCaps, NodeConfigPutResult, NodeHttpArgs, NodeHttpResult, NodePending, RevisionSummary,
} from "@segap/shared";
import {
  CONFIRM_S_DEFAULT, configChangeResultSchema, configGetResultSchema, configPutResultSchema, diffConfig, getPath, guardHits, partialDocument,
  SECRET_MASK, sendablePath, unacknowledged,
} from "@segap/shared";
import { MGMT_SECRET_PATHS } from "@segap/shared/mgmt";
import type { AgentHub } from "../agents/hub.js";
import {
  canonicalJson, clearSecretsSql, decrypt, decryptSecrets, deviceRevisionId, encrypt, encryptSecrets, maskSecrets, NODE_SECRET_PATHS,
  nodeRevision, revisionId, SEGAP_SECRET_PATHS, unmaskSecrets, type KeyRing, type SecretPath,
} from "../crypto.js";
import { exec, iso, many, one, type Queryable } from "../db.js";
import { audit } from "../audit.js";
import { parseStatus } from "../halow.js";
import { ConnectionLost, HOTSPOT_TIMEOUT_MS } from "../agents/hub.js";
import { badRequest, HttpError, notFound } from "../http.js";
import { bootNow } from "./boot.js";
import { loginGiven, loginRenewed, loginUsed } from "./loginHolders.js";
import { keyMismatch, mgmtCapable, mgmtCapsOf, mgmtState, statusMgmtParams, statusMgmtSet, toPending, type PendingRow } from "./manage.js";
import { encryptSecretFields, mgmtKey, readMgmt, relay, routeOf, routeSigns, signedCall } from "./mgmt.js";
import { getNodeRow, nodeRoute, ownedProblem, ownerOf, type NodeRow } from "./nodes.js";

type Json = Record<string, unknown>;

/** How long a device may take to come back when a change cut its connection: Tailscale over another uplink, 10 to 20 s. */
const BACK_MS = 60_000;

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
  /** node_configs: the unit's own id of this content (GET /api/config `rev`, HaLowRouter 1.9), when known. */
  unit_rev?: string | null;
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

export async function latestRow(db: Queryable, kind: Kind, id: string): Promise<RevRow | null> {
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
  source: "device" | "server" | "node", userId: string | null, comment: string | null, unitRev: string | null = null): Promise<boolean> {
  if (kind === "device") {
    const problem = phoneConfigProblem(config);
    if (problem) throw new HttpError(502, "device_error", `the phone sent a configuration the server cannot read: ${problem}`);
  }
  const latest = await latestRow(db, kind, id);
  if (latest && latest.rev === rev && source !== "server") {
    // the same content: the unit's own id of it may have come only now
    if (kind === "node" && unitRev && latest.unit_rev !== unitRev) await exec(db, "UPDATE node_configs SET unit_rev = $2 WHERE id = $1", [latest.id, unitRev]);
    return false;
  }
  const t = TABLES[kind];
  if (kind === "node") {
    await exec(db,
      `INSERT INTO node_configs (node_id, rev, rev_id, config, source, user_id, comment, unit_rev) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, rev, rev, JSON.stringify(encryptSecrets(ring, config, t.paths as SecretPath[])), source, userId, comment, unitRev]);
    return true;
  }
  await exec(db,
    `INSERT INTO ${t.table} (${t.key}, rev, rev_id, config, source, user_id, comment) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, rev, deviceRevisionId(ring, rev), JSON.stringify(encryptSecrets(ring, config, t.paths as SecretPath[])), source, userId, comment]);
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
    if (canonicalJson(a["acl"]) !== canonicalJson(b["acl"])) parts.push("access policy share");
    const skip = new Set(["groups", "profiles", "staticLeases", "usbLinks", "blockedMacs", "activeProfile", "acl"]);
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
 * The device takes no change now (`busy`): an ESP32 board in safe mode runs the configuration from before the last
 * change, or tries one. Not a refusal: the change waits, and is sent again later.
 */
export const deviceBusy = (e: unknown): boolean => e instanceof HttpError && (e.details as { agentCode?: unknown } | undefined)?.agentCode === "busy";
/** What to say about it. Its "try again in 120 s" is left out: the server does that by itself. */
export const waitsText = (e: unknown): string => `waits: ${(e instanceof Error ? e.message : String(e)).replace(/:? try again in \d+ s$/, "")}`.slice(0, 2000);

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
  baseRev: string, userId: string | null, comment: string | null, opts: { serverBase?: boolean } = {}): Promise<{ rev: string; applied: boolean }> {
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
  const put = (b: string) => hub.request(deviceId, "config.put", { config: clear, baseRev: b }, HOTSPOT_TIMEOUT_MS);
  // A change of the uplinks or of what is shared on the tailnet can cut the connection before the answer is there. It isn't
  // lost by that: a device that runs it comes back with it.
  const afterLoss = async (e: unknown): Promise<unknown> => {
    if (!(e instanceof ConnectionLost) || !(await hub.back(deviceId, BACK_MS))) throw e;
    const now = configGetResultSchema.safeParse(await hub.request(deviceId, "config.get", {}).catch(() => null));
    if (!now.success) throw e;
    if (now.data.rev === base) return put(base);
    const masked = (c: unknown) => canonicalJson(maskSecrets(c as Json, SEGAP_SECRET_PATHS));
    if (masked(now.data.config) !== masked(clear)) throw e;
    return { rev: now.data.rev, applied: true };
  };
  /** The phone's answer to a conflict: its current config and rev (when it sent them). */
  const conflictOf = (e: unknown) => (e instanceof HttpError && e.code === "conflict"
    ? (e.details as { details?: { config?: Json; rev?: string } } | undefined)?.details ?? {} : null);
  let answer: unknown;
  try {
    try {
      answer = await put(base).catch(afterLoss);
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
 * An HTTP call to a node through the phone it is reachable from, with Basic auth (the path before HaLowRouter 1.9;
 * signed calls: services/mgmt.ts). The stored login goes along only when that phone is approved for the node
 * (`via_approved`); otherwise the phone uses the login it keeps itself. With [opts.db]: a 401 while a login is
 * pending (saved with apply=0, the unit has restarted since) is retried with the pending login, which becomes the
 * node's login when the unit takes it (the phone of a USB board is told).
 */
export async function nodeHttp(hub: AgentHub, ring: KeyRing, n: NodeRow, call: Omit<NodeHttpArgs, "target">,
  opts: NodeHttpOptions = {}): Promise<NodeHttpResult> {
  const route = routeOf(n);
  const send = async (auth: Login | undefined) => {
    if (auth && opts.db && hub.isOnline(route.deviceId)) await loginUsed(opts.db, n.id, route.deviceId);
    return relay(hub, route, { ...call, ...(auth ? { auth } : {}) });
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
 * Which path a call to unit [n] takes now: `signed` (paired, firmware with signed management, a phone that relays
 * signed calls), else `basic` (the unit's login). A paired unit off a phone's USB whose phone cannot relay signed calls
 * is refused (409 agent_unsigned): from its uplink side a 1.9 unit takes only signed calls.
 */
export function callPath(hub: AgentHub, n: NodeRow): "signed" | "basic" {
  if (!n.mgmt_key_enc || !mgmtCapable(n) || keyMismatch(n)) return "basic";
  const route = nodeRoute(n);
  if (route && routeSigns(hub, route)) return "signed";
  if (n.via_serial) return "basic";
  throw new HttpError(409, "agent_unsigned",
    `${n.via_device_name ?? "the phone"} (the phone or router this unit is reached through) can't relay signed calls yet: update SegAP ` +
    "or segapd there");
}

export interface UnitCall {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
  /** JSON text; POST only. */
  body?: string;
  timeoutMs?: number;
  dangerous?: boolean;
}

export interface UnitAnswer {
  status: number;
  body: string;
  signed: boolean;
}

/** A call to unit [n] by the path it takes now ([callPath]): signed (the answer's signature checked), or Basic. */
export async function unitCall(hub: AgentHub, ring: KeyRing, db: Queryable, n: NodeRow, call: UnitCall, log?: Log): Promise<UnitAnswer> {
  if (callPath(hub, n) === "signed") {
    const r = await signedCall(db, ring, hub, n, call, log);
    return { status: r.status, body: r.body, signed: true };
  }
  const res = await nodeHttp(hub, ring, n, {
    method: call.method, path: call.path, ...(call.query ? { query: call.query } : {}), timeoutMs: call.timeoutMs ?? 10_000,
    ...(call.method === "POST" ? { body: call.body ?? "", ...(call.body ? { contentType: "application/json" } : {}) } : {}),
    ...(call.dangerous ? { dangerous: true } : {}),
  }, { db, log });
  return { status: res.status, body: res.body ?? (res.bodyB64 ? Buffer.from(res.bodyB64, "base64").toString("utf8") : ""), signed: false };
}

/**
 * The error a unit's refusal [r] is, or null when it is not one (status below 400). A Basic call refused from the
 * uplink side (403 "WAN") marks the unit not manageable that way.
 */
async function refusal(db: Queryable, n: NodeRow, r: UnitAnswer): Promise<HttpError | null> {
  if (!r.signed && r.status === 403 && /WAN/i.test(r.body)) {
    await exec(db, "UPDATE nodes SET manageable = false WHERE id = $1", [n.id]);
    return mgmtCapable(n)
      ? new HttpError(409, "node_unpaired", "this unit takes admin calls from its uplink side only signed (HaLowRouter 1.9), and the server holds " +
        "no key it has: an admin pairs it on its page")
      : new HttpError(403, "node_forbidden", "this unit refuses admin calls from its uplink side: it needs HaLowRouter 1.9 (signed management; " +
        "then pair it here), or remote admin on (for bench units only)");
  }
  if (r.status === 401) return new HttpError(403, "node_auth", "the unit refused the login: set its admin login on the node page");
  if (r.status >= 400) return new HttpError(502, "device_error", `the unit answered ${r.status}: ${r.body.slice(0, 300)}`);
  return null;
}

/**
 * A node's answer as JSON, or an error that says why not. Only through a phone approved for the node (else 403
 * node_unapproved): these are the admin calls of the UI (configuration, actions), and what such a phone answered
 * could not be trusted either.
 */
export async function nodeJson(hub: AgentHub, ring: KeyRing, db: Queryable, n: NodeRow, call: UnitCall, log?: Log): Promise<unknown> {
  requireApprovedRoute(n);
  const r = await unitCall(hub, ring, db, n, call, log);
  const err = await refusal(db, n, r);
  if (err) throw err;
  if (!r.signed && !n.via_serial) await exec(db, "UPDATE nodes SET manageable = true WHERE id = $1 AND NOT manageable", [n.id]);
  if (!r.body) return {};
  try {
    return JSON.parse(r.body);
  } catch {
    return { text: r.body };
  }
}

/**
 * Secrets of a unit's configuration as it reads back ([cfg]: HaLowRouter blanks `sys.admin_pass`, and from 1.9 every
 * secret, with a `<field>_set` flag) filled in from [known] (secrets in clear): the stored revision stays complete. A
 * blank secret whose flag says it is not set stays blank (the unit has none).
 */
export function carrySecrets(cfg: Json, known: Json | null): Json {
  if (!known) return cfg;
  const SECRETS: [string[], string | null][] = [
    [["sys", "admin_pass"], null], [["halow", "pass"], "pass_set"], [["wifi", "ap_pass"], "ap_pass_set"], [["wifi", "sta_pass"], "sta_pass_set"],
    [["lora", "link", "key"], "key_set"],
  ];
  const at = (o: unknown, steps: string[]): Json | null => {
    let cur: unknown = o;
    for (const s of steps) cur = cur && typeof cur === "object" && !Array.isArray(cur) ? (cur as Json)[s] : undefined;
    return cur && typeof cur === "object" && !Array.isArray(cur) ? (cur as Json) : null;
  };
  for (const [steps, flag] of SECRETS) {
    const parent = at(cfg, steps.slice(0, -1));
    const last = steps[steps.length - 1]!;
    const prev = at(known, steps.slice(0, -1))?.[last];
    if (!parent || parent[last] !== "" || typeof prev !== "string" || prev === "") continue;
    if (flag === null || parent[flag] === true) parent[last] = prev;
  }
  return cfg;
}

/** [base] with the leaves of [known] set over it (both secrets in clear). */
export function mergeKnown(base: Json, known: Json): Json {
  const out = structuredClone(base);
  const walk = (dst: Json, src: Json) => {
    for (const [k, v] of Object.entries(src)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        if (!dst[k] || typeof dst[k] !== "object" || Array.isArray(dst[k])) dst[k] = {};
        walk(dst[k] as Json, v as Json);
      } else dst[k] = v;
    }
  };
  walk(out, known);
  return out;
}

/**
 * The passwords the ESP32 device of a board gives it, out of that device's configuration: [parts] is what it says it sets
 * there (`owns`). Without this the server would go on with the password from before, show it, and hand it to units that
 * join. null: it sets one that the server doesn't know (the device keeps it to itself); absent: nothing is set.
 */
export function ownerPasswords(device: Json, serial: string, parts: readonly string[]): { halow?: string | null; wifi?: string | null } {
  const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x): x is Json => !!x && typeof x === "object") : []);
  const pass = (v: unknown): string | null => (typeof v === "string" && v !== "" && v !== SECRET_MASK ? v : null);
  const link = list(device["usbLinks"]).find((l) => l["serial"] === serial);
  if (!link) return {};
  const network = (radio: string) => list(device["groups"]).find((g) => g["enabled"] !== false && Array.isArray(g["on"]) && g["on"].includes(`${radio}:${String(link["id"])}`));
  const out: { halow?: string | null; wifi?: string | null } = {};
  const halow = link["halow"] && typeof link["halow"] === "object" ? (link["halow"] as Json) : null;
  const owned = (section: string) => parts.some((p) => p === section || p.startsWith(`${section}.`));
  if (halow && halow["open"] !== true && halow["mode"] !== "off" && owned("halow")) {
    out.halow = halow["password"] ? pass(halow["password"]) : pass(network("halow")?.["password"]);
  }
  const wifi = network("wifi");
  if (wifi && owned("wifi")) out.wifi = pass(wifi["password"]);
  return out;
}

/** [stored] (a unit's configuration with its secrets) with the passwords its ESP32 device gives it in place of older ones. */
async function withOwnerPasswords(db: Queryable, ring: KeyRing, n: NodeRow, stored: Json | null): Promise<Json | null> {
  const o = ownerOf(n);
  const row = o && n.via_serial ? await latestRow(db, "device", o.deviceId) : null;
  if (!o || !row) return stored;
  const p = ownerPasswords(decryptSecrets(ring, row.config, SEGAP_SECRET_PATHS) as Json, n.via_serial!, o.parts);
  const out = structuredClone(stored ?? {});
  for (const [section, key, v] of [["halow", "pass", p.halow], ["wifi", "ap_pass", p.wifi]] as const) {
    if (v === undefined) continue;
    const at = { ...((out[section] as Json | undefined) ?? {}) };
    if (v === null) delete at[key]; else at[key] = v;
    out[section] = at;
  }
  return out;
}

/**
 * Keeps secrets the server learned without reading them from the unit ([known]: a new admin or AP password set over
 * USB) in the node's stored revision: read back from the unit with them carried in, else (the unit restarting, not
 * reachable) a revision of the stored configuration with them set (its unit rev unknown). Best effort.
 */
export async function keepKnownSecrets(db: Queryable, ring: KeyRing, hub: AgentHub, nodeId: string, known: Json, log?: Log): Promise<void> {
  try {
    await fetchNodeConfig(db, ring, hub, nodeId, false, false, log, known);
    return;
  } catch (e) {
    log?.warn({ err: e, nodeId }, "could not read a unit back after new secrets were set: keeping them on the stored configuration");
  }
  const latest = await latestRow(db, "node", nodeId);
  if (!latest) return;
  const config = mergeKnown(decryptSecrets(ring, latest.config, NODE_SECRET_PATHS) as Json, known);
  const rev = nodeRevision(ring, config);
  await storeRevision(db, ring, "node", nodeId, rev, config, "node", null, "secrets set over USB (Prepare for management)");
  await exec(db, "UPDATE nodes SET config_rev = $2 WHERE id = $1", [nodeId, rev]);
}

/** Takes the unit's own `rev` out of a configuration it sent (HaLowRouter 1.9): the config, and the rev. */
export function splitUnitRev(cfg: Json): { config: Json; unitRev: string | null } {
  const unitRev = typeof cfg["rev"] === "string" ? cfg["rev"] : null;
  if ("rev" in cfg) delete cfg["rev"];
  return { config: cfg, unitRev };
}

/** Stores a configuration read from the unit ([cfg] as it came) as the node's revision: secrets carried, its rev kept. */
async function storeUnitConfig(db: Queryable, ring: KeyRing, nodeId: string, cfg: Json, known: Json | null, source: "node" | "server",
  userId: string | null, comment: string | null): Promise<{ rev: string; unitRev: string | null }> {
  const { config, unitRev } = splitUnitRev(cfg);
  carrySecrets(config, known);
  const rev = nodeRevision(ring, config);
  await storeRevision(db, ring, "node", nodeId, rev, config, source, userId, comment, unitRev);
  await exec(db, "UPDATE nodes SET config_rev = $2, unit_rev = coalesce($3, unit_rev) WHERE id = $1", [nodeId, rev, unitRev]);
  return { rev, unitRev };
}

/**
 * Reads the node's config from the board (stored as a revision when new). When the board cannot be read (its
 * phone offline, the unit offline or refusing, a timeout…) and [allowStored], the last stored revision is
 * returned with `fetchError` saying why; the error is thrown only when nothing is stored. A unit nothing has
 * reported for minutes is not asked when a copy is stored (it would only cost a timeout).
 * [allowStored] false (for a change made on top of it): the board's current config or the error.
 * Through a phone not approved for the node the board is not read at all (node_unapproved, see nodeJson): what
 * such a phone answers never becomes a stored revision, so it is never the base of a later push (the blank
 * secrets carried over below, unmaskSecrets, the login a push adopts). A unit with signed management is asked for
 * its saved configuration (`saved=1`: the one a change merges onto while a restart is pending).
 */
export async function fetchNodeConfig(db: Queryable, ring: KeyRing, hub: AgentHub, nodeId: string, secrets: boolean,
  allowStored = true, log?: Log, known?: Json): Promise<ConfigRevision> {
  const n = await getNodeRow(db, nodeId);
  if (!n) throw notFound();
  let failure: unknown = null;
  try {
    if (allowStored && !n.online && (await latestRow(db, "node", nodeId))) {
      throw new HttpError(423, "offline", `the unit is offline (last seen ${iso(n.last_seen_at)})`);
    }
    const cfg = (await nodeJson(hub, ring, db, n, {
      method: "GET", path: "/api/config", ...(mgmtCapable(n) ? { query: { saved: "1" } } : {}), timeoutMs: 10_000,
    }, log)) as Json;
    // the board blanks its secrets: keep the stored ones so the revision stays complete
    let latest = await latestRow(db, "node", nodeId);
    if (latest && typeof cfg["rev"] === "string" && latest.unit_rev !== cfg["rev"]) {
      // back to a configuration stored before (a change that reverted): its passwords, not the reverted change's
      latest = (await one<RevRow>(db, `SELECT c.*, NULL AS username FROM node_configs c WHERE c.node_id = $1 AND c.unit_rev = $2 ORDER BY c.id DESC LIMIT 1`,
        [nodeId, cfg["rev"]])) ?? latest;
    }
    const stored = await withOwnerPasswords(db, ring, n, latest ? (decryptSecrets(ring, latest.config, NODE_SECRET_PATHS) as Json) : null);
    // secrets the server learned another way (a phone's "Prepare for management") win over the stored ones
    const prev = known ? mergeKnown(stored ?? {}, known) : stored;
    await storeUnitConfig(db, ring, nodeId, cfg, prev, "node", null, null);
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
export async function adoptBoardLogin(db: Queryable, ring: KeyRing, hub: AgentHub, n: NodeRow, login: Login, log?: Log, ifPending?: string | null) {
  const changed = ifPending
    ? await exec(db, "UPDATE nodes SET credentials_enc = $2, pending_credentials_enc = NULL WHERE id = $1 AND pending_credentials_enc = $3",
      [n.id, encrypt(ring, JSON.stringify(login)), ifPending])
    : await exec(db, "UPDATE nodes SET credentials_enc = $2, pending_credentials_enc = NULL WHERE id = $1", [n.id, encrypt(ring, JSON.stringify(login))]);
  if (!changed) return;
  await loginRenewed(db, n.id);
  if (ifPending) {
    log?.info?.({ nodeId: n.id }, "the unit restarted with the admin login saved for it: the server uses that one now");
    await audit(db, { userId: null, action: "node.login.switched", targetType: "node", targetId: n.id,
      summary: `${n.name ?? n.hostname} restarted with the admin login saved for its next restart: the server${n.via_serial ? " and the phone" : ""} use it now` });
  }
  if (!n.via_serial || !n.via_device_id || !n.via_approved) return;
  try {
    // before it goes out: the phone may have it whatever it answers
    if (hub.isOnline(n.via_device_id)) await loginGiven(db, n.id, n.via_device_id, "prepared");
    await hub.request(n.via_device_id, "rc32.login.set", { serial: n.via_serial, user: login.user, pass: login.pass }, 10_000);
  } catch (e) {
    log?.warn({ err: e, nodeId: n.id, deviceId: n.via_device_id }, "could not give the phone the board's new admin login");
  }
}

/* ---------------------------------------------------------------- pushing a change */

export interface PushOptions {
  /** false: saved on the unit for its next restart (apply=0). */
  apply: boolean;
  userId: string;
  comment: string | null;
  log?: Log;
  /** The guard rules the operator acknowledged. */
  acknowledge?: readonly string[];
  /** Rules the request itself stands for (POST /nodes/:id/bases sets the BASE order: halow-bases). */
  implied?: readonly GuardRule[];
  /** Revert timer (signed units with commit-confirm); default CONFIRM_S_DEFAULT when a guard rule is hit. */
  confirmS?: number;
  /** With a revert timer: the server confirms once it read the change back (default true). */
  autoConfirm?: boolean;
  /** The change is a step of this job (services/jobs.ts); `hold`: the job confirms it, not the confirmer. */
  job?: { id: string; hold: boolean };
}

/** What a save of [config] on unit [n] would do: the paths, the guard rules, how it is sent. */
export interface PushPlan {
  previous: Json;
  /** [config] with masked secrets filled in from [previous]. */
  clear: Json;
  diff: ConfigDiff;
  guard: GuardHit[];
  path: "signed" | "basic";
  caps: MgmtCaps | null;
  sends: "partial" | "whole";
  /** The key paths sent. */
  sent: string[];
  /** signed: the partial document (secrets in clear; encrypted when sent). */
  partial: Json | null;
  /** The revert timer, or null. */
  confirmS: number | null;
}

/** What the unit itself said within this long counts as its state now (its pending change, its firmware verify). */
const FRESH_MS = 120_000;
const fresh = (at: string | undefined) => !!at && Date.now() - Date.parse(at) < FRESH_MS;

/**
 * Why no change may go to the unit now (409 node_pending_confirm), or null: a change of the server's waits for its
 * confirm (or a firmware install for its verify), or the unit itself said lately that one does.
 */
export function pendingBlock(n: NodeRow, jobId?: string): HttpError | null {
  if (n.job && n.job.id !== jobId) {
    return new HttpError(409, "node_in_job", `this unit is in job #${n.job.id} (${n.job.kind}): no other change until it is over`, { jobId: n.job.id });
  }
  const p = n.pending as { finished_at: string | null; kind: string } | null;
  const open = !!p && p.finished_at == null;
  const st = mgmtState(n);
  // a report read before the server's last change ended says nothing about now
  const after = (at: string | undefined) => fresh(at) && (!p?.finished_at || Date.parse(at!) > Date.parse(p.finished_at));
  const unitConfig = !!st.configPending && after(st.statusAt);
  const unitFw = !!st.fwup?.pendingVerify && after(st.fwup.at);
  if (!open && !unitConfig && !unitFw) return null;
  const fw = open ? p!.kind === "firmware" : unitFw && !unitConfig;
  return new HttpError(409, "node_pending_confirm", fw
    ? "the unit's new firmware is waiting for its verify: no change until it is kept or rolled back"
    : "a change is waiting for its confirm on this unit: confirm it or revert it first");
}

/** [cfg] without the keys a unit only reports (`rev`, the `*_set` flags of masked secrets), for a whole-document save. */
export function stripUnitKeys(cfg: Json): Json {
  const out = structuredClone(cfg);
  delete out["rev"];
  const walk = (o: unknown) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) return;
    for (const k of Object.keys(o as Json)) {
      if (/_set$/.test(k) && typeof (o as Json)[k] === "boolean") delete (o as Json)[k];
      else walk((o as Json)[k]);
    }
  };
  walk(out);
  return out;
}

/** Plans a save of [config] (masked secrets = unchanged) on node [n] ([PushPlan]); refuses what cannot be sent. */
export async function planPush(db: Queryable, ring: KeyRing, hub: AgentHub, n: NodeRow, config: Json, confirmS: number | undefined, log?: Log): Promise<PushPlan> {
  const latest = await latestRow(db, "node", n.id);
  const previous = (latest ? decryptSecrets(ring, latest.config, NODE_SECRET_PATHS) : {}) as Json;
  let clear: Json;
  try {
    clear = unmaskSecrets(config, previous, NODE_SECRET_PATHS) as Json;
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  const path = callPath(hub, n);
  let caps = mgmtCapsOf(n);
  if (path === "signed" && !caps) {
    // a unit paired over HaLow before the server read its status: ask it now
    await readUnitStatus(db, ring, hub, n, log).catch(() => null);
    caps = mgmtCapsOf((await getNodeRow(db, n.id)) ?? n);
  }
  const diff = diffConfig(previous, clear);
  const changed = diff.changed.filter(sendablePath);
  const guard = guardHits(changed, { board: n.board, before: previous, after: clear });
  if (path === "basic") {
    if (confirmS !== undefined) throw badRequest("a revert timer needs signed management (HaLowRouter 1.9, paired with this server)");
    return { previous, clear, diff, guard, path, caps, sends: "whole", sent: changed, partial: null, confirmS: null };
  }
  // a masked secret sent back blank means "unchanged" on the unit: it is not sent (an open network has its own flag)
  const secretBlank = (p: string) => (MGMT_SECRET_PATHS as readonly string[]).includes(p) && getPath(clear, p) === "";
  const { doc, paths } = partialDocument(clear, changed.filter((p) => !secretBlank(p)));
  if (!caps?.enc && paths.some((p) => (MGMT_SECRET_PATHS as readonly string[]).includes(p))) {
    throw badRequest("this unit cannot take encrypted secrets, and the server never sends one in clear");
  }
  if (confirmS !== undefined && !caps?.confirm) throw badRequest("this unit has no revert timer (commit-confirm)");
  const timer = caps?.confirm ? (confirmS ?? (guard.length ? CONFIRM_S_DEFAULT : null)) : null;
  return { previous, clear, diff, guard, path, caps, sends: "partial", sent: paths, partial: doc, confirmS: timer };
}

/** Refuses (409 guard_unacknowledged) a change that hits a guard rule the request did not acknowledge. */
export function requireAcknowledged(plan: PushPlan, acknowledge: readonly string[] | undefined, implied: readonly string[] = []) {
  const missing = unacknowledged(plan.guard, [...(acknowledge ?? []), ...implied]);
  if (!missing.length) return;
  throw new HttpError(409, "guard_unacknowledged",
    `this change needs an acknowledgement: it ${missing.map((h) => h.reason.replace(/:.*/, "")).join("; it ")}. Send it again with acknowledge: ` +
    `[${missing.map((h) => `"${h.rule}"`).join(", ")}]`, { guard: missing });
}

/** A signed GET /api/status of unit [n], stored like a polled status (its sys.caps and management state included). */
export async function readUnitStatus(db: Queryable, ring: KeyRing, hub: AgentHub, n: NodeRow, log?: Log): Promise<Json | null> {
  const r = await signedCall(db, ring, hub, n, { method: "GET", path: "/api/status", timeoutMs: 8_000 }, log);
  if (r.status !== 200 || !r.json || typeof r.json !== "object") return null;
  await storeSignedStatus(db, n.id, r.json as Json);
  return r.json as Json;
}

/**
 * What a unit's signed status says about its management and capabilities (nodes.caps, nodes.mgmt, a pending restart),
 * and its board, HaLow backend and firmware (signed: the unit's own words, also for a unit no phone polls).
 */
export async function storeSignedStatus(db: Queryable, nodeId: string, raw: Json): Promise<void> {
  const st = parseStatus(raw);
  if (!st) return;
  await exec(db, `UPDATE nodes SET ${statusMgmtSet(2, 3, 4)}, board = coalesce($5, board), backend = coalesce($6, backend), fw = coalesce($7, fw) WHERE id = $1`,
    [nodeId, ...statusMgmtParams(st), st.board, st.backend, st.fw]);
}

/** The unit holds (or no longer holds) a saved change for its next restart. */
export async function setRestartPending(db: Queryable, nodeId: string, on: boolean): Promise<void> {
  await exec(db, "UPDATE nodes SET restart_pending = $2, restart_pending_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1", [nodeId, on]);
}

/**
 * Saves [config] on the board (masked secrets = unchanged). Only through a phone approved for the node (else 403
 * node_unapproved). Refused while a change waits for its confirm (409 node_pending_confirm), and when it hits a guard
 * rule the request did not acknowledge (409 guard_unacknowledged).
 *
 * Signed (HaLowRouter 1.9, paired): only what changed is sent, by key path (arrays whole, a BASE with its name, never a
 * legacy wan.* key), secrets AES-GCM encrypted, with `if_rev` (the unit's rev of the stored base: 409 config_conflict
 * when the unit's moved) and a revert timer (`confirm_s`) when a guard rule is hit or asked for. The unit's saved
 * configuration is then read back and stored as the revision; with a timer, the change waits in node_config_pending
 * for the confirmer (services/confirmer.ts), which confirms once a signed read shows it.
 * Basic (older firmware, or a board on USB whose phone does not sign): the whole document, as before 1.9.
 *
 * The board's admin login: applied now (and no timer), the login its saved config holds becomes the node's login
 * (the phone of a USB board is told); saved for the next restart (apply=false), or waiting for its confirm, it is
 * kept as pending and taken over when the unit refuses the current one (nodeHttp), or when the change is confirmed.
 */
export async function pushNodeConfig(db: Queryable, ring: KeyRing, hub: AgentHub, nodeId: string, config: Json, opts: PushOptions): Promise<NodeConfigPutResult> {
  const { apply, userId, comment, log } = opts;
  const n = await getNodeRow(db, nodeId);
  if (!n) throw notFound();
  requireApprovedRoute(n);
  const blocked = pendingBlock(n, opts.job?.id);
  if (blocked) throw blocked;
  const plan = await planPush(db, ring, hub, n, config, opts.confirmS, log);
  const owned = ownedProblem(n, plan.sent);
  if (owned) throw new HttpError(409, "node_owned", owned, { deviceId: ownerOf(n)!.deviceId, parts: ownerOf(n)!.parts });
  requireAcknowledged(plan, opts.acknowledge, opts.implied);
  const { previous, clear } = plan;
  let rev: string;
  let message: string;
  let pending: NodePending | null = null;
  if (plan.path === "basic") {
    const res = await nodeHttp(hub, ring, n, {
      method: "POST", path: "/api/config", query: apply ? {} : { apply: "0" },
      body: JSON.stringify(stripUnitKeys(clear)), contentType: "application/json", timeoutMs: 15_000,
    }, { db, log });
    const text = res.body ?? "";
    if (res.status === 400) throw badRequest(`the unit refused the configuration: ${boardError(text)}`);
    if (res.status === 403) {
      throw mgmtCapable(n)
        ? new HttpError(409, "node_unpaired", "this unit takes changes from its uplink side only signed: an admin pairs it on its page")
        : new HttpError(403, "node_forbidden", "this unit refuses admin calls from its uplink side (it needs HaLowRouter 1.9, or remote admin on)");
    }
    if (res.status === 401) throw new HttpError(403, "node_auth", "the unit refused the login");
    if (res.status >= 300) throw new HttpError(502, "device_error", `the unit answered ${res.status}: ${text.slice(0, 300)}`);
    rev = nodeRevision(ring, clear);
    await storeRevision(db, ring, "node", nodeId, rev, clear, "server", userId, comment);
    await exec(db, "UPDATE nodes SET config_rev = $2 WHERE id = $1", [nodeId, rev]);
    message = apply ? "saved; the unit restarts to apply it" : "saved; applies at the next restart";
    try {
      const j = JSON.parse(text) as Json;
      if (typeof j["msg"] === "string" && j["msg"] !== "ok") message = apply && j["reboot"] === true ? `${j["msg"]}; the unit restarts to apply it` : String(j["msg"]);
    } catch {
      /* plain text */
    }
  } else {
    // the login the change carries waits for its confirm: kept as pending before the change is (the confirmer adopts it)
    const pre = boardLoginAfter(previous, clear, nodeAuth(ring, n), pendingNodeAuth(ring, n));
    const out = await pushSigned(db, ring, hub, n, plan, opts, pre.changed ? pre.saved ?? null : null);
    rev = out.rev;
    message = out.message;
    pending = out.pending;
  }
  // the logins as they are now (the call above may have switched to the pending one)
  const now = (await getNodeRow(db, nodeId)) ?? n;
  const cur = nodeAuth(ring, now);
  const pendingLogin = pendingNodeAuth(ring, now);
  const after = boardLoginAfter(previous, clear, cur, pendingLogin);
  if (apply && !pending) {
    // the unit restarts into its saved config, with the login it holds
    if (after.changed) {
      await adoptBoardLogin(db, ring, hub, now, after.saved!, log);
      message += "; the server and the phone use the new admin login";
    } else if (pendingLogin) {
      await exec(db, "UPDATE nodes SET pending_credentials_enc = NULL WHERE id = $1", [nodeId]);
    }
  } else if (after.changed) {
    // (with a pending change: written before it, unless the confirmer already settled it)
    if (!pending) await exec(db, "UPDATE nodes SET pending_credentials_enc = $2 WHERE id = $1", [nodeId, encrypt(ring, JSON.stringify(after.saved))]);
    message += pending
      ? "; the server switches to the new admin login once the change is confirmed"
      : "; the unit takes the new admin login when it restarts, and the server and the phone switch to it then";
  } else if (pendingLogin) {
    // saved back to the login it runs: nothing pending any more
    await exec(db, "UPDATE nodes SET pending_credentials_enc = NULL WHERE id = $1", [nodeId]);
  }
  if (plan.path === "basic") await setRestartPending(db, nodeId, !apply);
  return { rev, message, paths: plan.sent, pending, restartPending: !apply };
}

/** The signed half of [pushNodeConfig]: POST the partial document, read the unit back, open the pending change. */
async function pushSigned(db: Queryable, ring: KeyRing, hub: AgentHub, n: NodeRow, plan: PushPlan, opts: PushOptions, login: Login | null = null):
  Promise<{ rev: string; message: string; pending: NodePending | null }> {
  const { apply, userId, comment, log } = opts;
  const key = mgmtKey(ring, n)!;
  const latest = await latestRow(db, "node", n.id);
  const baseUnitRev = latest?.unit_rev ?? n.unit_rev;
  if (!plan.sent.length) return { rev: n.config_rev ?? nodeRevision(ring, plan.clear), message: "nothing to change: the unit has this configuration", pending: null };
  const { doc } = encryptSecretFields(key, plan.partial!);
  const query: Record<string, string> = {};
  if (plan.caps?.rev && baseUnitRev) query["if_rev"] = baseUnitRev;
  if (plan.confirmS) query["confirm_s"] = String(plan.confirmS);
  if (!apply) query["apply"] = "0";
  // the boot it runs now (with a revert timer): the confirmer tells the restart that applies the change by another boot id
  // (the open GET /api/mgmt; through a tunnel, which carries signed requests only, a signed status's sys.boot, HaLowRouter
  // 1.10; else the restart shows in the unit's uptime)
  const bootBefore = plan.confirmS ? await bootNow(db, ring, hub, n, log) : null;
  const r = await signedCall(db, ring, hub, n, { method: "POST", path: "/api/config", query, body: JSON.stringify(doc), timeoutMs: 20_000 }, log);
  const answer = (r.json && typeof r.json === "object" ? r.json : {}) as Json;
  if (r.status === 409) {
    // the unit's saved configuration moved: store what it has now, so a reload starts from it
    const fresh = await fetchNodeConfig(db, ring, hub, n.id, false, false, log).catch(() => null);
    throw new HttpError(409, "config_conflict", "the unit's configuration changed since it was loaded (on the unit itself, or by another change): reload and edit again",
      { rev: fresh?.rev ?? n.config_rev });
  }
  if (r.status === 400) throw badRequest(`the unit refused the configuration: ${boardError(r.body)}`, Array.isArray(answer["errors"]) ? answer["errors"] : undefined);
  if (r.status >= 300) throw new HttpError(502, "device_error", `the unit answered ${r.status}: ${r.body.slice(0, 300)}`);
  const reboot = apply && answer["reboot"] === true;
  // the unit's saved configuration, as it holds it now (unless it is restarting into it)
  let stored: { rev: string; unitRev: string | null } | null = null;
  if (!reboot) {
    try {
      const back = await signedCall(db, ring, hub, n, { method: "GET", path: "/api/config", query: { saved: "1" }, timeoutMs: 10_000 }, log);
      if (back.status === 200 && back.json && typeof back.json === "object") {
        stored = await storeUnitConfig(db, ring, n.id, back.json as Json, plan.clear, "server", userId, comment);
      }
    } catch (e) {
      log?.warn({ err: e, nodeId: n.id }, "could not read the unit's configuration back after a change");
    }
  }
  if (!stored) {
    const config = structuredClone(plan.clear);
    const unitRev = typeof answer["rev"] === "string" ? answer["rev"] : null;
    const rev = nodeRevision(ring, config);
    await storeRevision(db, ring, "node", n.id, rev, config, "server", userId, comment, unitRev);
    await exec(db, "UPDATE nodes SET config_rev = $2, unit_rev = coalesce($3, unit_rev) WHERE id = $1", [n.id, rev, unitRev]);
    stored = { rev, unitRev };
  }
  await setRestartPending(db, n.id, !apply);
  let message = typeof answer["msg"] === "string" && answer["msg"] !== "ok" ? String(answer["msg"]) : "saved";
  message += !apply ? "; it applies at the unit's next restart" : reboot ? "; the unit restarts to apply it" : "; applied";
  let pending: NodePending | null = null;
  if (plan.confirmS) {
    if (login) await exec(db, "UPDATE nodes SET pending_credentials_enc = $2 WHERE id = $1", [n.id, encrypt(ring, JSON.stringify(login))]);
    const revRow = await latestRow(db, "node", n.id);
    const row = await one<PendingRow>(db,
      `INSERT INTO node_config_pending (node_id, kind, state, auto_confirm, user_id, confirm_s, reboot, unit_rev, prev_unit_rev, revision_id,
                                        prev_revision_id, boot_before, paths, deadline, job_id, job_hold)
       VALUES ($1, 'config', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + make_interval(secs => $13), $14, $15)
       RETURNING *`,
      // saved for the next restart: it waits for that restart (a day at most here), then for its confirm
      [n.id, reboot || !apply ? "rebooting" : "verifying", opts.job?.hold ? false : opts.autoConfirm !== false, userId, plan.confirmS, reboot || !apply,
        stored.unitRev, baseUnitRev, revRow?.id ?? null, latest?.id ?? null, bootBefore, plan.sent,
        plan.confirmS + (reboot ? REBOOT_ALLOWANCE_S : !apply ? RESTART_WAIT_S : 0), opts.job?.id ?? null, opts.job?.hold ?? false]);
    pending = row ? toPending(row) : null;
    message += `; it reverts by itself ${plan.confirmS} s after ${apply ? "it applied" : "the restart that applies it"} unless confirmed` +
      `${opts.autoConfirm !== false ? " (the server confirms once it reads it back)" : ""}`;
  }
  return { rev: stored.rev, message, pending };
}

/** How long a unit may take to restart, on top of its revert timer, before the server counts the timer from then. */
export const REBOOT_ALLOWANCE_S = 120;
/** A change saved for the next restart with a revert timer: how long the server waits for that restart. */
export const RESTART_WAIT_S = 24 * 3600;

/** profile.select / network.enable changed the phone's config: store the result under the user who asked. */
/**
 * The device's hotspot engine state now (status.get), or null when it doesn't say: decisions to start or restart a
 * hotspot never go by telemetry, which at hello is still the previous session's.
 */
export async function liveEngineState(hub: AgentHub, deviceId: string): Promise<string | null> {
  try {
    const data = (await hub.request(deviceId, "status.get", {}, 15_000)) as Json | null;
    const st = ((data?.["phone"] as Json | undefined)?.["engine"] as Json | undefined)?.["state"];
    return typeof st === "string" ? st : null;
  } catch {
    return null;
  }
}

export async function storeChangeResult(db: Queryable, ring: KeyRing, deviceId: string, data: unknown, userId: string | null, comment: string) {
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
