/*
 * Pre-signed confirms (S17; PROTOCOL.md "Pre-signed confirms"): before the server confirms a group of changes it has
 * verified (a network job: the AP, then each station), it hands the agent those units are reached through the confirms,
 * signed in advance (`node.confirm.arm`), each with a nonce the unit issued in its last signed answer (X-HLR-Next) that
 * the server then never uses itself. If the agent loses the server (no frame for `downMs`) before the server confirmed
 * them, it delivers them itself, in order, stopping at the first one the unit does not accept. Once the server has
 * confirmed them (or decided not to), it cancels the arm (`node.confirm.cancel`).
 *
 * Why it is safe: the agent cannot make or change a confirm (each is signed under the unit's key, bound to the unit's
 * single-use nonce); it can only deliver one or not. A nonce lasts 120 s on the unit, so an arm lasts less than that;
 * delivered too late, the unit refuses it and the change reverts by itself, the safe outcome. A confirm of the kept
 * revision answers 200 again (MGMT.md §8), so the server's own confirm and the agent's do not conflict. The server arms
 * only changes it has read back over the signed path, never before: a change that cut the server off must revert.
 */
import { CAP_NODE_CONFIRM, confirmArmResultSchema, confirmCancelResultSchema, confirmDeliveredSchema, type ArmedConfirm } from "@segap/shared";
import { hexEqual, kidOf, replySig, signRequest } from "@segap/shared/mgmt";
import type { Ctx } from "../context.js";
import { audit } from "../audit.js";
import { many, one } from "../db.js";
import { finish, type C } from "./confirmer.js";
import type { PendingRow } from "./manage.js";
import { mgmtKey, orderedArgs, reserveNonce, signedCall, unitFm } from "./mgmt.js";
import { getNodeRow, type NodeRow } from "./nodes.js";
import { chooseRoute, tunnelTarget } from "./routing.js";

/** Units keep a nonce 120 s; an arm ends this long before the oldest of its nonces would. */
const NONCE_TTL_MS = 120_000;
const ARM_MARGIN_MS = 20_000;
/** An arm shorter than this is not worth sending. */
const ARM_MIN_MS = 15_000;
/** How long the server must be silent before the agent delivers (tests shorten it). */
export const armTiming = { downMs: 15_000 };

export interface ArmItem {
  n: NodeRow;
  path: "/api/config/confirm" | "/api/fwup/confirm";
  query: Record<string, string>;
  pendingId: string | null;
}

/** What the server keeps about an arm (node_jobs.arm): enough to check what the agent reports it delivered. */
export interface StoredArm {
  id: string;
  deviceId: string;
  at: string;
  validMs: number;
  entries: { nodeId: string; path: string; query: Record<string, string>; nonce: string; pendingId: string | null }[];
}

/**
 * Signs the confirms of [items] (in that order) and arms the agent they all go through with them. Each unit gets a
 * signed read first (it re-checks the unit, and its answer's X-HLR-Next is the nonce the confirm is signed with).
 * Returns the stored arm, or null (with why) when it was not armed: the agent lacks `node.confirm`, the units go
 * through different agents, a unit could not be read, or the agent refused. Not arming is never an error: the server
 * confirms as before.
 */
export async function armConfirms(c: C, armId: string, items: ArmItem[]): Promise<{ arm: StoredArm | null; reason: string | null }> {
  if (!items.length) return { arm: null, reason: "nothing to arm" };
  const confirms: ArmedConfirm[] = [];
  const entries: StoredArm["entries"] = [];
  let deviceId: string | null = null;
  let oldest = Date.now();
  for (const item of items) {
    const n = (await getNodeRow(c.db, item.n.id)) ?? item.n;
    const key = mgmtKey(c.ring, n);
    const fm = unitFm(n);
    if (!key || !fm) return { arm: null, reason: `${n.name ?? n.hostname} has no key` };
    // a fresh signed answer: its X-HLR-Next becomes this confirm's nonce (the server's next call fetches another)
    try {
      await signedCall(c.db, c.ring, c.agents, n, { method: "GET", path: "/api/status", timeoutMs: 8_000 }, c.log);
    } catch (e) {
      return { arm: null, reason: `${n.name ?? n.hostname} could not be read: ${(e as Error).message}` };
    }
    const reserved = reserveNonce(n.id, kidOf(key));
    if (!reserved) return { arm: null, reason: `${n.name ?? n.hostname} gave no nonce` };
    oldest = Math.min(oldest, reserved.at);
    const chosen = await chooseRoute(c.db, c.agents, (await getNodeRow(c.db, n.id)) ?? n);
    if (deviceId && chosen.route.deviceId !== deviceId) return { arm: null, reason: "the units are reached through different phones or routers" };
    deviceId = chosen.route.deviceId;
    // a lease that outlives the arm (a new lease would end the token the agent holds)
    const target = chosen.via
      ? await tunnelTarget(c.db, c.ring, c.agents, chosen.via, (chosen.route.target as { ip: string }).ip, c.log, NONCE_TTL_MS + 30_000)
      : chosen.route.target;
    const args = orderedArgs(item.query);
    const auth = signRequest(key, { method: "POST", path: item.path, args, contentType: "application/json", body: "", nonce: reserved.nonce, fm });
    confirms.push({ target, method: "POST", path: item.path, query: Object.fromEntries(args), contentType: "application/json", body: "",
      headers: { "X-HLR-Auth": auth }, timeoutMs: 10_000 });
    entries.push({ nodeId: n.id, path: item.path, query: item.query, nonce: reserved.nonce, pendingId: item.pendingId });
  }
  const conn = deviceId ? c.agents.get(deviceId) : undefined;
  if (!deviceId || !conn) return { arm: null, reason: "the phone or router is not connected" };
  if (!conn.caps.includes(CAP_NODE_CONFIRM)) return { arm: null, reason: "the phone or router can't hold confirms (no node.confirm)" };
  const validMs = NONCE_TTL_MS - (Date.now() - oldest) - ARM_MARGIN_MS;
  if (validMs < ARM_MIN_MS) return { arm: null, reason: "the nonces are too old" };
  try {
    confirmArmResultSchema.parse(await c.agents.request(deviceId, "node.confirm.arm", { armId, downMs: armTiming.downMs, validMs, confirms }, 10_000));
  } catch (e) {
    return { arm: null, reason: `the phone or router refused the arm: ${(e as Error).message}` };
  }
  return { arm: { id: armId, deviceId, at: new Date().toISOString(), validMs, entries }, reason: null };
}

/** Cancels [arm] on its agent (best effort): the server confirmed itself, or decided not to. Returns how many it had sent, when known. */
export async function cancelArm(c: Pick<C, "agents" | "log">, arm: StoredArm | null): Promise<number | null> {
  if (!arm || !c.agents.isOnline(arm.deviceId)) return null;
  try {
    const r = confirmCancelResultSchema.parse(await c.agents.request(arm.deviceId, "node.confirm.cancel", { armId: arm.id }, 8_000));
    return r.cancelled ? 0 : r.delivered ?? null;
  } catch (e) {
    c.log.warn({ err: e, armId: arm.id }, "could not cancel the confirms a phone holds");
    return null;
  }
}

/** The phone or router [deviceId] by name ("the phone" / "the router" when it has none). */
export async function holderName(db: Ctx["db"], deviceId: string): Promise<string> {
  const d = await one<{ name: string | null; platform: string | null }>(db, "SELECT name, platform FROM devices WHERE id = $1", [deviceId]);
  return d?.name?.trim() || (d?.platform === "openwrt" ? "the router" : "the phone");
}

/**
 * An agent reports it delivered an arm (`evt node.confirm.delivered`): each answer's reply signature is checked against
 * the nonce of that confirm; a unit that accepted its confirm has its change finished as confirmed (and the job sees
 * it). Answers that are not the unit's are ignored (and audited).
 */
export async function onConfirmDelivered(ctx: Pick<Ctx, "db" | "ring" | "agents" | "log" | "live">, deviceId: string, data: unknown): Promise<void> {
  const d = confirmDeliveredSchema.safeParse(data);
  if (!d.success) return;
  const jobs = await many<{ id: string; arm: StoredArm | null }>(ctx.db,
    "SELECT id::text AS id, arm FROM node_jobs WHERE arm->>'id' = $1 AND arm->>'deviceId' = $2 ORDER BY id DESC LIMIT 1", [d.data.armId, deviceId]);
  const job = jobs[0];
  const arm = job?.arm;
  if (!job || !arm) {
    ctx.log.warn({ armId: d.data.armId, deviceId }, "a phone reports confirms delivered for an arm the server does not know");
    return;
  }
  const c: C = { db: ctx.db, ring: ctx.ring, agents: ctx.agents, log: ctx.log, live: ctx.live };
  const holder = await holderName(ctx.db, deviceId);
  for (const r of d.data.results) {
    const e = arm.entries[r.index];
    if (!e) continue;
    const n = await getNodeRow(ctx.db, e.nodeId);
    const key = n ? mgmtKey(ctx.ring, n) : null;
    if (!n || !key) continue;
    const h = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const next = h["x-hlr-next"] ?? "";
    const signed = typeof r.status === "number" && !!next && hexEqual(h["x-hlr-rsig"] ?? "", replySig(key, e.nonce, r.status, next, Buffer.from(r.body ?? "", "utf8")));
    const ok = signed && r.status! >= 200 && r.status! < 300;
    await audit(ctx.db, { userId: null, action: "node.confirm.delivered", targetType: "node", targetId: n.id,
      summary: `${n.name ?? n.hostname}: ${holder} delivered the server's signed confirm while it had lost the server (${ok ? "accepted" : signed ? `refused, ${r.status}` : "the answer is not the unit's"})`,
      details: { jobId: job.id, armId: arm.id, index: r.index, status: r.status ?? null, signed, ok, error: r.error ?? null } });
    if (!ok || !e.pendingId) continue;
    const p = await one<PendingRow>(ctx.db, "SELECT * FROM node_config_pending WHERE id = $1 AND finished_at IS NULL", [e.pendingId]);
    if (p) await finish(c, p, n, "confirmed", `confirmed by ${holder}, which held the server's signed confirm while it had lost the server`);
  }
}
