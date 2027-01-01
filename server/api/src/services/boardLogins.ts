/*
 * The logins of HaLow boards for the devices they are plugged into (PROTOCOL.md "Logins of boards"). A device asks: its
 * report says the board refuses its login, or it sends `rc32.login.wanted`. A serial alone proves nothing (any agent can
 * claim one), and a unit's signed answer proves only that the device reaches it, over whatever network. So the login goes
 * - at once to a device an admin approved for this unit, and to a device an admin marked ("gets the logins of HaLow
 *   boards") when the unit is paired and signs a challenge through it;
 * - else after an admin's click: the request is shown on the device's page and on the dashboard.
 * Who gets a login is written down before it goes out, and counts from then on: a device that answers "failed", or goes
 * away, may have it all the same.
 * A request stays open for 10 minutes and is looked at again with each report of its device: the event can overtake the
 * report it is checked against, and a board that moved is still in the last report of the device it was on.
 * Requests and sent logins are kept in memory (one server process): a restart only forgets that they were shown.
 */
import { randomUUID } from "node:crypto";
import {
  CAP_ESP32, CAP_LOGIN_ASK, CAP_NODE_SIGN, rc32LoginWantedSchema, type LoginAnswerResult, type LoginNoneCode, type LoginRequest, type Rc32Telemetry,
} from "@segap/shared";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import { sha256 } from "../crypto.js";
import { exec, one } from "../db.js";
import { normMac } from "../halow.js";
import { conflict, HttpError, notFound } from "../http.js";
import { nodeAuth, pendingBlock } from "./configs.js";
import { loginGiven, type GivenHow } from "./loginHolders.js";
import { mgmtKey, proveUnit } from "./mgmt.js";
import { approveDevice, getNodeRow, REPORT_WINDOW_SQL, type NodeRow } from "./nodes.js";
import { getSettings } from "./settings.js";

const OPEN_MS = 10 * 60_000;
/** The same login again to the same device. */
const RESEND_MS = 10 * 60_000;
/** Sent so often and still refused: the login the server keeps is wrong, or the device can't keep it. It is not sent again. */
const TRIES = 2;
/** An ESP32 board stores a login after the change it is at, which can take a minute. */
const SET_MS = 10_000;
const SET_ESP32_MS = 60_000;
const UNITS_PER_HOUR = 6;
const UNITS_PER_DAY = 20;
/** Requests one device can have open: it has a few USB ports. */
const PER_DEVICE = 16;

/** How the agents word a board's refusal (`rc32[].error`). */
const REFUSED = /wrong (rc32|board) password|too many failed logins/i;

interface Ask {
  id: string;
  deviceId: string;
  /** As the device wrote it (it gets it back), and as 12 hex digits. */
  serial: string;
  hex: string;
  at: number;
  /** given, no, ended: nothing more to do. */
  state: "open" | "given" | "no" | "ended";
  /** What an admin is shown; null while nothing is to be clicked. */
  shown: { nodeId: string; unit: string; paired: boolean } | null;
  /** The device's reports have the board: when they don't any more, it was unplugged. */
  reported: boolean;
  told: Set<LoginNoneCode>;
  /** Looks under way or waiting for their turn. */
  busy: number;
}

const asks = new Map<string, Ask>();
/** One look at a time per device: requests that come together must not all be counted against the same limit. */
const turns = new Map<string, Promise<unknown>>();
const sent = new Map<string, { login: string; at: number; times: number }>();
/** Device and unit whose answer was signed wrongly: no login by itself any more. */
const forged = new Set<string>();
/** When a device over the limit was last written into the audit log. */
const limitNoted = new Map<string, number>();

/** An admin's click. */
interface Click { userId: string; ip?: string }
/** A look at a request. why: no login went out; else it did, and the device confirmed it or (message) not. */
type Outcome = { why: string } | LoginAnswerResult;

const hexOf = (serial: string) => serial.replace(/[^0-9A-Fa-f]/g, "").toUpperCase();
const keyOf = (deviceId: string, hex: string) => `${deviceId} ${hex}`;
const over = (a: Ask) => Date.now() - a.at > OPEN_MS && !(a.state === "no" && a.reported);
const asksOf = (deviceId: string) => [...asks.values()].filter((a) => a.deviceId === deviceId);

function open(deviceId: string, serial: string): Ask | null {
  if (asksOf(deviceId).length >= PER_DEVICE) return null;
  const a: Ask = { id: randomUUID(), deviceId, serial, hex: hexOf(serial), at: Date.now(), state: "open", shown: null, reported: false, told: new Set(), busy: 0 };
  asks.set(keyOf(deviceId, a.hex), a);
  return a;
}

/** What admins are asked now, newest last ([deviceId]: of one device). */
export function loginRequests(deviceId?: string): LoginRequest[] {
  return [...asks.values()].filter((a) => a.shown && a.state === "open" && !over(a) && (!deviceId || a.deviceId === deviceId))
    .map((a) => ({ id: a.id, deviceId: a.deviceId, serial: a.serial, ...a.shown!, at: new Date(a.at).toISOString() }));
}

/** A removed device: its requests go. */
export function forgetDevice(deviceId: string): void {
  for (const a of asksOf(deviceId)) asks.delete(keyOf(deviceId, a.hex));
}

/** A live report of [deviceId]: boards that refuse its login, boards that are gone, requests still open. */
export async function onReport(ctx: Ctx, deviceId: string, boards: Pick<Rc32Telemetry, "serial" | "up" | "error" | "login">[]): Promise<void> {
  const here = new Map(boards.filter((b) => b.up && b.serial && hexOf(b.serial).length === 12).map((b) => [hexOf(b.serial!), b]));
  let changed = false;
  for (const a of asksOf(deviceId)) {
    if (!over(a) && (here.has(a.hex) || !a.reported)) continue;
    asks.delete(keyOf(deviceId, a.hex));
    changed ||= !!a.shown;
  }
  for (const [hex, b] of here) {
    const key = keyOf(deviceId, hex);
    let a = asks.get(key);
    if (REFUSED.test(b.error ?? "") || (b.login && b.login !== "ok")) a ??= open(deviceId, b.serial!) ?? undefined;
    else if (!b.error) {
      // the board takes the device's login
      sent.delete(key);
      if (a?.reported) {
        asks.delete(key);
        changed ||= !!a.shown;
        continue;
      }
    }
    if (!a) continue;
    a.reported = true;
    if (!a.busy) await look(ctx, a).catch((err: unknown) => ctx.log.warn({ err, deviceId }, "a login request could not be looked at"));
  }
  if (changed) void ctx.live.pushDevice(deviceId);
}

/** The event `rc32.login.wanted`: a board was plugged in, the device connected again, or its user asks again. */
export async function onLoginWanted(ctx: Ctx, deviceId: string, data: unknown): Promise<void> {
  const e = rc32LoginWantedSchema.safeParse(data);
  if (!e.success) return;
  const key = keyOf(deviceId, hexOf(e.data.serial));
  let a = asks.get(key);
  if (a && (over(a) || a.state === "ended")) {
    asks.delete(key);
    a = undefined;
  }
  a ??= open(deviceId, e.data.serial) ?? undefined;
  if (!a) return;
  // asked anew: it is told again what it was told
  a.told.clear();
  if (a.state === "no") await tell(ctx, a, "off", SAID_NO);
  else if (!a.busy) await look(ctx, a);
}

const NOT_CONNECTED = "the device is not connected";
/** What the limits count: not the logins set while the unit was there (prepared), nor those of the server's own calls (used). */
const COUNTED = "('click', 'marked', 'approved')";
const ELSE = "Type its password, or set a new one over USB.";
const SAID_NO = `An admin of the management server said no to giving this board's login to this device. ${ELSE}`;
const NONE: Record<LoginNoneCode, string> = {
  unknown: `The management server doesn't know this board. ${ELSE}`,
  "no-login": `The management server has no login that this board takes. ${ELSE}`,
  off: `The management server is set not to give logins to devices (Admin, Settings there). ${ELSE}`,
  click: "An admin has been asked on the management server: \"Give it\" on this device's page there.",
  limit: `This device got the logins of many boards in a short time. Try again in an hour. ${ELSE}`,
};

/** Tells a device that understands it why the login doesn't come; each reason once per request. */
async function tell(ctx: Ctx, a: Ask, code: LoginNoneCode, message = NONE[code]): Promise<void> {
  if (a.told.has(code) || !ctx.agents.get(a.deviceId)?.caps.includes(CAP_LOGIN_ASK)) return;
  a.told.add(code);
  await ctx.agents.request(a.deviceId, "rc32.login.none", { serial: a.serial, code, message }, 10_000)
    .catch((err: unknown) => ctx.log.warn({ err, deviceId: a.deviceId }, "could not tell a device why a login doesn't come"));
}

/** Looks at [a] when it is its device's turn. */
function look(ctx: Ctx, a: Ask, click?: Click): Promise<Outcome> {
  const run = async () => {
    const before = a.shown;
    try {
      return a.state === "open" ? await decide(ctx, a, click) : { why: "this request is over" };
    } finally {
      if (!!before !== !!a.shown) void ctx.live.pushDevice(a.deviceId);
    }
  };
  a.busy++;
  const mine = (turns.get(a.deviceId) ?? Promise.resolve()).then(run, run);
  turns.set(a.deviceId, mine);
  const done = () => {
    a.busy--;
    if (turns.get(a.deviceId) === mine) turns.delete(a.deviceId);
  };
  mine.then(done, done);
  return mine;
}

async function decide(ctx: Ctx, a: Ask, click?: Click): Promise<Outcome> {
  const wait = (why: string) => {
    a.shown = null;
    return { why };
  };
  const end = async (code: LoginNoneCode, why: string) => {
    a.shown = null;
    a.state = "ended";
    await tell(ctx, a, code);
    return { why };
  };
  const conn = ctx.agents.get(a.deviceId);
  if (!conn) return wait(NOT_CONNECTED);
  if ((await getSettings(ctx.db)).boards?.giveLogins === false) return end("off", "giving logins to devices is switched off in the settings");
  const id = await one<{ id: string }>(ctx.db, "SELECT id FROM nodes WHERE factory_mac = $1", [normMac(a.hex)]);
  const n = id && (await getNodeRow(ctx.db, id.id));
  if (!n) return end("unknown", "the server doesn't know this unit");
  const unit = n.name ?? n.hostname;
  const login = nodeAuth(ctx.ring, n);
  if (!login) return end("no-login", `the server has no login of ${unit}`);
  if (n.pending_credentials_enc || pendingBlock(n)) return wait(`a change is under way on ${unit}: try again when it is over`);

  const f = (await one<{ name: string; marked: boolean; reported: boolean; approved: boolean; elsewhere: boolean; hour: number; day: number }>(ctx.db,
    `SELECT d.name, d.board_logins AS marked,
            EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.last_tel->'rc32') = 'array' THEN d.last_tel->'rc32' ELSE '[]' END) r
                     WHERE upper(regexp_replace(r->>'serial', '[^0-9A-Fa-f]', '', 'g')) = $3 AND r->>'up' = 'true') AS reported,
            EXISTS (SELECT 1 FROM node_trust t WHERE t.node_id = $2 AND t.device_id = d.id AND t.source = 'admin') AS approved,
            EXISTS (SELECT 1 FROM nodes m JOIN devices o ON o.id = m.via_device_id AND o.online AND o.deleted_at IS NULL
                     WHERE m.id = $2 AND m.via_serial IS NOT NULL AND o.id <> d.id AND m.via_seen_at > now() - ${REPORT_WINDOW_SQL}) AS elsewhere,
            (SELECT count(*)::int FROM node_login_holders h
              WHERE h.device_id = d.id AND h.node_id <> $2 AND h.how IN ${COUNTED} AND h.given_at > now() - interval '1 hour') AS hour,
            (SELECT count(*)::int FROM node_login_holders h
              WHERE h.device_id = d.id AND h.node_id <> $2 AND h.how IN ${COUNTED} AND h.given_at > now() - interval '1 day') AS day
       FROM devices d WHERE d.id = $1 AND d.deleted_at IS NULL`, [a.deviceId, n.id, a.hex]));
  if (!f) return wait("the device was removed");
  if (!f.reported) return wait(`${f.name} doesn't report the unit on its USB`);

  const key = keyOf(a.deviceId, a.hex);
  const hash = sha256(JSON.stringify([login.user, login.pass])).toString("hex");
  const s = sent.get(key);
  const times = s?.login === hash ? s.times : 0;
  if (times && Date.now() - s!.at < RESEND_MS) return wait(`${f.name} got this login less than 10 minutes ago`);
  if (times >= TRIES) return end("no-login", `${unit} still refuses ${f.name} after its login went out twice: set its login on the unit's page`);
  if (f.hour >= UNITS_PER_HOUR || f.day >= UNITS_PER_DAY) {
    if (Date.now() - (limitNoted.get(a.deviceId) ?? 0) > 3600_000) {
      limitNoted.set(a.deviceId, Date.now());
      await audit(ctx.db, { userId: null, action: "node.login.limit", targetType: "device", targetId: a.deviceId,
        summary: `${f.name} got no login of ${unit}: it got those of ${f.hour} units within an hour, ${f.day} within a day`, details: { nodeId: n.id } });
    }
    return end("limit", `${f.name} got the logins of ${f.hour} units within an hour (${f.day} within a day): try again later`);
  }

  const how: GivenHow | null = click ? "click" : f.approved ? "approved" : f.elsewhere ? null : f.marked && (await proves(ctx, a, n, f.name)) ? "marked" : null;
  if (!how) {
    if (f.elsewhere) return wait(`another device reports ${unit} on its USB`);
    a.shown = { nodeId: n.id, unit, paired: !!n.mgmt_key_enc };
    await tell(ctx, a, "click");
    return { why: "an admin decides" };
  }
  if (!ctx.agents.get(a.deviceId)) return wait(NOT_CONNECTED);
  // the click is the admin's approval of the device for this unit, as on the unit's page
  if (click) await approveDevice(ctx.db, n.id, a.deviceId, click.userId);
  const log = (action: string, summary: string) => audit(ctx.db, { userId: click?.userId ?? null, action, targetType: "node", targetId: n.id, summary,
    details: { deviceId: a.deviceId, how }, ip: click?.ip });
  await loginGiven(ctx.db, n.id, a.deviceId, how);
  await log("node.login.given", click ? `gave ${f.name} the login of ${unit}` : `${f.name} got the login of ${unit}, which is on its USB now`);
  a.shown = null;
  sent.set(key, { login: hash, at: Date.now(), times: times + 1 });
  try {
    await ctx.agents.request(a.deviceId, "rc32.login.set", { serial: a.serial, user: login.user, pass: login.pass }, conn.caps.includes(CAP_ESP32) ? SET_ESP32_MS : SET_MS);
  } catch (e) {
    const answered = e instanceof HttpError && e.code !== "device_timeout" && e.code !== "offline";
    const what = answered ? `${f.name} got the login of ${unit} but couldn't keep it` : `${f.name} got the login of ${unit} but hasn't confirmed it`;
    ctx.log.warn({ err: e, nodeId: n.id, deviceId: a.deviceId }, "a device didn't confirm the login of the unit on its USB");
    // the device's own words stay out of the audit log: they could repeat the login
    await log("node.login.unconfirmed", what);
    return { confirmed: false, message: `${what}${answered ? ` (${e.message})` : ""}.${times + 1 < TRIES ? " The server sends it once more in 10 minutes if the board still refuses." : ""}` };
  }
  a.state = "given";
  return { confirmed: true, message: null };
}

/** Whether the paired unit itself answers through the device now. A wrong signature ends the automatic way for the two. */
async function proves(ctx: Ctx, a: Ask, n: NodeRow, device: string): Promise<boolean> {
  const key = mgmtKey(ctx.ring, n);
  const pair = `${a.deviceId} ${n.id}`;
  if (!key || forged.has(pair) || !ctx.agents.get(a.deviceId)?.caps.includes(CAP_NODE_SIGN)) return false;
  const r = await proveUnit(ctx.agents, { deviceId: a.deviceId, target: { serial: a.serial } }, key);
  if (r === "forged") {
    forged.add(pair);
    await audit(ctx.db, { userId: null, action: "node.login.forged", targetType: "node", targetId: n.id,
      summary: `${device} answered for ${n.name ?? n.hostname} with a wrong signature: it gets this unit's login only from an admin`, details: { deviceId: a.deviceId } });
  }
  return r === "proven";
}

/** An admin's answer to request [id]. */
export async function answerLoginRequest(ctx: Ctx, id: string, answer: "give" | "always" | "no", userId: string, ip?: string): Promise<LoginAnswerResult> {
  const a = [...asks.values()].find((x) => x.id === id);
  if (!a?.shown || a.state !== "open" || over(a)) throw notFound("this request is not open any more: the board was unplugged, or has its login");
  const { nodeId, unit } = a.shown;
  const d = await one<{ name: string }>(ctx.db, "SELECT name FROM devices WHERE id = $1 AND deleted_at IS NULL", [a.deviceId]);
  if (!d) throw notFound("no such device");
  if (answer === "no") {
    a.state = "no";
    await audit(ctx.db, { userId, action: "node.login.denied", targetType: "node", targetId: nodeId, summary: `${d.name} doesn't get the login of ${unit}`,
      details: { deviceId: a.deviceId }, ip });
    void ctx.live.pushDevice(a.deviceId);
    void tell(ctx, a, "off", SAID_NO);
    return { confirmed: true, message: null };
  }
  const r = await look(ctx, a, { userId, ip });
  if ("why" in r) throw conflict(`The login was not given: ${r.why}`);
  if (answer === "always") await setBoardLogins(ctx, a.deviceId, true, userId, ip);
  void ctx.live.pushNodes([nodeId]);
  return r;
}

/** Marks device [deviceId] as one that gets the logins of HaLow boards, or takes the mark away. */
export async function setBoardLogins(ctx: Ctx, deviceId: string, on: boolean, userId: string, ip?: string): Promise<void> {
  const d = await one<{ name: string }>(ctx.db, "UPDATE devices SET board_logins = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING name", [deviceId, on]);
  if (!d) throw notFound("no such device");
  await audit(ctx.db, { userId, action: "device.boardlogins", targetType: "device", targetId: deviceId,
    summary: on ? `${d.name} gets the login of every paired unit that is plugged into it` : `${d.name} gets a unit's login only when an admin gives it`, ip });
  void ctx.live.pushDevice(deviceId);
  if (!on) return;
  for (const a of asksOf(deviceId)) {
    if (!a.busy) void look(ctx, a).catch((err: unknown) => ctx.log.warn({ err, deviceId }, "a login request could not be looked at"));
  }
}

/** Forgets every request and sent login (tests). */
export function resetBoardLogins(): void {
  asks.clear();
  sent.clear();
  forged.clear();
  limitNoted.clear();
}
