/*
 * Config sets (CONFIG-SETS.md section 1): named sets of profiles, networks, client controls, schedules and defaults
 * that SegAP devices follow (linked), one of them the default. Their revisions (secrets encrypted) and rollbacks, which
 * set a device follows, syncing a device with it (the merge is pure: shared configsets/merge.ts, composed with the
 * access policy's share and the address plan's block), its state, drift, leaving a set, the device page's edits
 * (keepSet), assignments of devices and sites, Sync now and the periodic round. HaLow units in sets are
 * services/setunits.ts.
 */
import {
  CAP_AUTO24, CAP_CARRIERS, CAP_ESP32, CAP_MULTINET, CAP_RADIO_5G, CAP_TS_ROUTES, carriersIn, esp32Warnings, isFleetId, EMPTY_CONFIG_SET_DOC, EMPTY_MANAGED, applySet, leafPaths, leaveSet, machineSuffix, maskSetDoc, normalizeSetDoc,
  readSetDoc, scheduleEffect, segapIpv4, setDocProblems, SET_SECRET_PATHS, windowOpenAt,
  type ConfigSetCheckResult, type ConfigSetDoc, type ConfigSetDocInput, type ConfigSetMode, type ConfigSetPlatform, type ConfigSetRevision,
  type ConfigSetRevisionDetail, type ConfigSetStatusCounts, type ConfigSetSummary, type ConfigSetSyncResult, type ConfigSetVia,
  type ConfigSetView, type DeviceSetState, type SetDevice, type SetDeviceState, type SetManaged, type SetSyncStatus, type SetUnitState,
} from "@segap/shared";
import { HOTSPOT_TIMEOUT_MS } from "../agents/hub.js";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import {
  canonicalJson, decryptSecrets, encryptSecrets, SEGAP_SECRET_PATHS, sha256hex, unmaskSecrets, type KeyRing, type SecretPath,
} from "../crypto.js";
import { exec, iso, many, one, tx, type Queryable } from "../db.js";
import { badRequest, conflict, HttpError, notFound } from "../http.js";
import { pool } from "../pool.js";
import { keepAddressing, planSettings, reapplyPolicy } from "./addressing.js";
import { latestRow, liveEngineState, pushDeviceConfig, storeChangeResult } from "./configs.js";
import { keepShare } from "./policy.js";
import * as setunits from "./setunits.js";

type Json = Record<string, unknown>;

const PATHS = SET_SECRET_PATHS as SecretPath[];
/** Devices synced at once (each a config.put of up to two minutes). */
const SYNC_PARALLEL = 8;
/**
 * How long a request (saving a set, Sync now, changing who follows it) waits for one device: a push goes on after it
 * and its result shows on the device and the set's members. A device that doesn't answer never holds up the save.
 */
export const syncWait = { ms: 10_000 };
/** A sync left "syncing" this long (the server restarted meanwhile) is tried again by the round. */
const STUCK_MS = 2 * 60_000;

export const clock = (ctx: Ctx): Date => ctx.now?.() ?? new Date();
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/* ---------------------------------------------------------------- rows */

interface SetRow {
  id: string;
  name: string;
  description: string;
  is_default: boolean;
  rev: number;
  doc: Json;
  created_at: Date;
  updated_at: Date;
  updated_by: string | null;
  username: string | null;
}

const SET_SELECT = "SELECT s.*, u.username FROM config_sets s LEFT JOIN users u ON u.id = s.updated_by";

async function setRow(db: Queryable, id: string): Promise<SetRow | null> {
  return one<SetRow>(db, `${SET_SELECT} WHERE s.id = $1`, [id]);
}

async function mustSet(db: Queryable, id: string): Promise<SetRow> {
  const r = await setRow(db, id);
  if (!r) throw notFound("no such config set");
  return r;
}

export async function defaultSetId(db: Queryable): Promise<string | null> {
  return (await one<{ id: string }>(db, "SELECT id FROM config_sets WHERE is_default"))?.id ?? null;
}

/** A stored document with its secrets in clear. */
export function clearDoc(ring: KeyRing, doc: unknown): ConfigSetDoc {
  return readSetDoc(decryptSecrets(ring, doc, PATHS));
}

const encDoc = (ring: KeyRing, doc: ConfigSetDoc) => JSON.stringify(encryptSecrets(ring, doc, PATHS));

/** A SegAP device as config sets see it: which set it follows and what the merge needs. */
const NETWORK_CHANGE = /^network ".*" (added|removed|taken over|kept as)/;
let policyTimer: ReturnType<typeof setTimeout> | null = null;

/** Re-applies the applied access policy once, a few seconds after the last change of networks or their subnets. */
export function reapplyPolicySoon(ctx: Ctx, userId: string | null): void {
  if (policyTimer) clearTimeout(policyTimer);
  policyTimer = setTimeout(() => {
    policyTimer = null;
    void reapplyPolicy(ctx, userId).catch((e: unknown) => ctx.log.warn({ err: e }, "config set: re-applying the access policy failed"));
  }, 5_000);
  policyTimer.unref?.();
}

/**
 * The networks a merge only switches on or off ([before] and [after] equal otherwise, the same networks in the same
 * order), or null when anything else changes.
 */
/**
 * A sync that switched the device onto an open profile schedule's profile (it came back, or joined the set, inside the
 * window) records the profile it used before, for the window's close (services/schedules.ts).
 */
async function noteScheduledProfile(ctx: Ctx, deviceId: string, setId: string, doc: ConfigSetDoc, before: Json, after: Json): Promise<void> {
  const was = typeof before["activeProfile"] === "string" ? (before["activeProfile"] as string) : null;
  const now = after["activeProfile"];
  if (!was || was === now) return;
  const at = clock(ctx);
  const s = doc.schedules.find((x) => x.enabled && x.target.kind === "profile" && x.target.profile === now && windowOpenAt(x, at));
  if (!s) return;
  await exec(ctx.db, `INSERT INTO device_schedule_state (device_id, set_id, schedule_id, edge_at, result, prev_profile)
      VALUES ($1, $2, $3, now(), 'done', $4)
    ON CONFLICT (device_id, set_id, schedule_id) DO UPDATE SET prev_profile = EXCLUDED.prev_profile`, [deviceId, setId, s.id, was]);
}

/**
 * A phone without root runs the phone's own hotspot (the Shizuku engine, README "Without root"): one network, the first
 * network's password. A set's networks reach its configuration, but are on the air only with the root engine.
 */
export const ONE_NETWORK_NOTE = "a phone without root (Shizuku engine) runs only its first network: the set's networks are kept for when it has root";
function oneNetwork(m: Pick<MemberRow, "platform" | "root">, doc: Pick<ConfigSetDoc, "networks">): boolean {
  return m.platform !== "openwrt" && m.root !== true && doc.networks.some((n) => n.platforms.includes("android"));
}

export function networkToggles(before: Json, after: Json): { groupId: string; name: string; on: boolean }[] | null {
  const a = Array.isArray(before["groups"]) ? (before["groups"] as Json[]) : [];
  const b = Array.isArray(after["groups"]) ? (after["groups"] as Json[]) : [];
  if (a.length !== b.length || a.some((g, i) => g["id"] !== b[i]!["id"])) return null;
  const strip = (c: Json): Json => ({ ...c, groups: (Array.isArray(c["groups"]) ? (c["groups"] as Json[]) : []).map((g) => ({ ...g, enabled: null })) });
  if (canonicalJson(strip(before)) !== canonicalJson(strip(after))) return null;
  const out: { groupId: string; name: string; on: boolean }[] = [];
  b.forEach((g, i) => {
    if ((a[i]!["enabled"] !== false) !== (g["enabled"] !== false)) out.push({ groupId: String(g["id"]), name: String(g["name"] ?? g["id"]), on: g["enabled"] !== false });
  });
  return out;
}

export interface MemberRow {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  root?: boolean | null;
  mac: string | null;
  caps: string[];
  ts_auto_login: boolean;
  last_tel: Json | null;
  site_id: string | null;
  site_name: string | null;
  site_set_id: string | null;
  config_set_mode: ConfigSetMode;
  config_set_id: string | null;
}

const MEMBERS = `SELECT d.id, d.name, d.platform, d.online, d.root, d.mac, d.caps, d.ts_auto_login, d.last_tel, d.site_id, s.name AS site_name,
    s.config_set_id AS site_set_id, d.config_set_mode, d.config_set_id
  FROM devices d LEFT JOIN sites s ON s.id = d.site_id WHERE d.deleted_at IS NULL`;

async function memberRow(db: Queryable, deviceId: string): Promise<MemberRow | null> {
  return one<MemberRow>(db, `${MEMBERS} AND d.id = $1`, [deviceId]);
}

async function memberRows(db: Queryable): Promise<MemberRow[]> {
  return many<MemberRow>(db, `${MEMBERS} ORDER BY lower(d.name)`);
}

/** Which set a device (or unit) follows: its own, its site's, the default, or none (CONFIG-SETS.md 1.2). */
export function resolveSet(r: { config_set_mode: ConfigSetMode; config_set_id: string | null; site_set_id: string | null }, defaultId: string | null,
  own: "device" | "unit" = "device"): { setId: string | null; via: ConfigSetVia } {
  if (r.config_set_mode === "none") return { setId: null, via: "none" };
  if (r.config_set_mode === "set" && r.config_set_id) return { setId: r.config_set_id, via: own };
  if (r.site_set_id) return { setId: r.site_set_id, via: "site" };
  return defaultId ? { setId: defaultId, via: "default" } : { setId: null, via: "none" };
}

const platformOf = (p: string): ConfigSetPlatform => (p === "openwrt" ? "openwrt" : "android");
/** [config]: its stored configuration. What is plugged in now never counts: a board unplugged for an hour must not change a set's result. */
function setDevice(d: MemberRow, config: Json): SetDevice {
  const has = (cap: string) => d.caps.includes(cap);
  const base: SetDevice = { platform: platformOf(d.platform), name: d.name, mac4: machineSuffix(d.mac, d.id), site: d.site_name, auto24: has(CAP_AUTO24) };
  if (!has(CAP_ESP32)) return base;
  return { ...base, bands: has(CAP_RADIO_5G) ? ["2g", "5g"] : ["2g"],
    ...(has(CAP_CARRIERS) ? { carriers: carriersIn(config), multinet: has(CAP_MULTINET), routes: has(CAP_TS_ROUTES) } : { oneNetwork: true }) };
}

interface StateRow {
  device_id: string;
  set_id: string | null;
  status: SetSyncStatus;
  message: string | null;
  problems: string[];
  managed: SetManaged;
  applied_rev: number | null;
  desired_hash: string | null;
  failed_hash: string | null;
  synced_at: Date | null;
  updated_at: Date;
}

async function stateRow(db: Queryable, deviceId: string): Promise<StateRow | null> {
  return one<StateRow>(db, "SELECT * FROM device_set_state WHERE device_id = $1", [deviceId]);
}

const managedOf = (st: StateRow | null): SetManaged => ({ ...EMPTY_MANAGED, ...(st?.managed ?? {}) });

/**
 * An ESP32 device answers `busy` while its setup page tries settings: what the set wants waits until they are kept or undone
 * (the device then sends `config.changed`, and its next hello or the round looks again).
 */
const TRIAL = "waits: somebody is trying settings on the device's setup page";
const isBusy = (e: unknown) => e instanceof HttpError && (e.details as { agentCode?: unknown } | undefined)?.agentCode === "busy";
export async function waitsForTrial(db: Queryable, deviceId: string): Promise<boolean> {
  const st = await stateRow(db, deviceId);
  return st?.status === "pending" && st.message === TRIAL;
}

interface StatePatch {
  setId: string | null;
  status: SetSyncStatus;
  message?: string | null;
  problems?: string[];
  managed?: SetManaged;
  appliedRev?: number | null;
  desiredHash?: string | null;
  failedHash?: string | null;
  /** The device has the set's result now. */
  synced?: boolean;
}

/** Writes a device's state; what [p] leaves out keeps its stored value (message and problems: cleared). */
async function saveState(db: Queryable, deviceId: string, p: StatePatch): Promise<void> {
  await exec(db, `INSERT INTO device_set_state (device_id, set_id, status, message, problems, managed, applied_rev, desired_hash, failed_hash, synced_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, coalesce($6::jsonb, '{"profiles":[],"networks":[],"blocked":[],"fixed":[]}'::jsonb), $7, $8, $9, CASE WHEN $10 THEN now() END, now())
    ON CONFLICT (device_id) DO UPDATE SET set_id = EXCLUDED.set_id, status = EXCLUDED.status, message = EXCLUDED.message, problems = EXCLUDED.problems,
      managed = coalesce($6::jsonb, device_set_state.managed),
      applied_rev = CASE WHEN $11 THEN EXCLUDED.applied_rev ELSE device_set_state.applied_rev END,
      desired_hash = CASE WHEN $12 THEN EXCLUDED.desired_hash ELSE device_set_state.desired_hash END,
      failed_hash = CASE WHEN $13 THEN EXCLUDED.failed_hash ELSE device_set_state.failed_hash END,
      synced_at = CASE WHEN $10 THEN now() ELSE device_set_state.synced_at END, updated_at = now()`,
  [deviceId, p.setId, p.status, p.message ?? null, p.problems ?? [], p.managed ? JSON.stringify(p.managed) : null, p.appliedRev ?? null,
    p.desiredHash ?? null, p.failedHash ?? null, p.synced === true, p.appliedRev !== undefined, p.desiredHash !== undefined, p.failedHash !== undefined]);
}

/* ---------------------------------------------------------------- per-device serialisation */

const locks = new Map<string, Promise<unknown>>();

/** Runs [fn] after every earlier sync of [deviceId] (a hello, the round and a save may meet). */
async function locked<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(deviceId) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  locks.set(deviceId, run);
  try {
    return await run;
  } finally {
    if (locks.get(deviceId) === run) locks.delete(deviceId);
  }
}

/* ---------------------------------------------------------------- syncing a device */

export type DeviceSyncResult = ConfigSetSyncResult["devices"][number];

export interface SyncOptions {
  /** Sync now (also retries a failed result). */
  manual: boolean;
  /** null: the system. */
  userId: string | null;
}

/** The set's Tailscale auto-login on the device row (CONFIG-SETS.md 1.4). */
async function applyTsAutoLogin(ctx: Ctx, d: MemberRow, doc: ConfigSetDoc, setName: string): Promise<void> {
  const want = doc.defaults.tsAutoLogin;
  if (want === undefined || want === d.ts_auto_login) return;
  await exec(ctx.db, "UPDATE devices SET ts_auto_login = $2 WHERE id = $1", [d.id, want]);
  d.ts_auto_login = want;
  await audit(ctx.db, { userId: null, action: "device.update", targetType: "device", targetId: d.id,
    summary: `${d.name}: automatic Tailscale login ${want ? "on" : "off"} (config set ${setName})`, details: { tsAutoLogin: want } });
  void ctx.live.pushDevice(d.id);
}

/** The merge of set [set] into [d]'s latest configuration, or why there is none. */
async function mergeFor(ctx: Ctx, d: MemberRow, set: SetRow, doc: ConfigSetDoc, managed: SetManaged, configOverride?: Json) {
  const row = await latestRow(ctx.db, "device", d.id);
  if (!row && !configOverride) return null;
  const clear = configOverride ?? (decryptSecrets(ctx.ring, row!.config, SEGAP_SECRET_PATHS) as Json);
  // With the address plan on, a set's new network takes a subnet of the device's block also on a device that doesn't
  // keep the plan's key itself (an app before `addressing`): the key is given to the merge only, never pushed.
  let input = clear;
  let lent = false;
  if (!segapIpv4.addressingBlock(clear) && (await planSettings(ctx.db)).enabled) {
    const b = await one<{ block: string }>(ctx.db, "SELECT block FROM device_address_blocks WHERE device_id = $1", [d.id]);
    if (b) {
      input = { ...clear, addressing: { managed: true, block: b.block, prefix: 24 } };
      lent = true;
    }
  }
  let r = applySet({ config: input, doc, device: setDevice(d, clear), managed, schedules: scheduleEffect(doc, clock(ctx)) });
  if (lent) {
    const { addressing: _lent, ...config } = r.config;
    r = { ...r, config, changed: canonicalJson(config) !== canonicalJson(clear) };
  }
  return { row, clear, r };
}

/**
 * Syncs device [deviceId] with the set it follows (CONFIG-SETS.md 1.4): the merge, composed with the access policy's
 * share and the address plan's block, pushed when it changes the device's configuration and the device is online.
 * A result the device refused (or with a problem) is not pushed again by itself ([opts.manual]: it is).
 */
export async function syncDevice(ctx: Ctx, deviceId: string, opts: SyncOptions): Promise<DeviceSyncResult> {
  return locked(deviceId, () => syncNow(ctx, deviceId, opts, 1));
}

async function syncNow(ctx: Ctx, deviceId: string, opts: SyncOptions, attempt: number): Promise<DeviceSyncResult> {
  const d = await memberRow(ctx.db, deviceId);
  if (!d) throw notFound("no such device");
  const base = { deviceId, name: d.name };
  const f = resolveSet(d, await defaultSetId(ctx.db));
  const st = await stateRow(ctx.db, deviceId);
  if (!f.setId) return leaveNow(ctx, d, st, opts);
  const set = await mustSet(ctx.db, f.setId);
  const doc = clearDoc(ctx.ring, set.doc);
  await applyTsAutoLogin(ctx, d, doc, set.name);
  const m = await mergeFor(ctx, d, set, doc, managedOf(st));
  if (!m) {
    const message = "the server has no configuration of this device yet";
    await saveState(ctx.db, deviceId, { setId: set.id, status: "pending", message });
    return { ...base, result: "pending", message };
  }
  const { row, clear, r } = m;
  const desired = await keepShare(ctx.db, deviceId, await keepAddressing(ctx.db, deviceId, r.config));
  const hash = sha256hex(canonicalJson(desired));
  if (r.problems.length) {
    const message = `the set can't go to this device: ${r.problems.join("; ")}`;
    if (st?.failed_hash !== hash || st.set_id !== set.id) {
      await audit(ctx.db, { userId: opts.userId, action: "configset.device.sync", targetType: "device", targetId: deviceId,
        summary: `${d.name}: config set ${set.name} rev ${set.rev} not applied: ${r.problems.join("; ")}`.slice(0, 500), details: { setId: set.id, rev: set.rev, problems: r.problems } });
    }
    await saveState(ctx.db, deviceId, { setId: set.id, status: "failed", message: message.slice(0, 2000), problems: r.problems, desiredHash: hash, failedHash: hash });
    void ctx.live.pushDevice(deviceId);
    return { ...base, result: "failed", message };
  }
  if (!r.changed) {
    await saveState(ctx.db, deviceId, { setId: set.id, status: "in-sync", managed: r.managed, appliedRev: set.rev, desiredHash: hash, failedHash: null, synced: true });
    return { ...base, result: "unchanged", message: null };
  }
  if (!opts.manual && st?.status === "failed" && st.failed_hash === hash && st.set_id === set.id) {
    return { ...base, result: "failed", message: st.message };
  }
  if (!ctx.agents.isOnline(deviceId)) {
    const message = "offline: it gets the change when it connects";
    await saveState(ctx.db, deviceId, { setId: set.id, status: "pending", message, desiredHash: hash });
    return { ...base, result: "pending", message };
  }
  await saveState(ctx.db, deviceId, { setId: set.id, status: "syncing", desiredHash: hash });
  void ctx.live.pushDevice(deviceId);
  // Only networks switched on or off (a schedule's window): switched live, one by one, without a push or a restart.
  const toggles = networkToggles(m.clear, r.config);
  if (toggles?.length) {
    try {
      for (const t of toggles) {
        const data = await ctx.agents.request(deviceId, "network.enable", { groupId: t.groupId, on: t.on }, HOTSPOT_TIMEOUT_MS);
        await storeChangeResult(ctx.db, ctx.ring, deviceId, data, opts.userId, `config set ${set.name}: network ${t.name} ${t.on ? "on" : "off"}`);
      }
      await saveState(ctx.db, deviceId, { setId: set.id, status: "in-sync", message: null, managed: r.managed, appliedRev: set.rev, desiredHash: hash, failedHash: null, synced: true });
      await audit(ctx.db, { userId: opts.userId, action: "configset.device.sync", targetType: "device", targetId: deviceId,
        summary: `${d.name}: config set ${set.name} rev ${set.rev}: ${r.summary.join("; ") || "networks switched"}`.slice(0, 500),
        details: { setId: set.id, rev: set.rev, summary: r.summary, toggles } });
      void ctx.live.pushDevice(deviceId);
      return { ...base, result: "pushed", message: `switched live: ${toggles.map((t) => `${t.name} ${t.on ? "on" : "off"}`).join(", ")}` };
    } catch (e) {
      if (e instanceof HttpError && e.code === "offline") {
        const message = "offline: it gets the change when it connects";
        await saveState(ctx.db, deviceId, { setId: set.id, status: "pending", message, desiredHash: hash });
        return { ...base, result: "pending", message };
      }
      // the device's own switch refused: the whole configuration is pushed instead (below)
      ctx.log.warn({ err: e, deviceId }, "config set: switching a network live failed; pushing the configuration");
    }
  }
  try {
    const res = await pushDeviceConfig(ctx.db, ctx.ring, ctx.agents, deviceId, desired, row!.rev, opts.userId, `config set ${set.name} (rev ${set.rev})`);
    // Linked: the set takes effect. A phone saves what its running hotspot can't change live and takes it at its next
    // start: restart it (as the address plan does); a router applies at once.
    let message: string | null = null;
    if (!res.applied && d.platform !== "openwrt") {
      if ((await liveEngineState(ctx.agents, deviceId)) === "RUNNING") {
        try {
          await ctx.agents.request(deviceId, "hotspot.start", {}, 90_000);
          message = "the hotspot restarted with the set's changes";
        } catch (e) {
          message = `saved; restart the hotspot to use the set's changes (${errText(e)})`;
        }
      } else {
        message = "saved; the hotspot takes it at its next start";
      }
    }
    await saveState(ctx.db, deviceId, { setId: set.id, status: "in-sync", message, managed: r.managed, appliedRev: set.rev, desiredHash: hash, failedHash: null, synced: true });
    await noteScheduledProfile(ctx, deviceId, set.id, doc, m.clear, r.config);
    // networks added, removed, taken over or kept as the device's own: the access policy names them (by name, id and
    // subnet): applied again once the pushes settle
    if (r.summary.some((l) => NETWORK_CHANGE.test(l))) reapplyPolicySoon(ctx, opts.userId);
    await audit(ctx.db, { userId: opts.userId, action: "configset.device.sync", targetType: "device", targetId: deviceId,
      summary: `${d.name}: config set ${set.name} rev ${set.rev}: ${r.summary.join("; ") || "server keys"}`.slice(0, 500),
      details: { setId: set.id, rev: set.rev, summary: r.summary, rev_after: res.rev } });
    void ctx.live.pushDevice(deviceId);
    return { ...base, result: "pushed", message };
  } catch (e) {
    if (e instanceof HttpError && e.code === "offline") {
      const message = "offline: it gets the change when it connects";
      await saveState(ctx.db, deviceId, { setId: set.id, status: "pending", message, desiredHash: hash });
      void ctx.live.pushDevice(deviceId);
      return { ...base, result: "pending", message };
    }
    if (isBusy(e)) {
      await saveState(ctx.db, deviceId, { setId: set.id, status: "pending", message: TRIAL, desiredHash: hash });
      void ctx.live.pushDevice(deviceId);
      return { ...base, result: "pending", message: TRIAL };
    }
    // the configuration changed on the device meanwhile (its current one is stored now): merged again, once
    if (e instanceof HttpError && e.status === 409 && attempt === 1) return syncNow(ctx, deviceId, opts, 2);
    const message = `the device refused the configuration: ${errText(e)}`.slice(0, 2000);
    await saveState(ctx.db, deviceId, { setId: set.id, status: "failed", message, problems: [], desiredHash: hash, failedHash: hash });
    await audit(ctx.db, { userId: opts.userId, action: "configset.device.sync", targetType: "device", targetId: deviceId,
      summary: `${d.name}: config set ${set.name} rev ${set.rev} failed: ${errText(e)}`.slice(0, 500), details: { setId: set.id, rev: set.rev, ok: false } });
    void ctx.live.pushDevice(deviceId);
    return { ...base, result: "failed", message };
  }
}

/** The device follows no set: the earlier set's items become its own (CONFIG-SETS.md 1.2). */
async function leaveNow(ctx: Ctx, d: MemberRow, st: StateRow | null, opts: SyncOptions): Promise<DeviceSyncResult> {
  const base = { deviceId: d.id, name: d.name };
  const none = async () => {
    await saveState(ctx.db, d.id, { setId: null, status: "none", managed: EMPTY_MANAGED, appliedRev: null, desiredHash: null, failedHash: null });
    return { ...base, result: "unchanged" as const, message: null };
  };
  const row = await latestRow(ctx.db, "device", d.id);
  if (!row) return none();
  const clear = decryptSecrets(ctx.ring, row.config, SEGAP_SECRET_PATHS) as Json;
  const l = leaveSet(clear);
  if (!l.changed) return none();
  const oldSet = st?.set_id ?? null;
  const desired = await keepShare(ctx.db, d.id, await keepAddressing(ctx.db, d.id, l.config));
  const hash = sha256hex(canonicalJson(desired));
  // refused before for the same result: not pushed again by itself (Sync now does)
  if (!opts.manual && st?.status === "failed" && st.failed_hash === hash) return { ...base, result: "failed", message: st.message };
  if (!ctx.agents.isOnline(d.id)) {
    const message = "offline: the set's items become its own when it connects";
    await saveState(ctx.db, d.id, { setId: oldSet, status: "pending", message });
    return { ...base, result: "pending", message };
  }
  try {
    await pushDeviceConfig(ctx.db, ctx.ring, ctx.agents, d.id, desired, row.rev, opts.userId, "left its config set: the set's items are its own now");
    await audit(ctx.db, { userId: opts.userId, action: "configset.device.leave", targetType: "device", targetId: d.id,
      summary: `${d.name} follows no config set: ${l.summary.join("; ")}`.slice(0, 500), details: { summary: l.summary } });
    void ctx.live.pushDevice(d.id);
    await saveState(ctx.db, d.id, { setId: null, status: "none", managed: EMPTY_MANAGED, appliedRev: null, desiredHash: null, failedHash: null });
    // the set's networks have new ids now (its own): the access policy names them
    if (l.summary.some((x) => NETWORK_CHANGE.test(x))) reapplyPolicySoon(ctx, opts.userId);
    return { ...base, result: "pushed", message: null };
  } catch (e) {
    const offline = (e instanceof HttpError && e.code === "offline") || isBusy(e);
    const message = isBusy(e) ? TRIAL : offline ? "offline: the set's items become its own when it connects" : `the device refused the configuration: ${errText(e)}`;
    await saveState(ctx.db, d.id, { setId: oldSet, status: offline ? "pending" : "failed", message: message.slice(0, 2000), ...(offline ? {} : { failedHash: hash }) });
    return { ...base, result: offline ? "pending" : "failed", message };
  }
}

/**
 * A configuration the device sent (or the server stored for it): merged with its set again; a difference is drift
 * (put back at the next round), none means it is in sync (CONFIG-SETS.md 1.4).
 */
export async function noteDeviceConfig(ctx: Ctx, deviceId: string): Promise<void> {
  await locked(deviceId, async () => {
    const d = await memberRow(ctx.db, deviceId);
    if (!d) return;
    const f = resolveSet(d, await defaultSetId(ctx.db));
    const st = await stateRow(ctx.db, deviceId);
    if (!f.setId) return;
    const set = await mustSet(ctx.db, f.setId);
    const doc = clearDoc(ctx.ring, set.doc);
    const m = await mergeFor(ctx, d, set, doc, managedOf(st));
    if (!m) return;
    const desired = await keepShare(ctx.db, deviceId, await keepAddressing(ctx.db, deviceId, m.r.config));
    const hash = sha256hex(canonicalJson(desired));
    if (m.r.problems.length) {
      await saveState(ctx.db, deviceId, { setId: set.id, status: "failed", message: `the set can't go to this device: ${m.r.problems.join("; ")}`.slice(0, 2000),
        problems: m.r.problems, desiredHash: hash, failedHash: hash });
    } else if (!m.r.changed) {
      await saveState(ctx.db, deviceId, { setId: set.id, status: "in-sync", managed: m.r.managed, appliedRev: set.rev, desiredHash: hash, failedHash: null, synced: true });
    } else if (st?.status === "failed" && st.failed_hash === hash && st.set_id === set.id) {
      return;
    } else if (st?.set_id === set.id && st.status !== "pending") {
      await saveState(ctx.db, deviceId, { setId: set.id, status: "drift", message: `changed on the device: ${m.r.summary.join("; ")}`.slice(0, 2000), desiredHash: hash });
    } else {
      await saveState(ctx.db, deviceId, { setId: set.id, status: "pending", message: "not synced with this set yet", desiredHash: hash });
    }
    void ctx.live.pushDevice(deviceId);
  });
}

/** At a device's hello (agents/routes.ts, after the address plan, before the access policy's share). */
export async function atHello(ctx: Ctx, deviceId: string): Promise<void> {
  const r = await syncDevice(ctx, deviceId, { manual: false, userId: null });
  if (r.result === "failed") ctx.log.warn({ deviceId, why: r.message }, "config set: the device didn't take its set");
}

/**
 * A configuration an admin saves on the device page (PUT /devices/:id/config, a rollback) goes through the same merge:
 * the set's items cannot be changed there. Masked secrets are filled in from the stored configuration first. Refused
 * (400) when the merge has a problem.
 */
export async function keepSet(ctx: Ctx, deviceId: string, config: Json): Promise<Json> {
  const d = await memberRow(ctx.db, deviceId);
  if (!d) return config;
  const f = resolveSet(d, await defaultSetId(ctx.db));
  if (!f.setId) return config;
  const set = await mustSet(ctx.db, f.setId);
  const doc = clearDoc(ctx.ring, set.doc);
  const row = await latestRow(ctx.db, "device", deviceId);
  const previous = row ? decryptSecrets(ctx.ring, row.config, SEGAP_SECRET_PATHS) : {};
  let clear: Json;
  try {
    clear = unmaskSecrets(config, previous, SEGAP_SECRET_PATHS) as Json;
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  const m = await mergeFor(ctx, d, set, doc, managedOf(await stateRow(ctx.db, deviceId)), await keepAddressing(ctx.db, deviceId, clear));
  if (m!.r.problems.length) {
    throw badRequest(`this configuration conflicts with config set ${set.name}: ${m!.r.problems.join("; ")}`, m!.r.problems);
  }
  return m!.r.config;
}

/* ---------------------------------------------------------------- syncing a set */

/** The devices following set [setId] now (resolved), with their rows. */
export async function setMembers(ctx: Ctx, setId: string): Promise<(MemberRow & { via: ConfigSetVia })[]> {
  const def = await defaultSetId(ctx.db);
  return (await memberRows(ctx.db)).flatMap((m) => {
    const f = resolveSet(m, def);
    return f.setId === setId ? [{ ...m, via: f.via }] : [];
  });
}

/** syncDevice, answered after syncWait at the latest: the push goes on by itself then. */
async function syncWithin(ctx: Ctx, m: { id: string; name: string }, opts: SyncOptions): Promise<DeviceSyncResult> {
  const done = syncDevice(ctx, m.id, opts)
    .catch((e: unknown): DeviceSyncResult => ({ deviceId: m.id, name: m.name, result: "failed", message: errText(e) }));
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<DeviceSyncResult>((r) => {
    timer = setTimeout(() => r({ deviceId: m.id, name: m.name, result: "running",
      message: "no answer yet: it goes on by itself, see Members for the result" }), syncWait.ms);
  });
  try {
    return await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Syncs the devices of set [setId] (all, or [deviceIds] among them) and its units. */
export async function syncSet(ctx: Ctx, setId: string, opts: SyncOptions & { deviceIds?: string[]; nodeIds?: string[]; devices?: boolean; units?: boolean }):
  Promise<ConfigSetSyncResult> {
  const members = await setMembers(ctx, setId);
  const chosen = opts.deviceIds ? members.filter((m) => opts.deviceIds!.includes(m.id)) : members;
  const devices = opts.devices === false ? [] : await pool(chosen, SYNC_PARALLEL, (m) => syncWithin(ctx, m, opts));
  let units: ConfigSetSyncResult["units"] = [];
  let jobId: string | null = null;
  if (opts.units !== false) {
    try {
      const u = await setunits.syncUnits(ctx, setId, { ...(opts.nodeIds ? { nodeIds: opts.nodeIds } : {}), manual: opts.manual, userId: opts.userId });
      units = u.units;
      jobId = u.jobId;
    } catch (e) {
      ctx.log.warn({ err: e, setId }, "config set: syncing its HaLow units failed");
    }
  }
  return { devices, units, jobId };
}

/** Sync now (operators): the set's devices (or the chosen ones) and units, failed ones included. */
export async function syncSetNow(ctx: Ctx, userId: string, setId: string, body: { deviceIds?: string[]; nodeIds?: string[] }): Promise<ConfigSetSyncResult> {
  const set = await mustSet(ctx.db, setId);
  const both = !body.deviceIds && !body.nodeIds;
  const r = await syncSet(ctx, setId, {
    manual: true, userId, ...(body.deviceIds ? { deviceIds: body.deviceIds } : {}), ...(body.nodeIds ? { nodeIds: body.nodeIds } : {}),
    devices: both || !!body.deviceIds, units: both || !!body.nodeIds,
  });
  const count = (k: string) => r.devices.filter((x) => x.result === k).length;
  await audit(ctx.db, { userId, action: "configset.sync", targetType: "config_set", targetId: setId,
    summary: `synced config set ${set.name} now: ${count("pushed")} pushed, ${count("unchanged")} unchanged, ${count("pending")} waiting, ${count("failed")} failed` +
      `${r.units.length ? `; ${r.units.length} HaLow units${r.jobId ? ` (job #${r.jobId})` : ""}` : ""}`,
    details: r });
  return r;
}

/** The periodic round (every 5 minutes): online devices in drift or pending (or not yet synced with their set), then the units. */
export async function setRound(ctx: Ctx): Promise<void> {
  const def = await defaultSetId(ctx.db);
  const revs = new Map((await many<{ id: string; rev: number }>(ctx.db, "SELECT id, rev FROM config_sets")).map((r) => [r.id, r.rev]));
  const states = new Map((await many<StateRow>(ctx.db, "SELECT * FROM device_set_state")).map((s) => [s.device_id, s]));
  const now = Date.now();
  const due = (await memberRows(ctx.db)).filter((m) => {
    if (!ctx.agents.isOnline(m.id)) return false;
    const f = resolveSet(m, def);
    const st = states.get(m.id);
    if (!st) return true;
    if ((st.set_id ?? null) !== f.setId) return !(f.setId === null && st.status === "none");
    if (st.status === "pending" || st.status === "drift") return true;
    if (st.status === "syncing") return now - new Date(st.updated_at).getTime() > STUCK_MS;
    if (st.status === "in-sync" && f.setId && st.applied_rev !== revs.get(f.setId)) return true;
    return false;
  });
  await pool(due, 4, (m) => syncDevice(ctx, m.id, { manual: false, userId: null })
    .catch((e: unknown) => ctx.log.warn({ err: e, deviceId: m.id }, "config set round: a device's sync failed")));
  await setunits.unitRound(ctx).catch((e: unknown) => ctx.log.warn({ err: e }, "config set round: HaLow units failed"));
}

/** Re-syncs devices whose set may have changed (an assignment, a site's set, the default, a set removed), in the background. */
function resyncDevices(ctx: Ctx, ids: string[], userId: string | null): Promise<DeviceSyncResult[]> {
  return pool(ids, SYNC_PARALLEL, (id) => syncWithin(ctx, { id, name: "?" }, { manual: false, userId }));
}

interface NodeMemberRow {
  id: string;
  config_set_mode: ConfigSetMode;
  config_set_id: string | null;
  site_set_id: string | null;
}

/** HaLow units by the set they follow now: [filter] picks the units (SQL over n and s). */
async function unitsBySet(ctx: Ctx, where: string, params: unknown[]): Promise<Map<string, string[]>> {
  const def = await defaultSetId(ctx.db);
  const rows = await many<NodeMemberRow>(ctx.db, `SELECT n.id, n.config_set_mode, n.config_set_id, s.config_set_id AS site_set_id
    FROM nodes n LEFT JOIN sites s ON s.id = n.site_id WHERE ${where}`, params);
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const f = resolveSet(r, def, "unit");
    if (f.setId) out.set(f.setId, [...(out.get(f.setId) ?? []), r.id]);
  }
  return out;
}

async function resyncUnits(ctx: Ctx, bySet: Map<string, string[]>, userId: string | null): Promise<void> {
  for (const [setId, nodeIds] of bySet) {
    await setunits.syncUnits(ctx, setId, { nodeIds, manual: false, userId }).catch((e: unknown) => ctx.log.warn({ err: e, setId }, "config set: syncing HaLow units failed"));
  }
}

/* ---------------------------------------------------------------- views */

function statusOf(st: StateRow | undefined, setId: string): { status: SetSyncStatus; message: string | null } {
  if (!st || st.set_id !== setId) return { status: "pending", message: "not synced with this set yet" };
  return { status: st.status, message: st.message };
}

function counts(statuses: SetSyncStatus[]): ConfigSetStatusCounts {
  const c: ConfigSetStatusCounts = { inSync: 0, pending: 0, syncing: 0, drift: 0, failed: 0 };
  for (const s of statuses) {
    if (s === "in-sync") c.inSync++;
    else if (s === "pending") c.pending++;
    else if (s === "syncing") c.syncing++;
    else if (s === "drift") c.drift++;
    else if (s === "failed") c.failed++;
  }
  return c;
}

function docCounts(doc: ConfigSetDoc): ConfigSetSummary["counts"] {
  return {
    profiles: doc.profiles.length, networks: doc.networks.length, blocked: doc.clients.blocked.length, fixed: doc.clients.fixed.length,
    schedules: doc.schedules.length, defaults: Object.values(doc.defaults).filter((v) => v !== undefined).length,
    halowPaths: leafPaths(doc.halow.config).size,
  };
}

async function unitStatesOf(ctx: Ctx, setId: string): Promise<SetUnitState[]> {
  try {
    return await setunits.unitStates(ctx, setId);
  } catch (e) {
    ctx.log.warn({ err: e, setId }, "config set: the HaLow units' states could not be read");
    return [];
  }
}

/** By device: the set's networks an ESP32 device has on no radio or port, for its owner to choose one. */
async function nowhereNotes(db: Queryable, members: Pick<MemberRow, "id" | "caps">[]): Promise<Map<string, string>> {
  const ids = members.filter((m) => m.caps.includes(CAP_CARRIERS)).map((m) => m.id);
  if (!ids.length) return new Map();
  const rows = await many<{ device_id: string; groups: Json[] | null; links: Json[] | null }>(db,
    `SELECT DISTINCT ON (device_id) device_id, config->'groups' AS groups, config->'usbLinks' AS links
       FROM device_configs WHERE device_id = ANY($1::uuid[]) ORDER BY device_id, id DESC`, [ids]);
  return new Map(rows.flatMap((r) => {
    const notes = esp32Warnings({ groups: (r.groups ?? []).filter((g) => isFleetId(g["id"])), usbLinks: r.links ?? [] });
    return notes.length ? [[r.device_id, notes.join("; ")] as const] : [];
  }));
}

interface Fleet {
  def: string | null;
  notes: Map<string, string>;
  members: MemberRow[];
  states: Map<string, StateRow>;
  sites: { id: string; name: string; config_set_id: string | null }[];
}

async function fleet(ctx: Ctx): Promise<Fleet> {
  const [def, members, states, sites] = await Promise.all([
    defaultSetId(ctx.db), memberRows(ctx.db), many<StateRow>(ctx.db, "SELECT * FROM device_set_state"),
    many<{ id: string; name: string; config_set_id: string | null }>(ctx.db, "SELECT id, name, config_set_id FROM sites ORDER BY lower(name)"),
  ]);
  return { def, members, states: new Map(states.map((s) => [s.device_id, s])), sites, notes: await nowhereNotes(ctx.db, members) };
}

function deviceStates(fl: Fleet, setId: string, doc?: ConfigSetDoc): SetDeviceState[] {
  return fl.members.flatMap((m) => {
    const f = resolveSet(m, fl.def);
    if (f.setId !== setId) return [];
    const st = fl.states.get(m.id);
    const s = statusOf(st, setId);
    const message = s.message ?? (s.status !== "in-sync" ? null : doc && oneNetwork(m, doc) ? ONE_NETWORK_NOTE : fl.notes.get(m.id) ?? null);
    return [{
      deviceId: m.id, name: m.name, platform: m.platform, online: m.online, via: f.via, siteName: m.site_name, status: s.status, message,
      problems: st?.set_id === setId ? st.problems ?? [] : [], appliedRev: st?.set_id === setId ? st.applied_rev : null,
      syncedAt: st?.set_id === setId ? iso(st.synced_at) : null,
    }];
  });
}

function summaryOf(ctx: Ctx, r: SetRow, fl: Fleet, units: SetUnitState[]): ConfigSetSummary {
  const doc = clearDoc(ctx.ring, r.doc);
  const devices = deviceStates(fl, r.id, doc);
  return {
    id: r.id, name: r.name, description: r.description, isDefault: r.is_default, rev: r.rev, updatedAt: iso(r.updated_at)!,
    updatedBy: r.updated_by ? { id: r.updated_by, username: r.username ?? "?" } : null,
    devices: devices.length, units: units.length, sites: fl.sites.filter((s) => s.config_set_id === r.id).length,
    status: counts([...devices.map((d) => d.status), ...units.map((u) => u.status)]),
    counts: docCounts(doc),
  };
}

export async function listSets(ctx: Ctx): Promise<ConfigSetSummary[]> {
  const rows = await many<SetRow>(ctx.db, `${SET_SELECT} ORDER BY s.is_default DESC, lower(s.name)`);
  const fl = await fleet(ctx);
  const out: ConfigSetSummary[] = [];
  for (const r of rows) out.push(summaryOf(ctx, r, fl, await unitStatesOf(ctx, r.id)));
  return out;
}

export async function setView(ctx: Ctx, id: string, secrets = false): Promise<ConfigSetView> {
  const r = await mustSet(ctx.db, id);
  const fl = await fleet(ctx);
  const units = await unitStatesOf(ctx, id);
  const doc = clearDoc(ctx.ring, r.doc);
  return {
    ...summaryOf(ctx, r, fl, units),
    doc: secrets ? doc : maskSetDoc(doc),
    members: { devices: deviceStates(fl, id, doc), units, sites: fl.sites.filter((s) => s.config_set_id === id).map((s) => ({ id: s.id, name: s.name })) },
  };
}

/* ---------------------------------------------------------------- changing sets */

async function nameTaken(db: Queryable, name: string, except?: string): Promise<void> {
  const r = await one<{ id: string }>(db, "SELECT id FROM config_sets WHERE lower(name) = lower($1) AND id IS DISTINCT FROM $2", [name.trim(), except ?? null]);
  if (r) throw conflict(`there is already a config set named ${name.trim()}`);
}

export async function createSet(ctx: Ctx, userId: string, body: { name: string; description?: string; copyFrom?: string }): Promise<ConfigSetView> {
  await nameTaken(ctx.db, body.name);
  let doc = encDoc(ctx.ring, EMPTY_CONFIG_SET_DOC);
  let from: SetRow | null = null;
  if (body.copyFrom) {
    from = await setRow(ctx.db, body.copyFrom);
    if (!from) throw badRequest("no such config set to copy");
    // its secrets too, encrypted again
    doc = encDoc(ctx.ring, clearDoc(ctx.ring, from.doc));
  }
  const id = await tx(ctx.db, async (c) => {
    const r = await one<{ id: string }>(c, "INSERT INTO config_sets (name, description, doc, updated_by) VALUES ($1, $2, $3, $4) RETURNING id",
      [body.name.trim(), body.description ?? from?.description ?? "", doc, userId]);
    await exec(c, "INSERT INTO config_set_revisions (set_id, rev, name, doc, user_id, comment) VALUES ($1, 1, $2, $3, $4, $5)",
      [r!.id, body.name.trim(), doc, userId, from ? `a copy of ${from.name} (rev ${from.rev})` : "created"]);
    return r!.id;
  });
  await audit(ctx.db, { userId, action: "configset.create", targetType: "config_set", targetId: id,
    summary: `created config set ${body.name.trim()}${from ? ` as a copy of ${from.name}` : ""}` });
  return setView(ctx, id);
}

/** The document an edit sends, as the server keeps it, and every problem of it (the set's own and its units'). */
async function prepareDoc(ctx: Ctx, setId: string, input: ConfigSetDocInput, stored: ConfigSetDoc): Promise<{ doc: ConfigSetDoc; problems: string[]; warnings: string[]; units: ConfigSetCheckResult["units"] }> {
  const n = normalizeSetDoc(input, stored);
  const own = setDocProblems(n.doc);
  let unitProblems: string[] = [];
  let units: ConfigSetCheckResult["units"] = [];
  try {
    const u = await setunits.checkUnits(ctx, setId, n.doc);
    unitProblems = u.problems;
    units = u.units;
  } catch (e) {
    ctx.log.warn({ err: e, setId }, "config set: checking its HaLow units failed");
  }
  const problems = [...new Set([...n.problems, ...own.problems, ...setunits.halowConfigProblems(n.doc.halow.config).map((p) => `halow.config.${p.replace(/^halow\.config\./, "")}`), ...unitProblems])];
  return { doc: n.doc, problems, warnings: own.warnings, units };
}

/** Stores [doc] as the set's next revision (the caller checked [baseRev]). */
async function storeRev(ctx: Ctx, userId: string, r: SetRow, name: string, description: string, doc: ConfigSetDoc, comment: string | null): Promise<number> {
  const enc = encDoc(ctx.ring, doc);
  return tx(ctx.db, async (c) => {
    const row = await one<{ rev: number }>(c,
      "UPDATE config_sets SET name = $2, description = $3, doc = $4, rev = rev + 1, updated_at = now(), updated_by = $5 WHERE id = $1 AND rev = $6 RETURNING rev",
      [r.id, name, description, enc, userId, r.rev]);
    if (!row) throw new HttpError(409, "conflict", "the config set changed meanwhile; reload and edit again", { rev: (await setRow(c, r.id))?.rev ?? null });
    await exec(c, "INSERT INTO config_set_revisions (set_id, rev, name, doc, user_id, comment) VALUES ($1, $2, $3, $4, $5, $6)",
      [r.id, row.rev, name, enc, userId, comment]);
    return row.rev;
  });
}

const staleRev = (rev: number) => new HttpError(409, "conflict", "the config set changed since you opened it; reload and edit again", { rev });

export async function saveSet(ctx: Ctx, userId: string, id: string, body: { name: string; description: string; doc: ConfigSetDocInput; baseRev: number; comment?: string }):
  Promise<{ set: ConfigSetView; sync: ConfigSetSyncResult }> {
  const r = await mustSet(ctx.db, id);
  if (body.baseRev !== r.rev) throw staleRev(r.rev);
  await nameTaken(ctx.db, body.name, id);
  const p = await prepareDoc(ctx, id, body.doc, clearDoc(ctx.ring, r.doc));
  if (p.problems.length) throw badRequest(`the config set has problems: ${p.problems.join("; ")}`, p.problems);
  const rev = await storeRev(ctx, userId, r, body.name.trim(), body.description, p.doc, body.comment ?? null);
  const c = docCounts(p.doc);
  await audit(ctx.db, { userId, action: "configset.save", targetType: "config_set", targetId: id,
    summary: `config set ${body.name.trim()} rev ${rev} saved (${c.profiles} profiles, ${c.networks} networks, ${c.blocked + c.fixed} client controls, ` +
      `${c.schedules} schedules, ${c.defaults} defaults, ${c.halowPaths} HaLow keys)${body.comment ? `: ${body.comment}` : ""}`.slice(0, 500),
    details: { rev, warnings: p.warnings } });
  const sync = await syncSet(ctx, id, { manual: false, userId });
  return { set: await setView(ctx, id), sync };
}

export async function rollbackSet(ctx: Ctx, userId: string, id: string, rev: number, baseRev: number): Promise<{ set: ConfigSetView; sync: ConfigSetSyncResult }> {
  const r = await mustSet(ctx.db, id);
  if (baseRev !== r.rev) throw staleRev(r.rev);
  const old = await one<{ doc: Json }>(ctx.db, "SELECT doc FROM config_set_revisions WHERE set_id = $1 AND rev = $2", [id, rev]);
  if (!old) throw notFound("no such revision of this config set");
  const doc = clearDoc(ctx.ring, old.doc);
  const next = await storeRev(ctx, userId, r, r.name, r.description, doc, `back to rev ${rev}`);
  await audit(ctx.db, { userId, action: "configset.rollback", targetType: "config_set", targetId: id,
    summary: `config set ${r.name} rolled back to rev ${rev} (as rev ${next})`, details: { to: rev, rev: next } });
  const sync = await syncSet(ctx, id, { manual: false, userId });
  return { set: await setView(ctx, id), sync };
}

export async function deleteSet(ctx: Ctx, userId: string, id: string): Promise<void> {
  const r = await mustSet(ctx.db, id);
  if (r.is_default) throw conflict("the default config set can't be removed: make another set the default first");
  const devices = (await setMembers(ctx, id)).map((m) => m.id);
  const nodeIds = (await many<{ id: string }>(ctx.db, `SELECT n.id FROM nodes n LEFT JOIN sites s ON s.id = n.site_id
    WHERE n.config_set_id = $1 OR (n.config_set_mode = 'inherit' AND s.config_set_id = $1)`, [id])).map((x) => x.id);
  await tx(ctx.db, async (c) => {
    await exec(c, "UPDATE devices SET config_set_mode = 'inherit', config_set_id = NULL WHERE config_set_id = $1", [id]);
    await exec(c, "UPDATE nodes SET config_set_mode = 'inherit', config_set_id = NULL WHERE config_set_id = $1", [id]);
    await exec(c, "DELETE FROM config_sets WHERE id = $1", [id]);
  });
  await audit(ctx.db, { userId, action: "configset.delete", targetType: "config_set", targetId: id,
    summary: `removed config set ${r.name}: its ${devices.length} devices and ${nodeIds.length} HaLow units follow their site's set or the default now` });
  await resyncDevices(ctx, devices, userId);
  if (nodeIds.length) await resyncUnits(ctx, await unitsBySet(ctx, "n.id = ANY($1)", [nodeIds]), userId);
}

export async function makeDefault(ctx: Ctx, userId: string, id: string): Promise<ConfigSetSummary[]> {
  const r = await mustSet(ctx.db, id);
  if (!r.is_default) {
    const fl = await fleet(ctx);
    const before = fl.members.filter((m) => resolveSet(m, fl.def).via === "default").map((m) => m.id);
    await tx(ctx.db, async (c) => {
      await exec(c, "UPDATE config_sets SET is_default = false WHERE is_default");
      await exec(c, "UPDATE config_sets SET is_default = true WHERE id = $1", [id]);
    });
    await audit(ctx.db, { userId, action: "configset.default", targetType: "config_set", targetId: id,
      summary: `config set ${r.name} is the default now (${before.length} devices follow it)` });
    await resyncDevices(ctx, before, userId);
    await resyncUnits(ctx, await unitsBySet(ctx, "n.config_set_mode = 'inherit' AND s.config_set_id IS NULL", []), userId);
  }
  return listSets(ctx);
}

export async function revisions(ctx: Ctx, id: string): Promise<ConfigSetRevision[]> {
  await mustSet(ctx.db, id);
  const rows = await many<{ rev: number; name: string; created_at: Date; user_id: string | null; username: string | null; comment: string | null }>(ctx.db,
    `SELECT r.rev, r.name, r.created_at, r.user_id, u.username, r.comment FROM config_set_revisions r LEFT JOIN users u ON u.id = r.user_id
      WHERE r.set_id = $1 ORDER BY r.rev DESC LIMIT 500`, [id]);
  return rows.map((r) => ({ rev: r.rev, name: r.name, createdAt: iso(r.created_at)!, user: r.user_id ? { id: r.user_id, username: r.username ?? "?" } : null, comment: r.comment }));
}

export async function revisionDetail(ctx: Ctx, id: string, rev: number, secrets = false): Promise<ConfigSetRevisionDetail> {
  const r = await one<{ rev: number; name: string; doc: Json; created_at: Date; user_id: string | null; username: string | null; comment: string | null }>(ctx.db,
    `SELECT r.rev, r.name, r.doc, r.created_at, r.user_id, u.username, r.comment FROM config_set_revisions r LEFT JOIN users u ON u.id = r.user_id
      WHERE r.set_id = $1 AND r.rev = $2`, [id, rev]);
  if (!r) throw notFound("no such revision of this config set");
  const doc = clearDoc(ctx.ring, r.doc);
  return {
    rev: r.rev, name: r.name, createdAt: iso(r.created_at)!, user: r.user_id ? { id: r.user_id, username: r.username ?? "?" } : null, comment: r.comment,
    doc: secrets ? doc : maskSetDoc(doc),
  };
}

/** What saving [input] as set [id] would do (nothing is changed). */
export async function checkSet(ctx: Ctx, id: string, input: ConfigSetDocInput): Promise<ConfigSetCheckResult> {
  const r = await mustSet(ctx.db, id);
  const p = await prepareDoc(ctx, id, input, clearDoc(ctx.ring, r.doc));
  const states = new Map((await many<StateRow>(ctx.db, "SELECT * FROM device_set_state")).map((s) => [s.device_id, s]));
  const devices: ConfigSetCheckResult["devices"] = [];
  for (const m of await setMembers(ctx, id)) {
    const merged = await mergeFor(ctx, m, r, p.doc, managedOf(states.get(m.id) ?? null));
    if (!merged) {
      devices.push({ deviceId: m.id, name: m.name, change: "pending", summary: ["the server has no configuration of this device yet"], problems: [] });
      continue;
    }
    const x = merged.r;
    const change = x.problems.length ? "problem" : !x.changed ? "none" : m.online ? "change" : "pending";
    devices.push({ deviceId: m.id, name: m.name, change, summary: oneNetwork(m, p.doc) ? [...x.summary, ONE_NETWORK_NOTE] : x.summary, problems: x.problems });
  }
  return { problems: p.problems, warnings: p.warnings, devices, units: p.units };
}

/* ---------------------------------------------------------------- a device's set, assignments */

export async function deviceSetState(ctx: Ctx, deviceId: string): Promise<DeviceSetState> {
  const d = await memberRow(ctx.db, deviceId);
  if (!d) throw notFound("no such device");
  const f = resolveSet(d, await defaultSetId(ctx.db));
  const st = await stateRow(ctx.db, deviceId);
  const set = f.setId ? await setRow(ctx.db, f.setId) : null;
  const mine = !!set && st?.set_id === set.id;
  const s = set ? statusOf(st ?? undefined, set.id) : { status: (st && st.status === "pending" ? "pending" : "none") as SetSyncStatus, message: st?.message ?? null };
  const message = s.message ?? (!set || s.status !== "in-sync" ? null : oneNetwork(d, clearDoc(ctx.ring, set.doc)) ? ONE_NETWORK_NOTE
    : (await nowhereNotes(ctx.db, [d])).get(deviceId) ?? null);
  return {
    deviceId, mode: d.config_set_mode, set: set ? { id: set.id, name: set.name, rev: set.rev } : null, via: f.via,
    status: s.status, message, problems: mine ? st!.problems ?? [] : [], managed: mine ? managedOf(st) : EMPTY_MANAGED,
    appliedRev: mine ? st!.applied_rev : null, syncedAt: mine ? iso(st!.synced_at) : null,
  };
}

export async function assignDevice(ctx: Ctx, userId: string, deviceId: string, a: { mode: ConfigSetMode; setId?: string | null }, ip?: string): Promise<DeviceSetState> {
  const d = await memberRow(ctx.db, deviceId);
  if (!d) throw notFound("no such device");
  const setId = a.mode === "set" ? a.setId ?? null : null;
  const set = setId ? await setRow(ctx.db, setId) : null;
  if (setId && !set) throw badRequest("no such config set");
  await exec(ctx.db, "UPDATE devices SET config_set_mode = $2, config_set_id = $3 WHERE id = $1", [deviceId, a.mode, setId]);
  await audit(ctx.db, { userId, action: "device.configset", targetType: "device", targetId: deviceId, ip: ip ?? null,
    summary: `${d.name} follows ${a.mode === "none" ? "no config set" : a.mode === "set" ? `config set ${set!.name}` : "its site's config set (or the default)"}`,
    details: { mode: a.mode, setId } });
  await syncDevice(ctx, deviceId, { manual: false, userId }).catch((e: unknown) => ctx.log.warn({ err: e, deviceId }, "config set: syncing after an assignment failed"));
  void ctx.live.pushDevice(deviceId);
  return deviceSetState(ctx, deviceId);
}

export async function assignSite(ctx: Ctx, userId: string, siteId: string, setId: string | null, ip?: string): Promise<void> {
  const site = await one<{ name: string }>(ctx.db, "SELECT name FROM sites WHERE id = $1", [siteId]);
  if (!site) throw notFound("no such site");
  const set = setId ? await setRow(ctx.db, setId) : null;
  if (setId && !set) throw badRequest("no such config set");
  await exec(ctx.db, "UPDATE sites SET config_set_id = $2 WHERE id = $1", [siteId, setId]);
  await audit(ctx.db, { userId, action: "site.configset", targetType: "site", targetId: siteId, ip: ip ?? null,
    summary: `site ${site.name}: its devices and HaLow units follow ${set ? `config set ${set.name}` : "the default config set"}`, details: { setId } });
  await afterSiteChange(ctx, siteId, userId);
}

/** A device moved to another site (PATCH /devices/:id): its set may be another one now. */
export async function afterDeviceMoved(ctx: Ctx, deviceId: string, userId: string | null): Promise<void> {
  await syncDevice(ctx, deviceId, { manual: false, userId });
}

/** A site was removed: its devices and units (no site now) follow the default set, or their own. */
export async function resyncAfterSiteRemoved(ctx: Ctx, members: { id: string; kind: "device" | "unit" }[], userId: string | null): Promise<void> {
  await resyncDevices(ctx, members.filter((m) => m.kind === "device").map((m) => m.id), userId);
  const units = members.filter((m) => m.kind === "unit").map((m) => m.id);
  if (units.length) await resyncUnits(ctx, await unitsBySet(ctx, "n.id = ANY($1)", [units]), userId);
}

/** A site's set changed (or the site went): its devices and units that inherit sync with theirs. */
export async function afterSiteChange(ctx: Ctx, siteId: string, userId: string | null): Promise<void> {
  const ids = (await many<{ id: string }>(ctx.db, "SELECT id FROM devices WHERE site_id = $1 AND deleted_at IS NULL AND config_set_mode = 'inherit'", [siteId])).map((r) => r.id);
  await resyncDevices(ctx, ids, userId);
  await resyncUnits(ctx, await unitsBySet(ctx, "n.site_id = $1 AND n.config_set_mode = 'inherit'", [siteId]), userId);
}
