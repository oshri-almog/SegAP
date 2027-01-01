/*
 * The confirmer: changes applied with a revert timer (commit-confirm, MGMT.md §8) and firmware installs waiting for
 * their verify (§9), tracked in node_config_pending, moved on by reading the unit back over the signed path. It runs
 * in the background (every few seconds while something is pending) and audits every step.
 *
 * A config change: applied → (rebooting, when the change restarts the unit: until its status shows a new boot) →
 * verifying: a signed read must show the expected rev (the unit's own id of the saved config); then, with
 * auto-confirm, POST /api/config/confirm?rev= → confirmed. Without auto-confirm it waits for an operator's Confirm.
 * When the unit's timer has run out, a signed read tells whether it reverted (the previous rev) → reverted; when the
 * unit has not been heard from long after that → failed. Restarts nobody expected while it is pending are counted
 * and audited.
 * A firmware install: applied (downloading, flashing) → (rebooting) → verifying (the new version runs, waiting for
 * its verify) → POST /api/fwup/confirm → confirmed; the previous version back → reverted (rolled back).
 *
 * A restart is told by the unit's boot id (services/boot.ts): `sys.boot` in a signed status read (HaLowRouter 1.10),
 * else the open GET /api/mgmt (not through a tunnel); a unit before 1.10 reached through a tunnel by its uptime.
 *
 * The unit's own timer is what keeps a cut-off unit safe: the confirmer never needs to reach it for that.
 */
import type { Ctx } from "../context.js";
import { audit } from "../audit.js";
import { exec, many, one, type Queryable } from "../db.js";
import { parseFwup, parseStatus } from "../halow.js";
import { HttpError } from "../http.js";
import {
  adoptBoardLogin, callPath, fetchNodeConfig, latestRow, pendingNodeAuth, readUnitStatus, storeSignedStatus, type UnitCall,
} from "./configs.js";
import { statusBoot } from "./boot.js";
import { mgmtState, toPending, type PendingRow } from "./manage.js";
import { mgmtKey, readMgmt, recordMgmt, routeOf, signedCall } from "./mgmt.js";
import { getNodeRow, type NodeRow } from "./nodes.js";

export type C = Pick<Ctx, "db" | "ring" | "agents" | "log"> & { live?: Pick<Ctx["live"], "pushNodes"> };

/** After its revert time, how long the server keeps trying to tell what the unit did before it gives up (failed). */
const GIVE_UP_S = 600;
/** A firmware install's download and flashing, on top of its verify window. */
export const FW_INSTALL_ALLOWANCE_S = 900;
/** A unit's boot time as two reads compute it (now − uptime) differs by less than this for one boot. */
const BOOT_JITTER_S = 30;

const nodeName = (n: Pick<NodeRow, "name" | "hostname">) => n.name ?? n.hostname;

/** The unit's boot time (epoch seconds) from a status read now, or null. */
export function bootTime(raw: Record<string, unknown> | null): number | null {
  const up = parseStatus(raw)?.uptimeS ?? null;
  return up === null ? null : Math.round(Date.now() / 1000 - up);
}

export async function finish(c: C, p: PendingRow, n: NodeRow, state: "confirmed" | "reverted" | "failed" | "cancelled", message: string,
  userId: string | null = null): Promise<void> {
  const done = await exec(c.db,
    "UPDATE node_config_pending SET state = $2, message = $3, finished_at = now(), updated_at = now() WHERE id = $1 AND finished_at IS NULL",
    [p.id, state, message]);
  if (!done) return;
  // what the unit said while it was pending is over now
  const st = mgmtState((await getNodeRow(c.db, n.id)) ?? n);
  if (p.kind === "config") await recordMgmt(c.db, n.id, { configPending: null });
  else if (st.fwup) await recordMgmt(c.db, n.id, { fwup: { ...st.fwup, pendingVerify: false, remainingS: null } });
  const login = p.paths.some((x) => /^sys\.admin_(user|pass)$/.test(x));
  if (p.kind === "config" && login) {
    // the login the change carried: the unit runs it once confirmed; after a revert it runs the one before
    const now = (await getNodeRow(c.db, n.id)) ?? n;
    const pending = pendingNodeAuth(c.ring, now);
    if (state === "confirmed" && pending) await adoptBoardLogin(c.db, c.ring, c.agents, now, pending, c.log);
    else if (state !== "confirmed") await exec(c.db, "UPDATE nodes SET pending_credentials_enc = NULL WHERE id = $1", [n.id]);
  }
  const what = p.kind === "firmware" ? `firmware ${p.fw_version ?? ""}`.trim() : `the change of ${p.paths.slice(0, 6).join(", ")}${p.paths.length > 6 ? ", …" : ""}`;
  await audit(c.db, {
    userId, action: `node.${p.kind === "firmware" ? "fwup" : "config"}.${state}`, targetType: "node", targetId: n.id,
    summary: `${nodeName(n)}: ${what} ${state}: ${message}`,
    details: { pendingId: String(p.id), paths: p.paths, unitRev: p.unit_rev, prevUnitRev: p.prev_unit_rev, fw: p.fw_version, reboots: p.reboots, automatic: !userId },
  });
  if (p.kind === "config" && state !== "confirmed") {
    // what the unit holds now becomes the stored revision (best effort)
    await fetchNodeConfig(c.db, c.ring, c.agents, n.id, false, false, c.log).catch(() => null);
  }
  void c.live?.pushNodes([n.id]);
}

export async function update(c: C, p: PendingRow, set: Partial<Pick<PendingRow, "state" | "message" | "unit_rev" | "boot_seen" | "reboots">> &
  { deadlineInS?: number; verified?: boolean }) {
  await exec(c.db,
    `UPDATE node_config_pending SET state = coalesce($2, state), message = coalesce($3, message), unit_rev = coalesce($4, unit_rev),
            boot_seen = coalesce($5, boot_seen), reboots = coalesce($6, reboots),
            deadline = CASE WHEN $7::float8 IS NULL THEN deadline ELSE now() + make_interval(secs => $7::float8) END,
            verified_at = CASE WHEN $8::boolean THEN coalesce(verified_at, now()) ELSE verified_at END, updated_at = now()
      WHERE id = $1 AND finished_at IS NULL`,
    [p.id, set.state ?? null, set.message ?? null, set.unit_rev ?? null, set.boot_seen ?? null, set.reboots ?? null, set.deadlineInS ?? null,
      set.verified === true]);
}

/** A signed call for the confirmer (the answer's JSON, or null for a non-200). */
async function call(c: C, n: NodeRow, x: UnitCall): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const r = await signedCall(c.db, c.ring, c.agents, n, x, c.log);
  return { status: r.status, json: r.json && typeof r.json === "object" ? (r.json as Record<string, unknown>) : null };
}

/** The unit's saved configuration's rev (signed GET /api/config?saved=1), or null. */
async function savedRev(c: C, n: NodeRow): Promise<string | null> {
  const r = await call(c, n, { method: "GET", path: "/api/config", query: { saved: "1" }, timeoutMs: 10_000 });
  return r.status === 200 && typeof r.json?.["rev"] === "string" ? (r.json["rev"] as string) : null;
}

/**
 * Counts a restart nobody expected while [p] is pending: its status's boot id changed (`sys.boot`, 1.10; kept in
 * boot_seen as "id:<boot id>"), else its boot time (now − uptime) moved.
 */
async function noteBoot(c: C, p: PendingRow, n: NodeRow, raw: Record<string, unknown> | null, expected: boolean): Promise<void> {
  const id = statusBoot(raw);
  const boot = bootTime(raw);
  let key: string;
  let first: boolean;
  if (id) {
    key = `id:${id}`;
    if (p.boot_seen === key) return;
    // the first boot id seen (also after the uptime counted until now: the unit restarted into 1.10)
    first = !p.boot_seen?.startsWith("id:");
  } else {
    if (boot === null) return;
    const seen = p.boot_seen && !p.boot_seen.startsWith("id:") ? Number(p.boot_seen) : null;
    if (seen !== null && Math.abs(boot - seen) <= BOOT_JITTER_S) return;
    key = String(boot);
    first = seen === null;
  }
  await update(c, p, { boot_seen: key, ...(first || expected ? {} : { reboots: p.reboots + 1 }) });
  if (!first && !expected) {
    p.reboots += 1;
    await audit(c.db, { userId: null, action: `node.${p.kind === "firmware" ? "fwup" : "config"}.unexpected_reboot`, targetType: "node", targetId: n.id,
      summary: `${nodeName(n)} restarted while a ${p.kind === "firmware" ? "firmware install" : "change"} was waiting for its confirm`,
      details: { pendingId: String(p.id), reboots: p.reboots } });
  }
}

/** Confirms config change [p] on the unit: POST /api/config/confirm?rev=. */
export async function confirmOnUnit(c: C, p: PendingRow, n: NodeRow, userId: string | null): Promise<void> {
  if (!p.unit_rev) throw new HttpError(409, "node_pending_confirm", "the unit's new revision is not known yet: wait a moment");
  const r = await call(c, n, { method: "POST", path: "/api/config/confirm", query: { rev: p.unit_rev }, timeoutMs: 10_000 });
  if (r.status === 409 || r.status === 404) {
    throw new HttpError(409, "node_pending_confirm", `the unit has no change of that revision waiting (it answered ${r.status}): it may have reverted already`);
  }
  if (r.status >= 300) throw new HttpError(502, "device_error", `the unit answered ${r.status} to the confirm`);
  await finish(c, p, n, "confirmed", userId ? "confirmed by an operator" : "the server read the change back over the signed path and confirmed it", userId);
}

/** One step of config change [p]. */
async function stepConfig(c: C, p: PendingRow, n: NodeRow): Promise<void> {
  const now = Date.now();
  const deadline = new Date(p.deadline).getTime();
  let raw: Record<string, unknown> | null = null;
  try {
    raw = (await readUnitStatus(c.db, c.ring, c.agents, n, c.log)) as Record<string, unknown> | null;
  } catch (e) {
    if (!(e instanceof HttpError) || ["node_unpaired", "node_signature"].includes(e.code)) throw e;
  }
  if (!raw) {
    // not answering now (restarting, cut off): its own timer keeps it safe
    if (now > deadline + GIVE_UP_S * 1000) await finish(c, p, n, "failed", "the unit has not answered since its revert time: check it (it reverted by itself if the change cut it off)");
    else if (p.state !== "rebooting" && now > deadline) await update(c, p, { message: "the revert time passed: waiting to hear from the unit" });
    return;
  }
  const st = parseStatus(raw);
  const boot = bootTime(raw);
  const createdS = new Date(p.created_at).getTime() / 1000;
  const unitPending = st?.configPending ?? null;
  if (p.state === "rebooting") {
    // restarted since the change was sent: another boot id than then (its status's sys.boot, else the open GET
    // /api/mgmt, not through a tunnel), else, without one, a boot time after it
    let restarted = boot !== null && boot > createdS - 5;
    const id = statusBoot(raw);
    if (p.boot_before && id) restarted = id !== p.boot_before;
    else if (p.boot_before && !n.relay_node_id) {
      const m = await readMgmt(c.db, c.agents, n, routeOf(n), mgmtKey(c.ring, n)).catch(() => null);
      if (m?.answer.boot) restarted = m.answer.boot !== p.boot_before;
    }
    if (restarted) {
      await noteBoot(c, p, n, raw, true);
      await update(c, p, { state: "verifying", message: "the unit restarted into the change", deadlineInS: unitPending?.remainingS ?? p.confirm_s,
        ...(unitPending?.rev && !p.unit_rev ? { unit_rev: unitPending.rev } : {}) });
      return;
    }
    if (now <= deadline) return;
    // no restart seen by the revert time: look at what it holds
  } else {
    await noteBoot(c, p, n, raw, false);
  }
  const unitRev = p.unit_rev ?? unitPending?.rev ?? null;
  if (!p.unit_rev && unitRev) await update(c, p, { unit_rev: unitRev });
  const rev = await savedRev(c, n).catch(() => null);
  if (!unitPending) {
    // the unit waits for nothing: confirmed on the unit itself, or reverted
    if (rev && unitRev && rev === unitRev) await finish(c, p, n, "confirmed", "the change was confirmed on the unit itself");
    else if (rev && p.prev_unit_rev && rev === p.prev_unit_rev) await finish(c, p, n, "reverted", "the unit went back to the previous configuration (its revert timer ran out, or it was reverted on the unit)");
    else if (rev) await finish(c, p, n, "reverted", "the unit holds neither the change nor the configuration before it any more");
    return;
  }
  if (unitPending.remainingS !== null) await update(c, p, { deadlineInS: unitPending.remainingS });
  if (!rev || !unitRev || rev !== unitRev || (unitPending.rev && unitPending.rev !== unitRev)) {
    await update(c, p, { message: "waiting for the unit to show the change" });
    return;
  }
  if (!p.verified_at) await update(c, p, { verified: true, message: p.auto_confirm ? "verified on the unit" : "verified on the unit: waiting for an operator to confirm it" });
  if (p.auto_confirm) await confirmOnUnit(c, { ...p, unit_rev: unitRev }, n, null);
}

/**
 * Whether the unit restarted since install [p] began: another boot id than then (its status's sys.boot, else the open
 * GET /api/mgmt, not through a tunnel), else a boot time after it.
 */
async function restartedSinceStart(c: C, p: PendingRow, n: NodeRow): Promise<boolean> {
  const raw = (await readUnitStatus(c.db, c.ring, c.agents, n, c.log).catch(() => null)) as Record<string, unknown> | null;
  const id = statusBoot(raw);
  if (p.boot_before && id) return id !== p.boot_before;
  if (p.boot_before && !n.relay_node_id) {
    const m = await readMgmt(c.db, c.agents, n, routeOf(n), mgmtKey(c.ring, n)).catch(() => null);
    if (m?.answer.boot) return m.answer.boot !== p.boot_before;
  }
  const boot = bootTime(raw);
  return boot !== null && boot > new Date(p.created_at).getTime() / 1000 + 1;
}

/** One step of firmware install [p]. */
async function stepFirmware(c: C, p: PendingRow, n: NodeRow): Promise<void> {
  const now = Date.now();
  const deadline = new Date(p.deadline).getTime();
  let fw: ReturnType<typeof parseFwup> = null;
  try {
    const r = await call(c, n, { method: "GET", path: "/api/fwup", timeoutMs: 8_000 });
    fw = r.status === 200 ? parseFwup(r.json) : null;
  } catch (e) {
    if (!(e instanceof HttpError) || ["node_unpaired", "node_signature"].includes(e.code)) throw e;
  }
  if (!fw) {
    if (p.state === "applied") await update(c, p, { state: "rebooting", message: "the unit is restarting into the new firmware" });
    if (now > deadline + GIVE_UP_S * 1000) await finish(c, p, n, "failed", "the unit has not answered since the end of its verify window: check it");
    return;
  }
  await recordMgmt(c.db, n.id, { fwup: { ...fw, at: new Date().toISOString() } });
  if (fw.installed) await exec(c.db, "UPDATE nodes SET fw = $2 WHERE id = $1 AND fw IS DISTINCT FROM $2", [n.id, fw.installed]);
  if (fw.installed && p.fw_version && fw.installed === p.fw_version) {
    if (p.fw_before === p.fw_version) {
      // a reinstall of the version it runs (force): the version proves nothing until the install is over and the unit
      // restarted into the new image; then its verify note tells a kept image from a rolled-back one
      if (fw.state === "error" && fw.error) {
        await finish(c, p, n, "failed", `the install failed: ${fw.error}`);
        return;
      }
      if (fw.state !== "idle" || fw.installing) {
        if (p.state === "applied" && fw.state) await update(c, p, { message: `installing: ${fw.state}` });
        return;
      }
      if (!fw.pendingVerify && !(await restartedSinceStart(c, p, n))) {
        if (now > deadline + GIVE_UP_S * 1000) await finish(c, p, n, "failed", `the unit still runs its previous image of ${fw.installed}: the install did not start`);
        return;
      }
      if (!fw.pendingVerify && fw.verifyNote && !/^kept\b/i.test(fw.verifyNote)) {
        await finish(c, p, n, "reverted", `the new image of ${fw.installed} was not kept: ${fw.verifyNote}`);
        return;
      }
    }
    if (fw.pendingVerify) {
      if (p.state !== "verifying") await update(c, p, { state: "verifying", message: "the new firmware runs: waiting for its verify", ...(fw.remainingS !== null ? { deadlineInS: fw.remainingS } : {}) });
      if (p.auto_confirm) {
        const r = await call(c, n, { method: "POST", path: "/api/fwup/confirm", timeoutMs: 10_000 });
        if (r.status < 300) await finish(c, p, n, "confirmed", "the new firmware runs and was confirmed");
      }
      return;
    }
    await finish(c, p, n, "confirmed", "the new firmware runs and is kept");
    return;
  }
  if (p.state === "applied" || p.state === "rebooting") {
    if (fw.state === "error" && fw.error) {
      await finish(c, p, n, "failed", `the install failed: ${fw.error}`);
      return;
    }
    if (fw.installed && fw.installed === p.fw_before && fw.state === "idle" && !fw.installing) {
      // idle on the old version: it restarted since the install began (rolled back), or has not started yet
      const restarted = p.state === "rebooting" || (await restartedSinceStart(c, p, n));
      if (restarted) {
        await finish(c, p, n, "reverted", `the unit runs ${fw.installed} again: the new firmware was rolled back`);
        return;
      }
    }
    const pct = fw.total ? Math.round(((fw.done ?? 0) * 100) / fw.total) : null;
    if (fw.state && fw.state !== "idle") await update(c, p, { message: `${fw.state}${pct !== null ? ` ${pct} %` : ""}` });
  }
  if (now > deadline) {
    await finish(c, p, n, fw.installed === p.fw_before ? "reverted" : "failed",
      fw.installed === p.fw_before ? `the unit still runs ${fw.installed}` : `the unit runs ${fw.installed ?? "an unknown version"}`);
  }
}

/** Moves every open pending change one step. */
export class Confirmer {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private c: C) {}

  start(everyMs = 5_000) {
    this.timer = setInterval(() => void this.tick().catch((e) => this.c.log.warn({ err: e }, "confirmer round failed")), everyMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One round; returns how many changes are still open. */
  async tick(): Promise<number> {
    if (this.running) return -1;
    this.running = true;
    try {
      // a job's own changes (job_hold) are the job's to confirm (services/jobs.ts)
      const rows = await many<PendingRow>(this.c.db, "SELECT * FROM node_config_pending WHERE finished_at IS NULL AND NOT job_hold ORDER BY id");
      for (const p of rows) {
        const n = await getNodeRow(this.c.db, p.node_id);
        if (!n) continue;
        let signed = false;
        try {
          signed = !!n.via_device_id && this.c.agents.isOnline(n.via_device_id) && callPath(this.c.agents, n) === "signed";
        } catch {
          signed = false;
        }
        try {
          if (!signed) {
            // no signed path now: its own timer keeps the unit safe; give up long after its revert time
            if (Date.now() > new Date(p.deadline).getTime() + GIVE_UP_S * 1000) {
              await finish(this.c, p, n, "failed", "the server could not reach the unit over the signed path since its revert time: check it");
            }
            continue;
          }
          if (p.kind === "firmware") await stepFirmware(this.c, p, n);
          else await stepConfig(this.c, p, n);
        } catch (e) {
          this.c.log.warn({ err: e, nodeId: n.id, pendingId: p.id }, "confirmer step failed");
          if (e instanceof HttpError && e.code === "node_unpaired") await finish(this.c, p, n, "failed", e.message);
        }
        void this.c.live?.pushNodes([n.id]);
      }
      return (await one<{ n: number }>(this.c.db, "SELECT count(*)::int AS n FROM node_config_pending WHERE finished_at IS NULL"))?.n ?? 0;
    } finally {
      this.running = false;
    }
  }
}

/** The open pending change of node [id], or null. */
export async function openPending(db: Queryable, id: string): Promise<PendingRow | null> {
  return one<PendingRow>(db, "SELECT * FROM node_config_pending WHERE node_id = $1 AND finished_at IS NULL", [id]);
}

/**
 * An operator confirms the unit's pending change: the server's open one, else the one the unit itself says it waits
 * with (a change made elsewhere). Signed POST /api/config/confirm?rev=.
 */
export async function confirmChange(c: C, n: NodeRow, userId: string): Promise<void> {
  const p = await openPending(c.db, n.id);
  requireNotJobHeld(p);
  if (p && p.kind === "firmware") {
    const r = await call(c, n, { method: "POST", path: "/api/fwup/confirm", timeoutMs: 10_000 });
    if (r.status >= 300) throw new HttpError(409, "node_pending_confirm", `the unit answered ${r.status}: its firmware is not waiting for a verify`);
    await finish(c, p, n, "confirmed", "the new firmware was kept by an operator", userId);
    return;
  }
  if (p) {
    await confirmOnUnit(c, p, n, userId);
    return;
  }
  const raw = await readUnitStatus(c.db, c.ring, c.agents, n, c.log);
  const unitPending = parseStatus(raw)?.configPending;
  if (!unitPending?.rev) throw new HttpError(409, "node_pending_confirm", "no change is waiting for its confirm on this unit");
  const r = await call(c, n, { method: "POST", path: "/api/config/confirm", query: { rev: unitPending.rev }, timeoutMs: 10_000 });
  if (r.status >= 300) throw new HttpError(502, "device_error", `the unit answered ${r.status} to the confirm`);
  await storeSignedStatus(c.db, n.id, { sys: { config_pending: null } });
  await audit(c.db, { userId, action: "node.config.confirmed", targetType: "node", targetId: n.id,
    summary: `${nodeName(n)}: confirmed the change waiting on the unit`, details: { unitRev: unitPending.rev } });
}

/** An operator reverts the unit's pending change now: signed POST /api/config/revert. */
export async function revertChange(c: C, n: NodeRow, userId: string): Promise<void> {
  const p = await openPending(c.db, n.id);
  requireNotJobHeld(p);
  if (p?.kind === "firmware") throw new HttpError(409, "node_pending_confirm", "a firmware install is pending: it rolls back by itself unless kept");
  const r = await call(c, n, { method: "POST", path: "/api/config/revert", timeoutMs: 15_000 });
  if (r.status === 409 || r.status === 404) throw new HttpError(409, "node_pending_confirm", "no change is waiting for its confirm on this unit");
  if (r.status >= 300) throw new HttpError(502, "device_error", `the unit answered ${r.status} to the revert`);
  await recordMgmt(c.db, n.id, { configPending: null });
  if (p) await finish(c, p, n, "reverted", "reverted by an operator", userId);
  else {
    await audit(c.db, { userId, action: "node.config.reverted", targetType: "node", targetId: n.id, summary: `${nodeName(n)}: reverted the change waiting on the unit` });
    await fetchNodeConfig(c.db, c.ring, c.agents, n.id, false, false, c.log).catch(() => null);
  }
}

/** The latest stored revision id (for a pending change's revision_id), exported for the firmware flow. */
export async function latestRevisionId(db: Queryable, nodeId: string): Promise<number | null> {
  return (await latestRow(db, "node", nodeId))?.id ?? null;
}

/** Opens a firmware install waiting for its verify (POST /api/fwup/install answered; [before]: the version it said it runs). */
export async function openFirmwarePending(db: Queryable, n: NodeRow, userId: string | null, version: string, confirmS: number | null,
  before: string | null, boot: string | null = null, job?: { id: string; hold: boolean }): Promise<PendingRow | null> {
  return one<PendingRow>(db,
    `INSERT INTO node_config_pending (node_id, kind, state, auto_confirm, user_id, confirm_s, reboot, fw_version, fw_before, boot_before, deadline, paths,
                                      job_id, job_hold)
     VALUES ($1, 'firmware', 'applied', $8, $2, $3, true, $4, $5, $6, now() + make_interval(secs => $7), '{}', $9, $10) RETURNING *`,
    [n.id, userId, confirmS ?? 0, version, before ?? n.fw, boot ?? (n.relay_node_id ? null : mgmtState(n).boot ?? null),
      FW_INSTALL_ALLOWANCE_S + Math.max(confirmS ?? 120, 600), !job?.hold, job?.id ?? null, job?.hold ?? false]);
}

/** Refuses an operator's confirm or revert of a change a job decides (409 node_in_job). */
export function requireNotJobHeld(p: PendingRow | null): void {
  if (p?.job_hold) {
    throw new HttpError(409, "node_in_job", `this change is a step of job #${String(p.job_id)}: the job confirms it (or stops, and the unit reverts by itself)`,
      { jobId: String(p.job_id) });
  }
}

export { toPending };
