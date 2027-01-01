/*
 * The address plan (ADDRESS-PLAN.md): the pool, each SegAP device's block, renumbering a device's networks into its
 * block (and restarting a phone's hotspot so they take effect), the device's block kept in configurations admins
 * save, and the fleet's view. The numbering itself is pure (addressing/plan.ts).
 */
import {
  CAP_ADDRESSING,
  type AddressPlanDevice, type AddressPlanSettings, type AddressPlanView, type RenumberResult, type SegmentTelemetry,
} from "@segap/shared";
import { allocateBlock, fleetIssues, groupCidr, renumber, type FleetNetworks } from "../addressing/plan.js";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import { canonicalJson, decryptSecrets, SEGAP_SECRET_PATHS } from "../crypto.js";
import { normCidr } from "../policy/ipv4.js";
import { exec, many, one, tx, type Db, type Queryable } from "../db.js";
import { HttpError } from "../http.js";
import { deviceBusy, latestRow, liveEngineState, pushDeviceConfig, waitsText } from "./configs.js";
import { applyPolicy } from "./policy.js";

type Json = Record<string, unknown>;

interface PlanRow {
  enabled: boolean;
  pool: string;
  block_prefix: number;
}

export async function planSettings(db: Queryable): Promise<AddressPlanSettings> {
  const r = await one<PlanRow>(db, "SELECT enabled, pool, block_prefix FROM address_plan WHERE id = 1");
  return { enabled: r?.enabled ?? false, pool: r?.pool ?? "10.192.0.0/12", blockPrefix: r?.block_prefix ?? 21 };
}

/** The device's block, given out now when it has none (null: the pool is full). */
export async function ensureBlock(db: Db, deviceId: string, s: AddressPlanSettings): Promise<string | null> {
  const have = await one<{ block: string }>(db, "SELECT block FROM device_address_blocks WHERE device_id = $1", [deviceId]);
  if (have) return have.block;
  return tx(db, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(727275)");
    const again = await one<{ block: string }>(c, "SELECT block FROM device_address_blocks WHERE device_id = $1", [deviceId]);
    if (again) return again.block;
    // blocks taken, and any network someone put inside the pool by hand
    const taken = (await many<{ block: string }>(c, "SELECT block FROM device_address_blocks")).map((r) => r.block);
    const block = allocateBlock(s.pool, s.blockPrefix, taken);
    if (!block) return null;
    await exec(c, "INSERT INTO device_address_blocks (device_id, block) VALUES ($1, $2)", [deviceId, block]);
    return block;
  });
}

interface DevRow {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  caps: string[];
  last_tel: Json | null;
}

const DEV = "SELECT id, name, platform, online, caps, last_tel FROM devices WHERE deleted_at IS NULL";

/** The subnets the device gave its networks on further radios and ports, as it last reported them (ESP32, cap net.carriers). */
export function segmentsOf(tel: Json | null | undefined): { group: string; on: string; cidr: string }[] {
  const list = (tel?.["router"] as Json | null | undefined)?.["segments"];
  return (Array.isArray(list) ? (list as SegmentTelemetry[]) : []).filter((x) => !x.first && !!normCidr(x.cidr))
    .map((x) => ({ group: x.group, on: x.on, cidr: normCidr(x.cidr)! }));
}

/** The HaLow boards [config] shares with the tailnet, with their addresses on their USB links. */
export const sharedBoards = (config: Json | null | undefined): { name: string; ip: string }[] =>
  (Array.isArray(config?.["usbLinks"]) ? (config!["usbLinks"] as Json[]) : [])
    .filter((l) => l["enabled"] !== false && l["shareBoard"] === true && l["mode"] === "PHONE_ROUTER" && typeof l["peerIp"] === "string")
    .map((l) => ({ name: String(l["name"] ?? "") || String(l["serial"] ?? ""), ip: l["peerIp"] as string }));

/** Renumbers one device into its block. */
async function renumberOne(ctx: Ctx, d: DevRow, s: AddressPlanSettings, userId: string | null): Promise<RenumberResult["devices"][number]> {
  const base = { deviceId: d.id, name: d.name };
  const block = await ensureBlock(ctx.db, d.id, s);
  if (!block) return { ...base, result: "failed", moves: [], message: `the pool ${s.pool} has no free block left` };
  const row = await latestRow(ctx.db, "device", d.id);
  if (!row) return { ...base, result: "pending", moves: [], message: "the server has no configuration of this device yet" };
  const clear = decryptSecrets(ctx.ring, row.config as Json, SEGAP_SECRET_PATHS) as Json;
  const r = renumber(clear, block, undefined, segmentsOf(d.last_tel).map((x) => x.cidr));
  const keepsKey = d.caps.includes(CAP_ADDRESSING);
  if (!keepsKey) delete r.config["addressing"];
  const keyChanged = keepsKey && canonicalJson(clear["addressing"] ?? null) !== canonicalJson(r.config["addressing"]);
  if (r.moves.length === 0 && !keyChanged) {
    return { ...base, result: "unchanged", moves: [], message: r.full.length ? `no room in ${block} for ${r.full.join(", ")}` : null };
  }
  const pending = { ...base, result: "pending" as const, moves: r.moves, message: "offline: renumbered when it connects" };
  if (!ctx.agents.isOnline(d.id)) return pending;
  const what = r.moves.map((m) => `${m.name} ${m.from ?? "?"} → ${m.to}`).join(", ");
  let message: string | null = null;
  try {
    const res = await pushDeviceConfig(ctx.db, ctx.ring, ctx.agents, d.id, r.config, row.rev, userId, `address plan${what ? `: ${what}` : ""}`);
    // a phone saves the new subnets; its hotspot takes them at its next start: restart it when it runs
    if (d.platform !== "openwrt" && r.moves.length > 0 && !res.applied && (await liveEngineState(ctx.agents, d.id)) === "RUNNING") {
      try {
        await ctx.agents.request(d.id, "hotspot.start", {}, 90_000);
        message = "the hotspot restarted with the new subnets";
      } catch (e) {
        message = `saved; restart the hotspot to use the new subnets (${e instanceof Error ? e.message : String(e)})`;
      }
    }
  } catch (e) {
    // it went away between the check and the push: it is renumbered when it connects again
    if (e instanceof HttpError && e.code === "offline") return pending;
    if (deviceBusy(e)) return { ...pending, message: waitsText(e) };
    return { ...base, result: "failed", moves: r.moves, message: e instanceof Error ? e.message : String(e) };
  }
  await audit(ctx.db, {
    userId, action: "addressing.renumber", targetType: "device", targetId: d.id,
    summary: `renumbered ${d.name} into ${block}${what ? `: ${what}` : ""}`, details: { block, moves: r.moves },
  });
  void ctx.live.pushDevice(d.id);
  return { ...base, result: "renumbered", moves: r.moves, message };
}

/** After renumbering (or a config set changed networks), the applied access policy is applied again (its shares and grants name subnets and network ids). */
export async function reapplyPolicy(ctx: Ctx, userId: string | null): Promise<boolean> {
  const st = await one<{ applied_rev: string | null; applied_by: string | null }>(ctx.db, "SELECT applied_rev, applied_by FROM access_policy_state WHERE id = 1");
  const who = userId ?? st?.applied_by ?? null;
  if (!st?.applied_rev || !who) return false;
  try {
    await applyPolicy(ctx, who, Number(st.applied_rev), true);
    return true;
  } catch (e) {
    ctx.log.warn({ err: e }, "re-applying the access policy after renumbering failed");
    return false;
  }
}

/** Renumbers one device, or every SegAP device (the offline ones answer "pending"). */
export async function renumberDevices(ctx: Ctx, userId: string | null, deviceId?: string): Promise<RenumberResult> {
  const s = await planSettings(ctx.db);
  if (!s.enabled) return { devices: [], policyReapplied: false };
  const rows = await many<DevRow>(ctx.db, `${DEV}${deviceId ? " AND id = $1" : ""} ORDER BY name`, deviceId ? [deviceId] : []);
  const devices: RenumberResult["devices"] = [];
  for (const d of rows) devices.push(await renumberOne(ctx, d, s, userId));
  const policyReapplied = devices.some((d) => d.result === "renumbered" && d.moves.length > 0) ? await reapplyPolicy(ctx, userId) : false;
  return { devices, policyReapplied };
}

/** At a device's hello (agents/routes.ts): its block, and its networks moved into it when they aren't. */
export async function atHello(ctx: Ctx, deviceId: string): Promise<void> {
  const s = await planSettings(ctx.db);
  if (!s.enabled) return;
  const r = await renumberDevices(ctx, null, deviceId);
  for (const d of r.devices) if (d.result === "failed") ctx.log.warn({ deviceId, why: d.message }, "address plan: renumbering failed");
}

/** A configuration an admin saves keeps the device's block (`addressing` is the server's, not edited per device). */
export async function keepAddressing(db: Queryable, deviceId: string, config: Json): Promise<Json> {
  const s = await planSettings(db);
  if (!s.enabled) return config;
  const b = await one<{ block: string }>(db, "SELECT block FROM device_address_blocks WHERE device_id = $1", [deviceId]);
  const d = await one<{ caps: string[] }>(db, "SELECT caps FROM devices WHERE id = $1", [deviceId]);
  if (!b || !d?.caps.includes(CAP_ADDRESSING)) return config;
  return { ...config, addressing: { managed: true, block: b.block, prefix: 24 } };
}

export async function setPlan(ctx: Ctx, userId: string, enabled: boolean, pool: string): Promise<RenumberResult> {
  const before = await planSettings(ctx.db);
  await tx(ctx.db, async (c) => {
    await exec(c, "UPDATE address_plan SET enabled = $1, pool = $2, updated_at = now(), updated_by = $3 WHERE id = 1", [enabled, pool, userId]);
    // a new pool: every device gets a new block
    if (pool !== before.pool) await exec(c, "DELETE FROM device_address_blocks");
  });
  await audit(ctx.db, {
    userId, action: "addressing.update", targetType: "settings", targetId: null,
    summary: `address plan ${enabled ? "on" : "off"}, pool ${pool}${pool !== before.pool ? ` (was ${before.pool})` : ""}`,
  });
  const result = enabled ? await renumberDevices(ctx, userId) : { devices: [], policyReapplied: false };
  // the tailnet's auto-approver follows the pool, and the renumbered networks' routes get approved (NODE-NAMING.md)
  void import("./machines.js").then((m) => m.tidyMachines(ctx, userId)).catch((e: unknown) => ctx.log.warn({ err: e }, "SegAP machines after the address plan changed"));
  return result;
}

interface ViewRow extends DevRow {
  block: string | null;
  config: Json | null;
}

const segmentsFor = (r: ViewRow, group: string) => {
  const segments = segmentsOf(r.last_tel).filter((x) => x.group === group).map(({ on, cidr }) => ({ on, cidr }));
  return segments.length ? { segments } : {};
};

export async function planView(ctx: Ctx): Promise<AddressPlanView> {
  const settings = await planSettings(ctx.db);
  const rows = await many<ViewRow>(ctx.db, `SELECT d.id, d.name, d.platform, d.online, d.caps, jsonb_build_object('router', jsonb_build_object('segments', d.last_tel->'router'->'segments')) AS last_tel, b.block, c.config
    FROM devices d
    LEFT JOIN device_address_blocks b ON b.device_id = d.id
    LEFT JOIN LATERAL (SELECT config FROM device_configs WHERE device_id = d.id ORDER BY id DESC LIMIT 1) c ON true
    WHERE d.deleted_at IS NULL ORDER BY d.name`);
  const fleet: FleetNetworks[] = rows.map((r) => ({
    deviceId: r.id,
    name: r.name,
    block: settings.enabled ? r.block : null,
    networks: (Array.isArray(r.config?.["groups"]) ? (r.config!["groups"] as Json[]) : []).map((g) => ({
      id: String(g["id"] ?? ""), name: String(g["name"] ?? ""), cidr: groupCidr(g), enabled: g["enabled"] !== false,
      ...segmentsFor(r, String(g["id"] ?? "")),
    })),
    boards: sharedBoards(r.config),
  }));
  const issues = fleetIssues(fleet);
  const devices: AddressPlanDevice[] = rows.map((r, i) => ({
    deviceId: r.id,
    name: r.name,
    platform: r.platform,
    online: r.online,
    block: r.block,
    managesItself: r.caps.includes(CAP_ADDRESSING),
    networks: fleet[i]!.networks.map((n) => ({
      ...n, issues: issues.filter((x) => x.deviceId === r.id && x.groupId === n.id).map((x) => x.message),
    })),
    issues: issues.filter((x) => x.deviceId === r.id && x.groupId === "").map((x) => x.message),
  }));
  return { settings, devices, issues: devices.reduce((a, d) => a + d.networks.filter((n) => n.issues.length > 0).length + (d.issues?.length ?? 0), 0) };
}
