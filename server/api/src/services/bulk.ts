/*
 * Bulk actions (CONFIG-SETS.md section 4): one action on every SegAP device and HaLow unit a scope names (a set, a
 * site, chosen devices and units; `platforms` narrows the devices), up to 8 at a time, each target's result. Devices:
 * the agent ops they already have; units: the same signed (or Basic) unit call the unit page's actions use. One audit
 * entry per action with the counts.
 */
import {
  BULK_ACTION_LABELS, hotspotResultSchema, readSetDoc, scheduleEffect,
  type BulkAction, type BulkRequest, type BulkResult,
} from "@segap/shared";
import { HOTSPOT_TIMEOUT_MS } from "../agents/hub.js";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import { many, one } from "../db.js";
import { HttpError } from "../http.js";
import { pool } from "../pool.js";
import { callPath, fetchNodeConfig, latestRow, liveEngineState, nodeJson, readUnitStatus, storeChangeResult, syncDeviceConfig } from "./configs.js";
import { defaultSetId, noteDeviceConfig, resolveSet, setMembers, syncDevice } from "./configsets.js";
import { getNodeRow } from "./nodes.js";
import * as setunits from "./setunits.js";

type Json = Record<string, unknown>;
type Result = BulkResult["results"][number];

const PARALLEL = 8;
const DEVICE_ACTIONS: readonly BulkAction[] = ["hotspot.start", "hotspot.stop", "hotspot.restart", "profile.select", "network.on", "network.off", "config.sync", "set.sync"];
const UNIT_ACTIONS: readonly BulkAction[] = ["unit.reboot", "unit.sync", "set.sync"];
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isOffline = (e: unknown) => e instanceof HttpError && (e.code === "offline" || e.status === 423);

interface DevRow {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  last_tel: Json | null;
}

interface UnitRow {
  id: string;
  name: string;
}

/** The devices and units [scope] names (the union of its parts; `platforms` narrows the devices). */
async function targets(ctx: Ctx, scope: BulkRequest["scope"]): Promise<{ devices: DevRow[]; units: UnitRow[] }> {
  const deviceIds = new Set<string>(scope.deviceIds ?? []);
  const nodeIds = new Set<string>(scope.nodeIds ?? []);
  if (scope.setId) {
    for (const m of await setMembers(ctx, scope.setId)) deviceIds.add(m.id);
    for (const u of await setunits.unitStates(ctx, scope.setId).catch(() => [])) nodeIds.add(u.nodeId);
  }
  if (scope.siteId) {
    for (const r of await many<{ id: string }>(ctx.db, "SELECT id FROM devices WHERE site_id = $1 AND deleted_at IS NULL", [scope.siteId])) deviceIds.add(r.id);
    for (const r of await many<{ id: string }>(ctx.db, "SELECT id FROM nodes WHERE site_id = $1", [scope.siteId])) nodeIds.add(r.id);
  }
  const devices = deviceIds.size
    ? await many<DevRow>(ctx.db, "SELECT id, name, platform, online, last_tel FROM devices WHERE id = ANY($1) AND deleted_at IS NULL ORDER BY lower(name)", [[...deviceIds]])
    : [];
  const units = nodeIds.size
    ? await many<UnitRow>(ctx.db, "SELECT id, coalesce(name, hostname) AS name FROM nodes WHERE id = ANY($1) ORDER BY lower(coalesce(name, hostname))", [[...nodeIds]])
    : [];
  const platforms = scope.platforms;
  return { devices: platforms ? devices.filter((d) => platforms.includes(d.platform === "openwrt" ? "openwrt" : "android")) : devices, units };
}

const engineState = (d: DevRow): string | null => {
  const engine = ((d.last_tel?.["phone"] as Json | undefined)?.["engine"] ?? null) as Json | null;
  return typeof engine?.["state"] === "string" ? (engine["state"] as string) : null;
};

/** The ids of [kind] ("profiles" or "groups") in the device's latest configuration. */
async function itemIds(ctx: Ctx, deviceId: string, kind: "profiles" | "groups"): Promise<string[]> {
  const row = await latestRow(ctx.db, "device", deviceId);
  const v = (row?.config as Json | undefined)?.[kind];
  return Array.isArray(v) ? v.map((x) => (x && typeof x === "object" ? String((x as Json)["id"] ?? "") : "")) : [];
}

/** The set the device follows and what it holds there: its networks, and whether the set (or an open schedule) chooses the profile. */
async function setHold(ctx: Ctx, deviceId: string): Promise<{ name: string; networks: string[]; profileChosen: boolean } | null> {
  const r = await one<{ name: string; doc: Json; managed: Json | null }>(ctx.db,
    `SELECT s.name, s.doc, st.managed FROM device_set_state st JOIN config_sets s ON s.id = st.set_id WHERE st.device_id = $1 AND st.status <> 'none'`, [deviceId]);
  if (!r) return null;
  const doc = readSetDoc(r.doc);
  const networks = Array.isArray(r.managed?.["networks"]) ? (r.managed!["networks"] as unknown[]).map(String) : [];
  return { name: r.name, networks, profileChosen: doc.activeProfile !== null || scheduleEffect(doc, ctx.now?.() ?? new Date()).profile !== null };
}

async function onDevice(ctx: Ctx, userId: string, b: BulkRequest, d: DevRow): Promise<Result> {
  const base = { kind: "device" as const, id: d.id, name: d.name };
  const ok = (message: string | null = null): Result => ({ ...base, result: "done", message });
  const skip = (message: string): Result => ({ ...base, result: "skipped", message });
  if (b.action === "set.sync") {
    const r = await syncDevice(ctx, d.id, { manual: true, userId });
    if (r.result === "pending") return { ...base, result: "offline", message: r.message };
    if (r.result === "failed") return { ...base, result: "failed", message: r.message };
    return ok(r.result === "unchanged" ? "in sync already" : r.message);
  }
  if (!ctx.agents.isOnline(d.id)) return { ...base, result: "offline", message: null };
  switch (b.action) {
    case "hotspot.start": {
      const st = (await liveEngineState(ctx.agents, d.id)) ?? engineState(d);
      if (st === "RUNNING" || st === "STARTING") return skip("the hotspot runs already");
      const r = hotspotResultSchema.safeParse(await ctx.agents.request(d.id, "hotspot.start", {}, HOTSPOT_TIMEOUT_MS));
      return ok(r.success ? r.data.state : null);
    }
    case "hotspot.stop": {
      if (((await liveEngineState(ctx.agents, d.id)) ?? engineState(d)) === "STOPPED") return skip("the hotspot is off already");
      const r = hotspotResultSchema.safeParse(await ctx.agents.request(d.id, "hotspot.stop", {}, HOTSPOT_TIMEOUT_MS));
      return ok(r.success ? r.data.state : null);
    }
    case "hotspot.restart": {
      await ctx.agents.request(d.id, "hotspot.stop", {}, HOTSPOT_TIMEOUT_MS);
      const r = hotspotResultSchema.safeParse(await ctx.agents.request(d.id, "hotspot.start", {}, HOTSPOT_TIMEOUT_MS));
      return ok(r.success ? r.data.state : null);
    }
    case "profile.select": {
      if (!(await itemIds(ctx, d.id, "profiles")).includes(b.profile!)) return skip(`no profile ${b.profile} on this device`);
      // the set it follows chooses the profile in use: it would be put back at the next sync
      const hold = await setHold(ctx, d.id);
      if (hold?.profileChosen) return skip(`config set ${hold.name} chooses the profile in use: change it in the set`);
      const data = await ctx.agents.request(d.id, "profile.select", { id: b.profile }, HOTSPOT_TIMEOUT_MS);
      await storeChangeResult(ctx.db, ctx.ring, d.id, data, userId, `profile ${b.profile} (bulk action)`);
      void noteDeviceConfig(ctx, d.id).catch(() => {});
      return ok();
    }
    case "network.on":
    case "network.off": {
      if (!(await itemIds(ctx, d.id, "groups")).includes(b.network!)) return skip(`no network ${b.network} on this device`);
      // a network of the set it follows: switched in the set (or by a schedule), else put back at the next sync
      const hold = await setHold(ctx, d.id);
      if (hold?.networks.includes(b.network!)) return skip(`a network of config set ${hold.name}: turn it on or off in the set, or with a schedule`);
      const on = b.action === "network.on";
      const data = await ctx.agents.request(d.id, "network.enable", { groupId: b.network, on }, HOTSPOT_TIMEOUT_MS);
      await storeChangeResult(ctx.db, ctx.ring, d.id, data, userId, `network ${b.network} ${on ? "on" : "off"} (bulk action)`);
      void noteDeviceConfig(ctx, d.id).catch(() => {});
      return ok();
    }
    case "config.sync": {
      await syncDeviceConfig(ctx.db, ctx.ring, ctx.agents, d.id);
      await noteDeviceConfig(ctx, d.id);
      return ok();
    }
    default:
      return skip("not an action for SegAP devices");
  }
}

async function onUnit(ctx: Ctx, b: BulkRequest, u: UnitRow): Promise<Result> {
  const base = { kind: "unit" as const, id: u.id, name: u.name };
  const n = await getNodeRow(ctx.db, u.id);
  if (!n) return { ...base, result: "skipped", message: "no such unit" };
  if (b.action === "unit.reboot") {
    // like the unit page's Restart: refused while the unit is in a job
    if (n.job) return { ...base, result: "failed", message: `in job #${n.job.id} (${n.job.kind}): no restart until it is over` };
    if (!n.online) return { ...base, result: "offline", message: null };
    await nodeJson(ctx.agents, ctx.ring, ctx.db, n, { method: "POST", path: "/api/reboot", timeoutMs: 10_000, body: "" }, ctx.log);
    return { ...base, result: "done", message: "restarting" };
  }
  if (b.action === "unit.sync") {
    if (!n.online) return { ...base, result: "offline", message: null };
    await fetchNodeConfig(ctx.db, ctx.ring, ctx.agents, u.id, false, false, ctx.log);
    let path: string | null = null;
    try {
      path = callPath(ctx.agents, n);
    } catch {
      path = null;
    }
    if (path === "signed") await readUnitStatus(ctx.db, ctx.ring, ctx.agents, n, ctx.log).catch(() => null);
    return { ...base, result: "done", message: null };
  }
  return { ...base, result: "skipped", message: "not an action for HaLow units" };
}

/** set.sync for units: one sync per set the units follow. */
async function syncUnitsBySet(ctx: Ctx, userId: string, units: UnitRow[]): Promise<Result[]> {
  if (!units.length) return [];
  const def = await defaultSetId(ctx.db);
  const rows = await many<{ id: string; config_set_mode: "inherit" | "set" | "none"; config_set_id: string | null; site_set_id: string | null }>(ctx.db,
    `SELECT n.id, n.config_set_mode, n.config_set_id, s.config_set_id AS site_set_id FROM nodes n LEFT JOIN sites s ON s.id = n.site_id WHERE n.id = ANY($1)`,
    [units.map((u) => u.id)]);
  const bySet = new Map<string, string[]>();
  const out: Result[] = [];
  const name = (id: string) => units.find((u) => u.id === id)?.name ?? id;
  for (const r of rows) {
    const f = resolveSet(r, def, "unit");
    if (!f.setId) out.push({ kind: "unit", id: r.id, name: name(r.id), result: "skipped", message: "follows no config set" });
    else bySet.set(f.setId, [...(bySet.get(f.setId) ?? []), r.id]);
  }
  for (const [setId, nodeIds] of bySet) {
    try {
      const s = await setunits.syncUnits(ctx, setId, { nodeIds, manual: true, userId });
      for (const id of nodeIds) {
        const x = s.units.find((y) => y.nodeId === id);
        const result: Result["result"] = !x ? "done" : x.result === "failed" ? "failed" : x.result === "pending" ? "offline" : "done";
        out.push({ kind: "unit", id, name: name(id), result, message: x?.message ?? (x?.result === "job" && s.jobId ? `job #${s.jobId}` : null) });
      }
    } catch (e) {
      for (const id of nodeIds) out.push({ kind: "unit", id, name: name(id), result: "failed", message: errText(e) });
    }
  }
  return out;
}

export async function runBulk(ctx: Ctx, userId: string, b: BulkRequest, ip?: string): Promise<BulkResult> {
  const t = await targets(ctx, b.scope);
  const devices = DEVICE_ACTIONS.includes(b.action) ? t.devices : [];
  const units = UNIT_ACTIONS.includes(b.action) ? t.units : [];
  const results: Result[] = await pool(devices, PARALLEL, (d) => onDevice(ctx, userId, b, d).catch((e: unknown): Result =>
    ({ kind: "device", id: d.id, name: d.name, result: isOffline(e) ? "offline" : "failed", message: isOffline(e) ? null : errText(e) })));
  if (b.action === "set.sync") results.push(...await syncUnitsBySet(ctx, userId, units));
  else {
    results.push(...await pool(units, PARALLEL, (u) => onUnit(ctx, b, u).catch((e: unknown): Result =>
      ({ kind: "unit", id: u.id, name: u.name, result: isOffline(e) ? "offline" : "failed", message: isOffline(e) ? null : errText(e) }))));
  }
  for (const d of devices) void ctx.live.pushDevice(d.id);
  if (units.length) void ctx.live.pushNodes(units.map((u) => u.id));
  const n = (k: Result["result"]) => results.filter((r) => r.result === k).length;
  const arg = b.profile ? ` ${b.profile}` : b.network ? ` ${b.network}` : "";
  await audit(ctx.db, { userId, action: "bulk.action", targetType: b.scope.setId ? "config_set" : b.scope.siteId ? "site" : null,
    targetId: b.scope.setId ?? b.scope.siteId ?? null, ip: ip ?? null,
    summary: `${BULK_ACTION_LABELS[b.action].toLowerCase()}${arg} on ${results.length} targets: ${n("done")} done, ${n("skipped")} skipped, ${n("offline")} offline, ${n("failed")} failed`,
    details: { action: b.action, scope: b.scope, profile: b.profile ?? null, network: b.network ?? null, results } });
  return { action: b.action, results };
}
