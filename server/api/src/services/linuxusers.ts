/*
 * The passwords of SegAP's two accounts on Linux boards (shared/src/linuxusers.ts; PROTOCOL.md "Passwords on a Linux
 * board"): what each board reported, the requests waiting for it, and their delivery.
 *
 * - A password becomes a SHA-512-crypt hash at once (shacrypt.ts, a worker) and is forgotten. Its hash is stored encrypted
 *   and only while it waits: it is erased when the board has it, when it is cancelled or refused, and after 7 days.
 *   Neither ever reaches the audit log, the server's log, an error or an answer, except a generated password in the
 *   answer that made it.
 * - The newest change wins, wherever it was made. A request names the state it replaces (the board's record and change
 *   number, as the admin saw them); when the board is past it, the request is dropped ("changed") and an admin decides.
 *   The server never sets a password again by itself.
 * - Every request has an id (op) the board reports back, so a lost answer is told from a request that never arrived.
 * - A report is stored only if it is not older than the one before (noteUser): an event can wait here for the answer the
 *   board gave after it.
 * - Everything about one device runs one after the other (locked()); the state of a request changes only in SQL that
 *   names its op, so a cancelled or replaced request can't come back.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  CAP_LINUX, CAP_LINUX_PASSWD, LINUX_USERS, linuxUsersDataSchema,
  type LinuxBoardView, type LinuxPasswdSetArgs, type LinuxPasswordChoices, type LinuxPasswordError, type LinuxPasswordItem,
  type LinuxPasswordKind, type LinuxPasswordsResult, type LinuxUser, type LinuxUserReport, type LinuxUsersReport, type LinuxUserState,
  type LinuxUserView,
} from "@segap/shared";
import type { AgentConnection } from "../agents/hub.js";
import { audit } from "../audit.js";
import { background } from "../background.js";
import type { Ctx } from "../context.js";
import { decrypt, encrypt } from "../crypto.js";
import { exec, iso, many, one, tx, type Queryable } from "../db.js";
import { conflict, HttpError, notFound } from "../http.js";
import { ShaCryptWorker } from "../shacrypt.js";

/** Rounds: a generated password has 80 random bits, so its hash needs no slowing down (50 boards at once on a small server). */
export const ROUNDS: Record<LinuxPasswordKind, number> = { generated: 5_000, typed: 25_000 };
/** How long a hash waits for its board. */
export const WAIT_DAYS = 7;
const SEND_TIMEOUT_MS = 30_000;

/** The boards that have a row, or say they are Linux boards. */
const IS_BOARD = `d.deleted_at IS NULL AND d.platform = 'openwrt'
  AND ('${CAP_LINUX}' = ANY(d.caps) OR EXISTS (SELECT 1 FROM device_linux_users x WHERE x.device_id = d.id))`;

interface Row {
  device_id: string;
  user_name: LinuxUser;
  state: LinuxUserState | null;
  record: string | null;
  n: number | null;
  changed_by: string | null;
  changed_at: Date | null;
  op: string | null;
  refused: string | null;
  reported_at: Date | null;
  req_state: "preparing" | "waiting" | "failed" | null;
  req_op: string | null;
  req_prev_op: string | null;
  req_kind: LinuxPasswordKind | null;
  req_hash: string | null;
  req_record: string | null;
  req_n: number | null;
  req_by: string | null;
  req_at: Date | null;
  req_expires_at: Date | null;
  req_sent_at: Date | null;
  req_error: LinuxPasswordError | null;
  set_op: string | null;
  set_at: Date | null;
  set_by: string | null;
}

interface State {
  worker: ShaCryptWorker;
  /** The tail of each device's queue. */
  tails: Map<string, Promise<unknown>>;
  /** Requests whose hash is being made in this process: any other "preparing" row was left by a restart. */
  preparing: Set<string>;
  /** `<device> <user>` whose hash is on its way to the board now. */
  sending: Set<string>;
}
const states = new WeakMap<Ctx, State>();
function stateOf(ctx: Ctx): State {
  let s = states.get(ctx);
  if (!s) {
    s = { worker: new ShaCryptWorker(), tails: new Map(), preparing: new Set(), sending: new Set() };
    states.set(ctx, s);
  }
  return s;
}

/** Runs [fn] after everything else queued for [deviceId]. */
function locked<T>(ctx: Ctx, deviceId: string, fn: () => Promise<T>): Promise<T> {
  const { tails } = stateOf(ctx);
  const run = (tails.get(deviceId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined).then(() => {
    if (tails.get(deviceId) === tail) tails.delete(deviceId);
  });
  tails.set(deviceId, tail);
  return run;
}

const rowOf = (db: Queryable, deviceId: string, user: LinuxUser, forUpdate = false) =>
  one<Row>(db, `SELECT * FROM device_linux_users WHERE device_id = $1 AND user_name = $2${forUpdate ? " FOR UPDATE" : ""}`, [deviceId, user]);

/** Ends a request without a password set: its hash is erased, and [error] stays to be read until it is dismissed or replaced. */
const FAIL_SQL = `UPDATE device_linux_users SET req_state = 'failed', req_error = $4, req_hash = NULL
  WHERE device_id = $1 AND user_name = $2 AND req_op = $3 AND req_state IN ('preparing', 'waiting')`;

/** Why a request ended, as the audit log says it. */
const ERROR_TEXT: Record<LinuxPasswordError, string> = {
  changed: "it was changed on the board meanwhile",
  missing: "the board doesn't have this account",
  not_linux: "the device isn't a Linux board",
  expired: `the board didn't take it within ${WAIT_DAYS} days`,
  restart: "the server restarted while it was preparing it",
  key: "the server can't read it any more (its secret key changed)",
  board: "the board refused it",
  server: "the server could not prepare it",
};

async function nameOf(db: Queryable, deviceId: string): Promise<string> {
  return (await one<{ name: string }>(db, "SELECT name FROM devices WHERE id = $1", [deviceId]))?.name ?? "a removed device";
}

async function failRequest(ctx: Ctx, db: Queryable, r: Row, error: LinuxPasswordError): Promise<boolean> {
  const n = await exec(db, FAIL_SQL, [r.device_id, r.user_name, r.req_op, error]);
  if (!n) return false;
  await audit(db, { userId: r.req_by, action: "device.linux.password.failed", targetType: "device", targetId: r.device_id,
    summary: `${await nameOf(db, r.device_id)}: the password of ${r.user_name} was not sent: ${ERROR_TEXT[error]}`,
    details: { user: r.user_name, kind: r.req_kind, ok: false, error } });
  ctx.log.info({ deviceId: r.device_id, user: r.user_name, error }, "linux password not sent");
  return true;
}

/* ---------------------------------------------------------------- what a board reports */

/** Stores a board's report and settles what it says about the requests: carried out, or overtaken by a change on the board. */
async function noteReport(ctx: Ctx, deviceId: string, report: LinuxUsersReport, atHello = false): Promise<void> {
  for (const user of LINUX_USERS) await tx(ctx.db, (c) => noteUser(ctx, c, deviceId, user, report.record ?? null, report[user], atHello));
}

async function noteUser(ctx: Ctx, c: Queryable, deviceId: string, user: LinuxUser, record: string | null, u: LinuxUserReport, atHello: boolean): Promise<void> {
  await exec(c, "INSERT INTO device_linux_users (device_id, user_name) VALUES ($1, $2) ON CONFLICT DO NOTHING", [deviceId, user]);
  const r = (await rowOf(c, deviceId, user, true))!;
  if (!u.state || !record) {
    // the board can't read its record now (its helper is down): what it said before still stands
    await exec(c, "UPDATE device_linux_users SET refused = $3, reported_at = now() WHERE device_id = $1 AND user_name = $2", [deviceId, user, u.refused ?? "helper"]);
    return;
  }
  // within one connection the change number only rises: this event was sent before the answer that is stored already. At
  // hello a lower one is true (a card written back from an image)
  if (!atHello && r.record === record && r.n !== null && u.n < r.n) return;
  const at = u.at == null ? null : new Date(u.at);
  await exec(c,
    `UPDATE device_linux_users SET state = $3, record = $4, n = $5, changed_by = $6, changed_at = $7, op = $8, refused = $9, reported_at = now()
      WHERE device_id = $1 AND user_name = $2`,
    [deviceId, user, u.state, record, u.n, u.by ?? null, at, u.op ?? null, u.refused ?? null]);

  if (r.req_op && u.op === r.req_op) {
    // carried out, whatever happened to the request here since (the answer lost, expired, cancelled)
    await exec(c,
      `UPDATE device_linux_users SET set_op = req_op, set_at = now(), set_by = req_by, req_state = NULL, req_op = NULL, req_prev_op = NULL, req_hash = NULL, req_error = NULL
        WHERE device_id = $1 AND user_name = $2`, [deviceId, user]);
    await audit(c, { userId: r.req_by, action: "device.linux.password.set", targetType: "device", targetId: deviceId,
      summary: `${await nameOf(c, deviceId)}: the board has the new password of ${user}`, details: { user, kind: r.req_kind, ok: true } });
    ctx.log.info({ deviceId, user }, "linux password set");
    return;
  }

  const open = r.req_state === "preparing" || r.req_state === "waiting";
  const late = !!r.req_prev_op && u.op === r.req_prev_op;
  const moved = r.record !== null && (r.record !== record || r.n !== u.n);
  if (moved && !late && u.by !== "server") {
    await audit(c, { userId: null, action: "device.linux.password.local", targetType: "device", targetId: deviceId,
      summary: `${await nameOf(c, deviceId)}: the password of ${user} was changed on the board`, details: { user, by: u.by ?? null, state: u.state } });
  }
  if (!open) return;
  if (u.state === "missing") {
    await failRequest(ctx, c, r, "missing");
  } else if (r.req_record === null || late) {
    // chosen at enrollment: it replaces whatever the board's installer set. Or an earlier request of this server, which
    // this one replaced, had reached the board after all: this one is still the newest
    await exec(c, "UPDATE device_linux_users SET req_record = $3, req_n = $4, req_prev_op = NULL WHERE device_id = $1 AND user_name = $2",
      [deviceId, user, record, u.n]);
  } else if (r.req_record !== record || r.req_n !== u.n) {
    await failRequest(ctx, c, r, "changed");
  }
}

/** The device's `hello` ([linuxUsers] as it came with it): its report is stored, then what waits for it is sent. */
export async function linuxAtHello(ctx: Ctx, conn: AgentConnection, linuxUsers: LinuxUsersReport | null | undefined): Promise<void> {
  const deviceId = conn.deviceId;
  await locked(ctx, deviceId, async () => {
    if (linuxUsers) return noteReport(ctx, deviceId, linuxUsers, true);
    if (conn.caps.includes(CAP_LINUX)) {
      // a SegAP that doesn't report its accounts (any more): what waits stays, the board may be updated in time
      await exec(ctx.db, "UPDATE device_linux_users SET state = NULL, record = NULL, n = NULL, refused = NULL, reported_at = NULL WHERE device_id = $1", [deviceId]);
      return;
    }
    // a phone or router: nothing is ever sent to it (a code meant for a Linux board enrolled it)
    const rows = await many<Row>(ctx.db, "SELECT * FROM device_linux_users WHERE device_id = $1 AND req_state IN ('preparing', 'waiting')", [deviceId]);
    for (const r of rows) await failRequest(ctx, ctx.db, r, "not_linux");
  });
  if (linuxUsers) await deliver(ctx, deviceId);
}

/**
 * The event `linux.users.changed`: an account changed on the board, or whether it takes passwords from this server. The
 * connection's capability follows it (the owner's switch turned while connected).
 */
export async function linuxUsersChanged(ctx: Ctx, conn: AgentConnection, data: unknown): Promise<void> {
  const p = linuxUsersDataSchema.safeParse(data);
  if (!p.success) return;
  const report = p.data.linuxUsers;
  const takes = LINUX_USERS.some((u) => report[u].state && !report[u].refused);
  if (takes !== conn.caps.includes(CAP_LINUX_PASSWD)) {
    conn.caps = takes ? [...conn.caps, CAP_LINUX_PASSWD] : conn.caps.filter((x) => x !== CAP_LINUX_PASSWD);
    await exec(ctx.db, "UPDATE devices SET caps = $2 WHERE id = $1", [conn.deviceId, conn.caps]);
  }
  await locked(ctx, conn.deviceId, () => noteReport(ctx, conn.deviceId, report));
  await deliver(ctx, conn.deviceId);
}

/* ---------------------------------------------------------------- delivery */

/** Sends the device what waits for it, when it is connected and takes it. */
export function deliver(ctx: Ctx, deviceId: string): Promise<void> {
  return locked(ctx, deviceId, async () => {
    for (const user of LINUX_USERS) {
      const conn = ctx.agents.get(deviceId);
      if (!conn?.caps.includes(CAP_LINUX_PASSWD)) return;
      const r = await rowOf(ctx.db, deviceId, user);
      if (r?.req_state !== "waiting" || r.refused || !r.state || r.req_record === null || !r.req_expires_at || r.req_expires_at <= now(ctx)) continue;
      await send(ctx, r);
    }
  });
}

const now = (ctx: Ctx) => ctx.now?.() ?? new Date();

async function send(ctx: Ctx, r: Row): Promise<void> {
  const { sending } = stateOf(ctx);
  const key = `${r.device_id} ${r.user_name}`;
  let hash: string;
  try {
    hash = decrypt(ctx.ring, r.req_hash!);
  } catch {
    await failRequest(ctx, ctx.db, r, "key");
    return;
  }
  sending.add(key);
  try {
    // from here the board may have it; not when it was cancelled or replaced meanwhile
    const mine = await exec(ctx.db, "UPDATE device_linux_users SET req_sent_at = $4 WHERE device_id = $1 AND user_name = $2 AND req_op = $3 AND req_state = 'waiting'",
      [r.device_id, r.user_name, r.req_op, now(ctx)]);
    if (!mine) return;
    const args: LinuxPasswdSetArgs = { user: r.user_name, hash, op: r.req_op!, record: r.req_record!, ifN: r.req_n! };
    const res = await ctx.agents.request(r.device_id, "linux.passwd.set", { ...args }, SEND_TIMEOUT_MS)
      .then((data) => ({ data, code: null as string | null }), (e: unknown) => ({ data: refusalDetails(e), code: refusalCode(e) }));
    const p = linuxUsersDataSchema.safeParse(res.data);
    if (p.success) await noteReport(ctx, r.device_id, p.data.linuxUsers);
    // settled by the report: carried out, or overtaken by a change on the board
    const after = await rowOf(ctx.db, r.device_id, r.user_name);
    if (after?.req_op !== r.req_op || after.req_state !== "waiting") return;
    // the refusal told that the request this one replaced had arrived after all (noteUser): asked again with the new number
    if (res.code === "conflict" && (after.req_record !== r.req_record || after.req_n !== r.req_n)) return;
    switch (res.code) {
      // the board didn't say: it may have it. Asked again later (the op and the change number keep that safe)
      case "offline": case "timeout": case "busy": case "unavailable":
      // switched off on the board just now
      case "forbidden":
        return;
      case "conflict":
        await failRequest(ctx, ctx.db, r, "changed");
        return;
      default:
        // refused for good, or an answer without this request in it
        await failRequest(ctx, ctx.db, r, "board");
    }
  } finally {
    sending.delete(key);
  }
}

/** The protocol's code of a failed request (hub.ts settle). The board's own message is never kept: it could quote the hash. */
function refusalCode(e: unknown): string {
  if (!(e instanceof HttpError)) return "failed";
  if (e.code === "offline") return "offline";
  if (e.code === "device_timeout") return "timeout";
  const agentCode = (e.details as { agentCode?: unknown } | undefined)?.agentCode;
  return typeof agentCode === "string" ? agentCode : e.code === "invalid" ? "invalid" : "failed";
}
const refusalDetails = (e: unknown): unknown => (e instanceof HttpError ? (e.details as { details?: unknown } | undefined)?.details : undefined);

/* ---------------------------------------------------------------- requests */

/** A password with 80 random bits: 16 letters and digits without look-alikes, in fours. */
export function generatePassword(): string {
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  const s = [...randomBytes(16)].map((b) => alphabet[b & 31]).join("");
  return s.match(/.{4}/g)!.join("-");
}

const REFUSED_TEXT: Record<string, string> = {
  off: "Switched off on the board.",
  http: "This board reaches the server without HTTPS. Set up HTTPS on the server first.",
  helper: "SegAP's helper isn't running on the board.",
};

const refusal = (refused: string) => ({ code: `refused_${refused}`, message: REFUSED_TEXT[refused] ?? "The board doesn't take passwords from this server." });

/** [r]'s request is being sent and not settled yet (a settled one leaves `sending` a moment later). */
const onItsWay = (ctx: Ctx, r: Row) => r.req_state === "waiting" && stateOf(ctx).sending.has(`${r.device_id} ${r.user_name}`);

/** Why [r] can't take a new password now, or null. */
function problemOf(r: Row | null, caps: string[]): { code: string; message: string } | null {
  // it reports its accounts, but its helper has been down since it first connected
  if (r?.refused && !r.state) return refusal(r.refused);
  if (!r?.state || !r.record) {
    return caps.length ? { code: "old", message: "Needs a newer SegAP on the board." } : { code: "new", message: "The board hasn't connected yet." };
  }
  if (r.state === "missing") {
    return { code: "missing", message: r.user_name === "segapmanaguser" ? "This board doesn't run the management server." : "The board doesn't have this account." };
  }
  if (r.refused) return refusal(r.refused);
  return null;
}

/**
 * New passwords for accounts of several boards: each accepted one is answered at once (a generated password only here), its
 * hash is made in the background and sent when the board can take it. A request still waiting is replaced, and the audit
 * log names whose it was. A failure for one board leaves the others' passwords in the answer.
 */
export async function requestPasswords(ctx: Ctx, me: { id: string }, deviceIds: string[], users: LinuxPasswordChoices, ip: string | null): Promise<LinuxPasswordsResult> {
  const st = stateOf(ctx);
  const results: LinuxPasswordsResult["results"] = [];
  const jobs: (() => Promise<void>)[] = [];
  const ids = [...new Set(deviceIds)];
  const found = await many<{ id: string; name: string; caps: string[] }>(ctx.db, `SELECT d.id, d.name, d.caps FROM devices d WHERE d.id = ANY($1) AND ${IS_BOARD}`, [ids]);
  const boards = new Map(found.map((d) => [d.id, d]));
  for (const deviceId of ids) {
    const d = boards.get(deviceId);
    const items: Partial<Record<LinuxUser, LinuxPasswordItem>> = {};
    for (const user of LINUX_USERS) {
      const choice = users[user];
      if (!choice) continue;
      if (!d) {
        items[user] = { ok: false, code: "not_linux", message: "This isn't a Linux board with SegAP." };
        continue;
      }
      const kind: LinuxPasswordKind = choice.mode === "generate" ? "generated" : "typed";
      const password = choice.mode === "generate" ? generatePassword() : choice.password;
      const op = randomUUID();
      st.preparing.add(op);
      const problem = await tx(ctx.db, async (c) => {
        const r = await rowOf(c, deviceId, user, true);
        const p = problemOf(r, d.caps);
        if (p) return p;
        if (onItsWay(ctx, r!)) return { code: "busy", message: "A password is being sent to this board right now. Try again in a moment." };
        const open = r!.req_state === "preparing" || r!.req_state === "waiting";
        const by = open && r!.req_by ? (await one<{ username: string }>(c, "SELECT username FROM users WHERE id = $1", [r!.req_by]))?.username ?? null : null;
        const at = now(ctx);
        await exec(c,
          `UPDATE device_linux_users SET req_state = 'preparing', req_prev_op = CASE WHEN req_sent_at IS NOT NULL THEN req_op ELSE req_prev_op END, req_op = $3, req_kind = $4,
                  req_hash = NULL, req_record = record, req_n = n, req_by = $5, req_at = $6, req_expires_at = $7, req_sent_at = NULL, req_error = NULL
            WHERE device_id = $1 AND user_name = $2`,
          [deviceId, user, op, kind, me.id, at, new Date(at.getTime() + WAIT_DAYS * 86_400_000)]);
        await audit(c, { userId: me.id, action: "device.linux.password.request", targetType: "device", targetId: deviceId,
          summary: `${d.name}: a new password for ${user} (${kind})${open ? `, instead of the one ${by ?? "a removed user"} asked for before` : ""}`,
          details: { user, kind, ...(open ? { replaces: by } : {}) }, ip });
        return null;
      }).catch((e: unknown) => {
        ctx.log.error({ err: e, deviceId, user }, "a linux password could not be requested");
        return { code: "server", message: "The server could not prepare it. Try again." };
      });
      if (problem) {
        st.preparing.delete(op);
        items[user] = { ok: false, ...problem };
        continue;
      }
      items[user] = { ok: true, password: kind === "generated" ? password : null };
      jobs.push(() => prepare(ctx, deviceId, user, op, password, kind));
    }
    results.push({ deviceId, deviceName: d?.name ?? "?", users: items });
  }
  for (const j of jobs) background(ctx.log, "preparing a linux password failed", j());
  return { results };
}

/** Makes the hash of request [op] and sends it when the board is there. */
async function prepare(ctx: Ctx, deviceId: string, user: LinuxUser, op: string, password: string, kind: LinuxPasswordKind): Promise<void> {
  const st = stateOf(ctx);
  try {
    let hash: string | null = null;
    try {
      hash = await st.worker.hash(password, ROUNDS[kind]);
    } catch {
      const r = await rowOf(ctx.db, deviceId, user);
      if (r?.req_op === op) await failRequest(ctx, ctx.db, r, "server");
      return;
    }
    const n = await exec(ctx.db, "UPDATE device_linux_users SET req_state = 'waiting', req_hash = $4 WHERE device_id = $1 AND user_name = $2 AND req_op = $3 AND req_state = 'preparing'",
      [deviceId, user, op, encrypt(ctx.ring, hash)]);
    if (!n) return; // cancelled, replaced, or changed on the board meanwhile
  } finally {
    st.preparing.delete(op);
  }
  await deliver(ctx, deviceId);
}

/** Cancels the request for [user] (its hash is erased), or dismisses one that was not sent. */
export async function cancelPassword(ctx: Ctx, me: { id: string }, deviceId: string, user: LinuxUser, ip: string | null): Promise<void> {
  await tx(ctx.db, async (c) => {
    const d = await one<{ name: string }>(c, "SELECT name FROM devices WHERE id = $1 AND deleted_at IS NULL", [deviceId]);
    const r = d ? await rowOf(c, deviceId, user, true) : null;
    if (!d || !r?.req_state) throw notFound("nothing is waiting for this account");
    if (onItsWay(ctx, r)) throw conflict("it is being sent to the board right now");
    if (!r.reported_at && !r.req_sent_at) {
      // nothing else is known of the account (a code's password, before the first connection or on a device that is no board)
      await exec(c, "DELETE FROM device_linux_users WHERE device_id = $1 AND user_name = $2", [deviceId, user]);
    }
    // req_op stays: if the board had it already (its answer was lost), its next report still says so
    await exec(c, "UPDATE device_linux_users SET req_state = NULL, req_hash = NULL, req_error = NULL WHERE device_id = $1 AND user_name = $2", [deviceId, user]);
    if (r.req_state === "failed") return;
    await audit(c, { userId: me.id, action: "device.linux.password.cancel", targetType: "device", targetId: deviceId,
      summary: `${d.name}: cancelled the new password for ${user}`, details: { user, kind: r.req_kind }, ip });
  });
}

/* ---------------------------------------------------------------- enrollment */

type Stored = Partial<Record<LinuxUser, { hash: string; kind: LinuxPasswordKind }>>;

/** The passwords chosen with a code: what goes into enrollments.linux_users, and the generated ones for the answer. */
export async function enrollmentPasswords(ctx: Ctx, users: LinuxPasswordChoices | undefined): Promise<{ stored: Stored | null; generated: Partial<Record<LinuxUser, string>>; kinds: Partial<Record<LinuxUser, LinuxPasswordKind>> }> {
  const stored: Stored = {};
  const generated: Partial<Record<LinuxUser, string>> = {};
  const kinds: Partial<Record<LinuxUser, LinuxPasswordKind>> = {};
  for (const user of LINUX_USERS) {
    const choice = users?.[user];
    if (!choice) continue;
    const kind: LinuxPasswordKind = choice.mode === "generate" ? "generated" : "typed";
    const password = choice.mode === "generate" ? generatePassword() : choice.password;
    stored[user] = { hash: encrypt(ctx.ring, await stateOf(ctx).worker.hash(password, ROUNDS[kind])), kind };
    kinds[user] = kind;
    if (kind === "generated") generated[user] = password;
  }
  return { stored: Object.keys(stored).length ? stored : null, generated, kinds };
}

/**
 * The code [enrollmentId] enrolled [deviceId] (in the enrollment's transaction): its hashes move to the device and wait for
 * the board's first connection. They are not in the enrollment's answer: an agent that doesn't know them would drop them
 * without a word. A phone gets none. Returns the accounts, for the audit log.
 */
export async function takeEnrollmentPasswords(ctx: Ctx, c: Queryable, enrollmentId: string, deviceId: string, platform: string): Promise<LinuxUser[]> {
  const e = await one<{ linux_users: Stored | null; created_by: string | null }>(c, "SELECT linux_users, created_by FROM enrollments WHERE id = $1", [enrollmentId]);
  if (!e?.linux_users) return [];
  await exec(c, "UPDATE enrollments SET linux_users = NULL WHERE id = $1", [enrollmentId]);
  if (platform !== "openwrt") return [];
  const users: LinuxUser[] = [];
  const at = now(ctx);
  for (const user of LINUX_USERS) {
    const s = e.linux_users[user];
    if (!s) continue;
    await exec(c,
      `INSERT INTO device_linux_users (device_id, user_name, req_state, req_op, req_kind, req_hash, req_by, req_at, req_expires_at)
       VALUES ($1, $2, 'waiting', $3, $4, $5, $6, $7, $8)`,
      [deviceId, user, randomUUID(), s.kind, s.hash, e.created_by, at, new Date(at.getTime() + WAIT_DAYS * 86_400_000)]);
    users.push(user);
  }
  return users;
}

/* ---------------------------------------------------------------- the UI's view */

/** The Linux boards ([deviceId]: that one, if it is one) with their accounts. */
export async function linuxBoards(db: Queryable, deviceId?: string): Promise<LinuxBoardView[]> {
  const devices = await many<{ id: string; name: string; site_id: string | null; online: boolean; caps: string[] }>(db,
    `SELECT d.id, d.name, d.site_id, d.online, d.caps FROM devices d WHERE ${IS_BOARD}${deviceId ? " AND d.id = $1" : ""} ORDER BY lower(d.name)`, deviceId ? [deviceId] : []);
  if (!devices.length) return [];
  const rows = await many<Row & { req_by_name: string | null; set_by_name: string | null }>(db,
    `SELECT l.*, u.username AS req_by_name, s.username AS set_by_name FROM device_linux_users l
       LEFT JOIN users u ON u.id = l.req_by LEFT JOIN users s ON s.id = l.set_by WHERE l.device_id = ANY($1)`, [devices.map((d) => d.id)]);
  return devices.map((d) => {
    const mine = rows.filter((r) => r.device_id === d.id);
    const view = (user: LinuxUser): LinuxUserView => {
      const r = mine.find((x) => x.user_name === user);
      if (!r) return { state: null, by: null, at: null, byThisServer: false, byUser: null, refused: null, request: null };
      const ours = r.changed_by === "server" && !!r.op && r.op === r.set_op;
      return {
        state: r.state, by: r.changed_by, at: iso(ours ? r.set_at : r.changed_at), byThisServer: ours, byUser: ours ? r.set_by_name : null, refused: r.refused,
        request: r.req_state ? { state: r.req_state, kind: r.req_kind!, by: r.req_by_name, at: iso(r.req_at)!, expiresAt: iso(r.req_expires_at)!, error: r.req_error } : null,
      };
    };
    const reported = mine.map((r) => r.reported_at).find((x) => x !== null) ?? null;
    return { deviceId: d.id, deviceName: d.name, siteId: d.site_id, online: d.online,
      support: mine.some((r) => r.state || r.refused) ? "yes" : d.caps.length ? "old" : "new", reportedAt: iso(reported),
      users: { segapduser: view("segapduser"), segapmanaguser: view("segapmanaguser") } };
  });
}

/* ---------------------------------------------------------------- the sweep */

/**
 * Erases what must not stay: hashes past their 7 days, hashes of codes used or expired, everything of removed devices;
 * ends requests a restart left without a hash; and tries again for connected boards that didn't answer.
 */
export async function sweepLinuxUsers(ctx: Ctx): Promise<void> {
  const at = now(ctx);
  const { preparing } = stateOf(ctx);
  await exec(ctx.db, "UPDATE enrollments SET linux_users = NULL WHERE linux_users IS NOT NULL AND (used_at IS NOT NULL OR expires_at <= $1)", [at]);
  await exec(ctx.db, "DELETE FROM device_linux_users l USING devices d WHERE d.id = l.device_id AND d.deleted_at IS NOT NULL");
  for (const r of await many<Row>(ctx.db, "SELECT * FROM device_linux_users WHERE req_state = 'waiting' AND req_expires_at <= $1", [at])) {
    await failRequest(ctx, ctx.db, r, "expired");
  }
  for (const r of await many<Row>(ctx.db, "SELECT * FROM device_linux_users WHERE req_state = 'preparing'")) {
    if (!preparing.has(r.req_op!)) await failRequest(ctx, ctx.db, r, "restart");
  }
  const online = ctx.agents.onlineIds().filter((id) => ctx.agents.get(id)?.caps.includes(CAP_LINUX_PASSWD));
  if (!online.length) return;
  const due = await many<{ device_id: string }>(ctx.db, "SELECT DISTINCT device_id FROM device_linux_users WHERE req_state = 'waiting' AND device_id = ANY($1)", [online]);
  for (const d of due) background(ctx.log, "sending a linux password failed", deliver(ctx, d.device_id), { deviceId: d.device_id });
}

/** The sweep every [everyMs], the first one now; returns the stop function. */
export function startLinuxUserSweeper(ctx: Ctx, everyMs = 60_000): () => void {
  const run = () => background(ctx.log, "linux password sweep failed", sweepLinuxUsers(ctx));
  run();
  const timer = setInterval(run, everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    stateOf(ctx).worker.stop();
  };
}
