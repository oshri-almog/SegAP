/*
 * Automatic firmware updates of ESP32 devices by this server (`esp32.update.auto` "server", cap `segapd.upgrade`): every hour
 * each connected device that wants them is asked for its releases (it asks GitHub itself) and its update state, and the
 * decision (shared updates.ts autoUpgradeDecision: newer, pre-releases, the window, no trial) starts `segapd.upgrade` there.
 * One device at a time: the next one only once this one's upgrade is over, the new firmware kept or gone back. A version that
 * went back on a device after an automatic upgrade is never installed there by itself again (device_auto_updates.rolled_back).
 * The device downloads the release from GitHub itself, as with the Software card's Install. Each start and each refusal is
 * audited as device.segapd.upgrade with `auto: true`, how it ended as device.segapd.upgrade.result. The window counts in UTC:
 * the server doesn't know a device's time zone.
 */
import {
  autoUpgradeDecision, CAP_ESP32, CAP_UPGRADE, readEsp32, type AutoUpgradeOutcome, type ReleaseEntry, type SoftwareAuto,
} from "@segap/shared";
import { audit } from "../audit.js";
import { background } from "../background.js";
import type { Ctx } from "../context.js";
import { exec, iso, many, one } from "../db.js";
import { latestRow } from "./configs.js";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const HOUR = 3_600_000;
/** An upgrade that has said nothing for this long counts as over ("unknown"): it no longer holds the others back. */
const GIVE_UP_MS = 2 * HOUR;

interface StateRow {
  device_id: string;
  checked_at: Date | null;
  note: string | null;
  tried_at: Date | null;
  version: string | null;
  from_version: string | null;
  outcome: AutoUpgradeOutcome | null;
  message: string | null;
  rolled_back: string[];
}

/** `segapd.upgrade.status` as far as it matters here. */
export interface UpgradeStatus {
  running: boolean;
  current: string | null;
  result: { ok: boolean; from: string | null; to: string | null; rolledBack: boolean; message: string | null } | null;
}

export function readStatus(v: unknown): UpgradeStatus {
  const o = isObj(v) ? v : {};
  const r = isObj(o["result"]) ? o["result"] : null;
  return {
    running: o["running"] === true,
    current: str(o["current"]),
    result: r ? { ok: r["ok"] === true, from: str(r["from"]), to: str(r["to"]), rolledBack: r["rolledBack"] === true, message: str(r["message"]) } : null,
  };
}

const readReleases = (v: unknown): ReleaseEntry[] =>
  (isObj(v) && Array.isArray(v["releases"]) ? v["releases"] : []).filter(isObj).flatMap((r) =>
    typeof r["version"] === "string" ? [{ version: r["version"], prerelease: r["prerelease"] === true }] : []);

const stateOf = (ctx: Ctx, id: string) => one<StateRow>(ctx.db, "SELECT * FROM device_auto_updates WHERE device_id = $1", [id]);

async function note(ctx: Ctx, id: string, text: string): Promise<void> {
  await exec(ctx.db, `INSERT INTO device_auto_updates (device_id, checked_at, note) VALUES ($1, $2, $3)
    ON CONFLICT (device_id) DO UPDATE SET checked_at = EXCLUDED.checked_at, note = EXCLUDED.note`, [id, clock(ctx), text.slice(0, 500)]);
}

const clock = (ctx: Ctx): Date => ctx.now?.() ?? new Date();

/**
 * How the automatic upgrade that started on [d] ended, from its update state [st] (the job and GET /software both ask): the
 * row changes once (a concurrent second look finds it changed and says nothing). Returns the outcome now.
 */
export async function settleAuto(ctx: Ctx, d: { id: string; name: string }, st: UpgradeStatus | null): Promise<AutoUpgradeOutcome | null> {
  const row = await stateOf(ctx, d.id);
  if (row?.outcome !== "started" || !row.version) return row?.outcome ?? null;
  let outcome: AutoUpgradeOutcome | null = null;
  let message: string | null = null;
  const r = st?.result;
  if (st && !st.running) {
    if (r && r.to === row.version) [outcome, message] = [r.ok ? "ok" : r.rolledBack ? "rolled-back" : "failed", r.message];
    else if (st.current === row.version) [outcome, message] = ["ok", `${row.version} runs`];
    else if (st.current && st.current === row.from_version) [outcome, message] = ["failed", `the upgrade to ${row.version} did not happen: ${st.current} still runs`];
  }
  if (!outcome && clock(ctx).getTime() - (row.tried_at?.getTime() ?? 0) > GIVE_UP_MS) [outcome, message] = ["unknown", "it didn't say how the upgrade ended"];
  if (!outcome) return "started";
  const words: Record<string, string> = { ok: "runs", "rolled-back": "went back", failed: "failed", unknown: "ended unknown" };
  const changed = await one<{ device_id: string }>(ctx.db,
    `UPDATE device_auto_updates SET outcome = $2, message = $3, checked_at = $5, note = $6,
        rolled_back = CASE WHEN $2 = 'rolled-back' AND NOT ($4 = ANY(rolled_back)) THEN rolled_back || $4 ELSE rolled_back END
      WHERE device_id = $1 AND outcome = 'started' AND version = $4 RETURNING device_id`,
    [d.id, outcome, message?.slice(0, 500) ?? null, row.version, clock(ctx), `the upgrade to ${row.version} ${words[outcome] ?? outcome}`]);
  if (changed) {
    await audit(ctx.db, { userId: null, action: "device.segapd.upgrade.result", targetType: "device", targetId: d.id,
      summary: `${d.name}: automatic upgrade to ${row.version} ${words[outcome] ?? outcome}${message ? `: ${message}` : ""}`,
      details: { version: row.version, from: row.from_version, outcome, message, auto: true } });
  }
  return outcome;
}

interface Candidate {
  id: string;
  name: string;
  app_version: string | null;
  last_tel: { router?: { safeMode?: unknown } | null } | null;
}

export interface AutoRound {
  /** Devices looked at, and what became of each ("started 0.3.1-1", or why not). */
  looked: { id: string; name: string; result: string }[];
  /** The device whose automatic upgrade isn't over yet: nobody else's starts before it is. */
  waitingFor: string | null;
}

export interface AutoUpdaterOptions {
  /** Between rounds (1 h). */
  everyMs?: number;
  /** The first round after the start (5 min). */
  firstMs?: number;
  /** How long a round follows an upgrade it started before it gives up for this round (20 min), and how often it asks (15 s). */
  followMs?: number;
  pollMs?: number;
}

/** Runs the rounds; [tick] is one (tests call it with short follow times). */
export class AutoUpdater {
  private timer: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;
  private running: Promise<AutoRound> | null = null;
  private stopped = false;
  private readonly o: Required<AutoUpdaterOptions>;

  constructor(private ctx: Ctx, opts: AutoUpdaterOptions = {}) {
    this.o = { everyMs: HOUR, firstMs: 5 * 60_000, followMs: 20 * 60_000, pollMs: 15_000, ...opts };
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const run = () => background(this.ctx.log, "the automatic update round failed", this.tick());
    this.first = setTimeout(run, this.o.firstMs);
    this.first.unref();
    this.timer = setInterval(run, this.o.everyMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.first) clearTimeout(this.first);
    this.timer = this.first = null;
  }

  /** One round (a round still running is waited for, not run twice). */
  tick(): Promise<AutoRound> {
    if (!this.running) this.running = this.round().finally(() => { this.running = null; });
    return this.running;
  }

  private status = async (id: string): Promise<UpgradeStatus> => readStatus(await this.ctx.agents.request(id, "segapd.upgrade.status", {}, 15_000));

  private async round(): Promise<AutoRound> {
    const { ctx } = this;
    const out: AutoRound = { looked: [], waitingFor: null };
    const devices = await many<Candidate>(ctx.db,
      "SELECT id, name, app_version, last_tel FROM devices WHERE deleted_at IS NULL AND platform = 'openwrt' ORDER BY name, id");
    const byId = new Map(devices.map((d) => [d.id, d]));
    // an automatic upgrade that isn't over yet holds the others back
    for (const r of await many<{ device_id: string }>(ctx.db, "SELECT device_id FROM device_auto_updates WHERE outcome = 'started'")) {
      const d = byId.get(r.device_id);
      if (!d) continue;
      const st = ctx.agents.isOnline(d.id) ? await this.status(d.id).catch(() => null) : null;
      if ((await settleAuto(ctx, d, st)) === "started") {
        out.waitingFor = d.id;
        return out;
      }
    }
    for (const d of devices) {
      if (this.stopped) break;
      const conn = ctx.agents.get(d.id);
      if (!conn?.caps.includes(CAP_ESP32) || !conn.caps.includes(CAP_UPGRADE)) continue;
      const config = ((await latestRow(ctx.db, "device", d.id))?.config ?? {}) as Json;
      const update = readEsp32(config).update;
      if (update.auto !== "server") continue;
      const result = await this.lookAt(d, update);
      out.looked.push({ id: d.id, name: d.name, result });
      if (!result.startsWith("started")) continue;
      if (!(await this.follow(d))) {
        out.waitingFor = d.id;
        break;
      }
    }
    return out;
  }

  /** One device that wants automatic updates from here: what the decision says, and the upgrade started when it says so. */
  private async lookAt(d: Candidate, update: ReturnType<typeof readEsp32>["update"]): Promise<string> {
    const { ctx } = this;
    let st: UpgradeStatus;
    let releases: ReleaseEntry[];
    try {
      st = await this.status(d.id);
      await settleAuto(ctx, d, st);
      releases = st.running ? [] : readReleases(await ctx.agents.request(d.id, "segapd.releases", {}, 30_000));
    } catch (e) {
      const why = `it couldn't say what it runs or which releases there are: ${errText(e)}`;
      await note(ctx, d.id, why);
      return why;
    }
    const row = await stateOf(ctx, d.id);
    const safeMode = typeof d.last_tel?.router?.safeMode === "number" && d.last_tel.router.safeMode > 0;
    const current = st.current ?? d.app_version;
    const decision = autoUpgradeDecision({ update, current, running: st.running, safeMode, releases, rolledBack: row?.rolled_back ?? [], now: clock(ctx) });
    if ("skip" in decision) {
      await note(ctx, d.id, decision.skip);
      return decision.skip;
    }
    const version = decision.upgrade;
    const at = clock(ctx);
    try {
      await ctx.agents.request(d.id, "segapd.upgrade", { version }, 30_000);
    } catch (e) {
      const why = errText(e);
      await exec(ctx.db, `INSERT INTO device_auto_updates (device_id, checked_at, note, tried_at, version, from_version, outcome, message)
        VALUES ($1, $2, $3, $2, $4, $5, 'refused', $6) ON CONFLICT (device_id) DO UPDATE SET checked_at = EXCLUDED.checked_at, note = EXCLUDED.note,
          tried_at = EXCLUDED.tried_at, version = EXCLUDED.version, from_version = EXCLUDED.from_version, outcome = 'refused', message = EXCLUDED.message`,
      [d.id, at, `the upgrade to ${version} was refused`, version, current, why.slice(0, 500)]);
      await audit(ctx.db, { userId: null, action: "device.segapd.upgrade", targetType: "device", targetId: d.id,
        summary: `${d.name}: automatic upgrade to ${version} refused`, details: { version, from: current, error: why, auto: true } });
      return `refused: ${why}`;
    }
    await exec(ctx.db, `INSERT INTO device_auto_updates (device_id, checked_at, note, tried_at, version, from_version, outcome, message)
      VALUES ($1, $2, $3, $2, $4, $5, 'started', NULL) ON CONFLICT (device_id) DO UPDATE SET checked_at = EXCLUDED.checked_at, note = EXCLUDED.note,
        tried_at = EXCLUDED.tried_at, version = EXCLUDED.version, from_version = EXCLUDED.from_version, outcome = 'started', message = NULL`,
    [d.id, at, `upgrading to ${version}`, version, current]);
    await audit(ctx.db, { userId: null, action: "device.segapd.upgrade", targetType: "device", targetId: d.id,
      summary: `${d.name}: automatic upgrade ${current ?? "?"} → ${version} started`, details: { version, from: current, auto: true } });
    void ctx.live.pushDevice(d.id);
    return `started ${version}`;
  }

  /** Waits for the end of the upgrade that started on [d]: true once it is over (kept, gone back, failed). */
  private async follow(d: Candidate): Promise<boolean> {
    const { ctx } = this;
    for (const until = Date.now() + this.o.followMs; !this.stopped;) {
      await new Promise((r) => setTimeout(r, this.o.pollMs));
      // the device restarts: its connection is away for a while
      const st = ctx.agents.isOnline(d.id) ? await this.status(d.id).catch(() => null) : null;
      if ((await settleAuto(ctx, d, st)) !== "started") return true;
      if (Date.now() >= until) return false;
    }
    return false;
  }
}

/** `auto` of GET /devices/:id/software: the device's `esp32.update` and what this server did by itself. */
export async function softwareAuto(ctx: Ctx, deviceId: string, config: Json): Promise<SoftwareAuto> {
  const u = readEsp32(config).update;
  const row = await stateOf(ctx, deviceId);
  return {
    source: u.auto, checkH: u.checkH, window: u.window, pre: u.pre, timeZone: "UTC",
    checkedAt: iso(row?.checked_at ?? null), note: row?.note ?? null,
    lastTry: row?.tried_at && row.version && row.outcome
      ? { at: iso(row.tried_at)!, version: row.version, from: row.from_version, outcome: row.outcome, message: row.message } : null,
    rolledBack: row?.rolled_back ?? [],
  };
}
