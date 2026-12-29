/*
 * Schedules of config sets (CONFIG-SETS.md section 3), run by the server: every minute each enabled schedule's window
 * is checked (in its time zone: shared configsets/schedule.ts); when it opened or closed, the devices following the
 * set get the edge: a hotspot started or stopped (only at the edges: someone may still start or stop it in between),
 * a network turned on or off (also part of the merge, so a device that comes back gets the current state), a profile
 * used, and afterwards the set's profile (or the one used before). A device offline at an edge gets it when it comes
 * back, while the window is still in that state. Each edge is audited (no user) with the devices it reached.
 */
import {
  configChangeResultSchema, lastEdge, nextEdge, readSetDoc, windowOpenAt,
  type ConfigSetDoc, type Schedule, type ScheduleState,
} from "@segap/shared";
import { HOTSPOT_TIMEOUT_MS } from "../agents/hub.js";
import { audit } from "../audit.js";
import { background } from "../background.js";
import type { Ctx } from "../context.js";
import { exec, iso, many, one } from "../db.js";
import { HttpError, notFound } from "../http.js";
import { pool } from "../pool.js";
import { latestRow, liveEngineState, storeRevision } from "./configs.js";
import { clock, defaultSetId, resolveSet, setMembers, syncDevice, type MemberRow } from "./configsets.js";

type Json = Record<string, unknown>;
type Sched = Schedule & { id: string };

const TICK_MS = 60_000;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface StateRow {
  schedule_id: string;
  open: boolean;
  edge_at: Date;
  reached: number;
}

/** A change an agent op made (network.enable, profile.select), stored as the server's (no user). */
async function storeSystemChange(ctx: Ctx, deviceId: string, data: unknown, comment: string): Promise<void> {
  const r = configChangeResultSchema.safeParse(data);
  if (!r.success || !r.data.rev || !r.data.config) return;
  await storeRevision(ctx.db, ctx.ring, "device", deviceId, r.data.rev, r.data.config, "server", null, comment);
  await exec(ctx.db, "UPDATE devices SET config_rev = $2 WHERE id = $1", [deviceId, r.data.rev]);
}

/** The ids of the profiles and networks on [deviceId] now, and its profile in use. */
async function deviceItems(ctx: Ctx, deviceId: string): Promise<{ profiles: string[]; networks: string[]; active: string | null }> {
  const row = await latestRow(ctx.db, "device", deviceId);
  const c = (row?.config ?? {}) as Json;
  const ids = (k: string) => (Array.isArray(c[k]) ? (c[k] as unknown[]).map((x) => (x && typeof x === "object" ? String((x as Json)["id"] ?? "") : "")) : []);
  return { profiles: ids("profiles"), networks: ids("groups"), active: typeof c["activeProfile"] === "string" ? c["activeProfile"] : null };
}

const engineState = (d: Pick<MemberRow, "last_tel">): string | null => {
  const phone = (d.last_tel?.["phone"] ?? null) as Json | null;
  const engine = (phone?.["engine"] ?? null) as Json | null;
  return typeof engine?.["state"] === "string" ? (engine["state"] as string) : null;
};

/**
 * Schedule [s]'s state ([open]) on device [d] now: what it did ("done", "skipped: …"), and for a profile window that
 * opened the profile it used before. Throws when the device refused or is offline.
 */
async function applyEdge(ctx: Ctx, d: Pick<MemberRow, "id" | "name" | "last_tel">, doc: ConfigSetDoc, s: Sched, open: boolean, prevProfile: string | null):
  Promise<{ result: string; prev?: string | null }> {
  const t = s.target;
  if (t.kind === "hotspot") {
    const st = (await liveEngineState(ctx.agents, d.id)) ?? engineState(d);
    if (open && (st === "RUNNING" || st === "STARTING")) return { result: "skipped: the hotspot runs already" };
    if (!open && st === "STOPPED") return { result: "skipped: the hotspot is off already" };
    await ctx.agents.request(d.id, open ? "hotspot.start" : "hotspot.stop", {}, HOTSPOT_TIMEOUT_MS);
    return { result: "done" };
  }
  const items = await deviceItems(ctx, d.id);
  if (t.kind === "network") {
    if (!items.networks.includes(t.network)) return { result: "skipped: the network is not on this device" };
    const data = await ctx.agents.request(d.id, "network.enable", { groupId: t.network, on: open }, HOTSPOT_TIMEOUT_MS);
    await storeSystemChange(ctx, d.id, data, `schedule ${s.name}: network ${open ? "on" : "off"}`);
    return { result: "done" };
  }
  const target = open ? t.profile : doc.activeProfile ?? prevProfile;
  // the profile used before the window: never the window's own (a set sync may have switched to it already, and
  // recorded the one before: services/configsets.ts noteScheduledProfile)
  const prev = open && items.active !== t.profile ? items.active : undefined;
  if (!target) return { result: "skipped: no profile to go back to", prev };
  if (!items.profiles.includes(target)) return { result: "skipped: the profile is not on this device", prev };
  if (items.active === target) return { result: "done", prev };
  const data = await ctx.agents.request(d.id, "profile.select", { id: target }, HOTSPOT_TIMEOUT_MS);
  await storeSystemChange(ctx, d.id, data, `schedule ${s.name}: profile ${target}`);
  return { result: "done", prev };
}

async function recordDevice(ctx: Ctx, deviceId: string, setId: string, scheduleId: string, edgeAt: Date, result: string, prev?: string | null): Promise<void> {
  await exec(ctx.db, `INSERT INTO device_schedule_state (device_id, set_id, schedule_id, edge_at, result, prev_profile, applied_at)
      VALUES ($1, $2, $3, $4, $5, $6, now())
    ON CONFLICT (device_id, set_id, schedule_id) DO UPDATE SET edge_at = EXCLUDED.edge_at, result = EXCLUDED.result,
      prev_profile = CASE WHEN $7 THEN EXCLUDED.prev_profile ELSE device_schedule_state.prev_profile END, applied_at = now()`,
  [deviceId, setId, scheduleId, edgeAt, result.slice(0, 500), prev ?? null, prev !== undefined]);
}

/** Runs the schedules every minute; [tick] is one check (tests call it with ctx.now injected). */
export class ScheduleRunner {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(private ctx: Ctx) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => background(this.ctx.log, "the schedules' check failed", this.tick()), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One check of every set's schedules (a check still running is waited for, not run twice). */
  tick(): Promise<void> {
    if (!this.running) this.running = this.check().finally(() => { this.running = null; });
    return this.running;
  }

  private async check(): Promise<void> {
    const { ctx } = this;
    const now = clock(ctx);
    // schedules are not secret: the stored document is read as it is
    const sets = await many<{ id: string; name: string; doc: Json }>(ctx.db, "SELECT id, name, doc FROM config_sets");
    for (const set of sets) {
      const doc = readSetDoc(set.doc);
      const live = doc.schedules.filter((s) => s.enabled).map((s) => s.id);
      // a schedule removed or switched off is forgotten: switched on again, it starts from its state then
      await exec(ctx.db, "DELETE FROM schedule_state WHERE set_id = $1 AND NOT (schedule_id = ANY($2))", [set.id, live]);
      await exec(ctx.db, "DELETE FROM device_schedule_state WHERE set_id = $1 AND NOT (schedule_id = ANY($2))", [set.id, live]);
      for (const s of doc.schedules) {
        if (!s.enabled) continue;
        const open = windowOpenAt(s, now);
        const row = await one<StateRow>(ctx.db, "SELECT schedule_id, open, edge_at, reached FROM schedule_state WHERE set_id = $1 AND schedule_id = $2", [set.id, s.id]);
        if (!row) {
          // first seen: its state as it is, no edge (a window open now was not opened by the server)
          await exec(ctx.db, "INSERT INTO schedule_state (set_id, schedule_id, open, edge_at, reached) VALUES ($1, $2, $3, $4, 0) ON CONFLICT DO NOTHING",
            [set.id, s.id, open, lastEdge(s, now)?.at ?? now]);
          continue;
        }
        if (row.open === open) continue;
        await this.edge(set, doc, s, open, lastEdge(s, now)?.at ?? now);
      }
    }
  }

  /** Schedule [s] of [set] opened or closed at [at]: every device following the set gets it (offline ones: when they come back). */
  private async edge(set: { id: string; name: string }, storedDoc: ConfigSetDoc, s: Sched, open: boolean, at: Date): Promise<void> {
    const { ctx } = this;
    await exec(ctx.db, "UPDATE schedule_state SET open = $3, edge_at = $4, reached = 0 WHERE set_id = $1 AND schedule_id = $2", [set.id, s.id, open, at]);
    const members = await setMembers(ctx, set.id);
    const results = await pool(members, 8, async (d) => {
      if (!ctx.agents.isOnline(d.id)) {
        await recordDevice(ctx, d.id, set.id, s.id, at, "waiting");
        return "waiting";
      }
      try {
        const prev = await one<{ prev_profile: string | null }>(ctx.db,
          "SELECT prev_profile FROM device_schedule_state WHERE device_id = $1 AND set_id = $2 AND schedule_id = $3", [d.id, set.id, s.id]);
        const r = await applyEdge(ctx, d, storedDoc, s, open, prev?.prev_profile ?? null);
        await recordDevice(ctx, d.id, set.id, s.id, at, r.result, r.prev);
        return r.result === "done" ? "done" : "skipped";
      } catch (e) {
        const offline = e instanceof HttpError && e.code === "offline";
        await recordDevice(ctx, d.id, set.id, s.id, at, offline ? "waiting" : `failed: ${errText(e)}`);
        return offline ? "waiting" : "failed";
      }
    });
    const n = (k: string) => results.filter((x) => x === k).length;
    await exec(ctx.db, "UPDATE schedule_state SET reached = $3 WHERE set_id = $1 AND schedule_id = $2", [set.id, s.id, n("done")]);
    await audit(ctx.db, { userId: null, action: "schedule.edge", targetType: "config_set", targetId: set.id,
      summary: `config set ${set.name}: schedule ${s.name} ${open ? "opened" : "closed"} (${what(s, open, storedDoc.activeProfile)}): ${n("done")} devices reached, ${n("waiting")} waiting (offline)` +
        `${n("skipped") ? `, ${n("skipped")} skipped` : ""}${n("failed") ? `, ${n("failed")} failed` : ""}`,
      details: { scheduleId: s.id, open, at: at.toISOString(), done: n("done"), waiting: n("waiting"), skipped: n("skipped"), failed: n("failed") } });
    // a network's state and a profile window are part of the merge: the devices' set state follows (nothing is pushed when it matches)
    if (s.target.kind !== "hotspot") {
      await pool(members.filter((d) => ctx.agents.isOnline(d.id)), 4, (d) => syncDevice(ctx, d.id, { manual: false, userId: null })
        .catch((e: unknown) => ctx.log.warn({ err: e, deviceId: d.id }, "schedule: the set sync after an edge failed")));
    }
  }
}

function what(s: Sched, open: boolean, setProfile: string | null): string {
  const t = s.target;
  if (t.kind === "hotspot") return open ? "hotspot on" : "hotspot off";
  if (t.kind === "network") return `network ${t.network} ${open ? "on" : "off"}`;
  if (open) return `profile ${t.profile}`;
  return setProfile ? `back to the set's profile ${setProfile}` : "back to the profile each device used before";
}

/**
 * At a device's hello (after its set sync): the edges it missed while offline, when the window is still in that
 * state. A network's state came with the set sync already.
 */
export async function atHello(ctx: Ctx, deviceId: string): Promise<void> {
  const d = await one<MemberRow>(ctx.db, `SELECT d.id, d.name, d.last_tel, d.config_set_mode, d.config_set_id, s.config_set_id AS site_set_id
    FROM devices d LEFT JOIN sites s ON s.id = d.site_id WHERE d.id = $1 AND d.deleted_at IS NULL`, [deviceId]);
  if (!d) return;
  const f = resolveSet(d, await defaultSetId(ctx.db));
  if (!f.setId) return;
  const rows = await many<{ schedule_id: string; prev_profile: string | null; open: boolean; edge_at: Date }>(ctx.db,
    `SELECT x.schedule_id, x.prev_profile, s.open, s.edge_at FROM device_schedule_state x
       JOIN schedule_state s ON s.set_id = x.set_id AND s.schedule_id = x.schedule_id
      WHERE x.device_id = $1 AND x.set_id = $2 AND x.result = 'waiting' AND x.edge_at = s.edge_at`, [deviceId, f.setId]);
  if (!rows.length) return;
  const set = await one<{ name: string; doc: Json }>(ctx.db, "SELECT name, doc FROM config_sets WHERE id = $1", [f.setId]);
  if (!set) return;
  const doc = readSetDoc(set.doc);
  for (const r of rows) {
    const s = doc.schedules.find((x) => x.id === r.schedule_id);
    if (!s || !s.enabled) continue;
    let result: string;
    let prev: string | null | undefined;
    if (s.target.kind === "network") result = "done";
    else {
      try {
        const out = await applyEdge(ctx, d, doc, s, r.open, r.prev_profile);
        result = out.result;
        prev = out.prev;
      } catch (e) {
        if (e instanceof HttpError && e.code === "offline") continue;
        result = `failed: ${errText(e)}`;
      }
    }
    await recordDevice(ctx, deviceId, f.setId, s.id, r.edge_at, result, prev);
    await audit(ctx.db, { userId: null, action: "schedule.catchup", targetType: "device", targetId: deviceId,
      summary: `${d.name}: schedule ${s.name} of config set ${set.name} (${what(s, r.open, doc.activeProfile)}) after it came back: ${result}` });
  }
}

/** The schedules of set [setId] with their state now and their next edge. */
export async function scheduleStates(ctx: Ctx, setId: string): Promise<ScheduleState[]> {
  const set = await one<{ doc: Json }>(ctx.db, "SELECT doc FROM config_sets WHERE id = $1", [setId]);
  if (!set) throw notFound("no such config set");
  const doc = readSetDoc(set.doc);
  const now = clock(ctx);
  const rows = new Map((await many<StateRow>(ctx.db, "SELECT schedule_id, open, edge_at, reached FROM schedule_state WHERE set_id = $1", [setId])).map((r) => [r.schedule_id, r]));
  const waiting = new Map((await many<{ schedule_id: string; n: number }>(ctx.db,
    `SELECT x.schedule_id, count(*)::int AS n FROM device_schedule_state x JOIN schedule_state s ON s.set_id = x.set_id AND s.schedule_id = x.schedule_id
      WHERE x.set_id = $1 AND x.result = 'waiting' AND x.edge_at = s.edge_at GROUP BY x.schedule_id`, [setId])).map((r) => [r.schedule_id, r.n]));
  return doc.schedules.map((s) => {
    const r = rows.get(s.id);
    return {
      scheduleId: s.id, name: s.name, enabled: s.enabled, open: s.enabled && windowOpenAt(s, now), lastEdgeAt: r ? iso(r.edge_at) : null,
      nextEdgeAt: s.enabled ? nextEdge(s, now)?.at.toISOString() ?? null : null, reached: r?.reached ?? 0, waiting: waiting.get(s.id) ?? 0,
    };
  });
}
