/*
 * The single-use Tailscale key a router without Tailscale got in its enrollment answer (agents/enroll.ts). Only the
 * key's ID is kept (devices.ts_enroll_key_*). It is revoked:
 * - at the router's first `hello` over the tailnet (its router-level Tailscale is up: the key did its job);
 * - when the device is removed;
 * - by the sweep once ts_enroll_key_until has passed (at most 1 h after it was made, whatever expiry the API gave it).
 *
 * A revocation counts only once Tailscale confirms it (a 404 is "gone" too). When it fails (no API access, the API
 * refusing or not answering) the ID stays, the failure is audited as one, and the sweep tries again after 1, 5, 15,
 * then 60 minutes, until it works; a failure after Tailscale's own expiry of the key ends the tries (the key is dead
 * anyway; audited as a failure). Each attempt claims the row first (ts_enroll_key_next_at), so a hello and the sweep
 * never revoke the same key twice.
 */
import { isTailnetAddress } from "./app.js";
import { audit } from "./audit.js";
import { background } from "./background.js";
import type { Ctx } from "./context.js";
import { exec, many } from "./db.js";
import { backoffMs } from "./tailscale/logic.js";

type Reason = "tailnet" | "expired" | "removed" | "retry";
const REASON_TEXT: Record<Reason, string> = {
  tailnet: "it connected over the tailnet",
  expired: "its hour is over",
  removed: "the device was removed",
  retry: "a retry",
};
/** How long a claim holds a key for one attempt. */
const CLAIM_MS = 2 * 60_000;

interface KeyRow { id: string; key_id: string; name: string; expires: Date | null; failures: number }

const RETURNING = `RETURNING d.id, d.ts_enroll_key_id AS key_id, d.name, d.ts_enroll_key_expires AS expires, d.ts_enroll_key_failures AS failures`;

/** One attempt on a claimed key: true when it is gone (revoked, or expired by itself). */
async function attempt(ctx: Ctx, r: KeyRow, reason: Reason, now: Date): Promise<boolean> {
  const clear = () => exec(ctx.db,
    `UPDATE devices SET ts_enroll_key_id = NULL, ts_enroll_key_until = NULL, ts_enroll_key_expires = NULL, ts_enroll_key_failures = 0,
            ts_enroll_key_next_at = NULL WHERE id = $1 AND ts_enroll_key_id = $2`, [r.id, r.key_id]);
  const ok = ctx.tailscale ? await ctx.tailscale.deleteKey(r.key_id).catch(() => false) : false;
  if (ok) {
    await clear();
    await audit(ctx.db, { userId: null, action: "device.enroll.tailscale.revoke", targetType: "device", targetId: r.id,
      summary: `${r.name}: revoked its enrollment key to the tailnet (${REASON_TEXT[reason]})`, details: { ok: true, keyId: r.key_id, reason } });
    return true;
  }
  const failures = r.failures + 1;
  // Tailscale's own expiry of the key has passed: it is dead whether or not it could be revoked; no more tries
  if (r.expires && r.expires.getTime() <= now.getTime()) {
    await clear();
    await audit(ctx.db, { userId: null, action: "device.enroll.tailscale.revoke", targetType: "device", targetId: r.id,
      summary: `${r.name}: could not revoke its enrollment key to the tailnet (${REASON_TEXT[reason]}); it has expired, so no more tries`,
      details: { ok: false, keyId: r.key_id, reason, failures, expired: true } });
    ctx.log.warn({ deviceId: r.id, keyId: r.key_id, failures }, "could not revoke an enrollment key; it has expired by itself");
    return true;
  }
  const next = new Date(now.getTime() + backoffMs(failures));
  await exec(ctx.db,
    `UPDATE devices SET ts_enroll_key_failures = $3, ts_enroll_key_next_at = $4, ts_enroll_key_until = least(ts_enroll_key_until, $5)
      WHERE id = $1 AND ts_enroll_key_id = $2`, [r.id, r.key_id, failures, next, now]);
  await audit(ctx.db, { userId: null, action: "device.enroll.tailscale.revoke", targetType: "device", targetId: r.id,
    summary: `${r.name}: could not revoke its enrollment key to the tailnet (${REASON_TEXT[reason]}): tried again at ${next.toISOString()}`,
    details: { ok: false, keyId: r.key_id, reason, failures, nextAt: next.toISOString() } });
  ctx.log.warn({ deviceId: r.id, keyId: r.key_id, failures, nextAt: next.toISOString() }, "could not revoke an enrollment key: trying again later");
  return false;
}

/**
 * Revokes the device's enrollment key now ([reason]), if it has one: due at once, and tried now unless a retry is
 * waiting (then the sweep does it). Returns whether it is gone.
 */
export async function revokeEnrollKey(ctx: Ctx, deviceId: string, reason: "tailnet" | "removed", now: Date = new Date()): Promise<boolean> {
  // due now (also for the sweep, should this attempt fail or a retry be waiting)
  const n = await exec(ctx.db, "UPDATE devices SET ts_enroll_key_until = least(ts_enroll_key_until, $2) WHERE id = $1 AND ts_enroll_key_id IS NOT NULL",
    [deviceId, now]);
  if (!n) return false;
  const rows = await many<KeyRow>(ctx.db,
    `UPDATE devices d SET ts_enroll_key_next_at = $3
      WHERE d.id = $1 AND d.ts_enroll_key_id IS NOT NULL AND (d.ts_enroll_key_next_at IS NULL OR d.ts_enroll_key_next_at <= $2) ${RETURNING}`,
    [deviceId, now, new Date(now.getTime() + CLAIM_MS)]);
  let gone = false;
  for (const r of rows) gone = (await attempt(ctx, r, reason, now)) || gone;
  return gone;
}

/** The device's `hello` came from [ip]: over the tailnet, its enrollment key (if any) is revoked now. */
export async function revokeEnrollKeyAtHello(ctx: Ctx, deviceId: string, ip: string): Promise<boolean> {
  if (!isTailnetAddress(ip)) return false;
  return revokeEnrollKey(ctx, deviceId, "tailnet");
}

/** Revokes every enrollment key that is due ([now]) and not waiting for a retry; returns how many are gone. */
export async function sweepEnrollKeys(ctx: Ctx, now: Date = new Date()): Promise<number> {
  const rows = await many<KeyRow>(ctx.db,
    `UPDATE devices d SET ts_enroll_key_next_at = $2
       FROM (SELECT id FROM devices
              WHERE ts_enroll_key_id IS NOT NULL AND ts_enroll_key_until <= $1
                AND (ts_enroll_key_next_at IS NULL OR ts_enroll_key_next_at <= $1)
              FOR UPDATE SKIP LOCKED) o
      WHERE d.id = o.id ${RETURNING}`, [now, new Date(now.getTime() + CLAIM_MS)]);
  let gone = 0;
  for (const r of rows) if (await attempt(ctx, r, r.failures > 0 ? "retry" : "expired", now)) gone += 1;
  return gone;
}

/** The sweep every [everyMs] (an unref'd timer, the first one now); returns the stop function. */
export function startEnrollKeySweeper(ctx: Ctx, everyMs = 60_000): () => void {
  const run = () => background(ctx.log, "revoking expired enrollment keys failed", sweepEnrollKeys(ctx).then(() => undefined));
  run();
  const timer = setInterval(run, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
