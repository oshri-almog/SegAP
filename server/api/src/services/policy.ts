/*
 * The fleet-wide access policy (ACCESS-POLICY.md): its revisions, the fleet it is compiled against, applying it
 * (each SegAP device's share through its configuration, and the SegAP block of the tailnet policy file), the
 * share waiting for a device that was offline, who-reaches-what, and rollbacks. The compiling itself is pure
 * (policy/compile.ts); so is the block's text (policy/hujson.ts).
 */
import {
  CAP_ACL, CAP_TS_ROUTES, EMPTY_POLICY, aclStatusSchema, policySchema,
  type AclShare, type DeviceAclView, type Policy, type PolicyApplyResult, type PolicyCheckResult, type PolicyRevisionSummary,
  type PolicyTargetOption, type PolicyTestResult, type PolicyView,
} from "@segap/shared";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import { decryptSecrets, SEGAP_SECRET_PATHS } from "../crypto.js";
import { exec, iso, many, one, type Queryable } from "../db.js";
import { badRequest, conflict, HttpError, notFound } from "../http.js";
import { compile, testAccess, type Compiled, type Fleet, type FleetDevice } from "../policy/compile.js";
import { findBlock, policyGroups, policyTags, removeBlock, renderBlock, restoreBlock, spliceBlock } from "../policy/hujson.js";
import { TsApiError } from "../tailscale/tsapi.js";
import { normCidr } from "../policy/ipv4.js";
import { groupCidr, soundSegments } from "../addressing/plan.js";
import { segmentsOf } from "./addressing.js";
import { latestRow, pushDeviceConfig } from "./configs.js";

type Json = Record<string, unknown>;

interface RevRow {
  id: string;
  policy: unknown;
  comment: string | null;
  user_id: string | null;
  username: string | null;
  created_at: Date;
}

interface StateRow {
  applied_rev: string | null;
  applied_at: Date | null;
  applied_by: string | null;
  tailnet_block: string | null;
  tailnet_prev_block: string | null;
  tailnet_etag: string | null;
  tailnet_rev: string | null;
  tailnet_written_at: Date | null;
  tailnet_error: string | null;
  tailnet_can_rollback: boolean;
}

const REV_SELECT = `SELECT r.id, r.policy, r.comment, r.user_id, u.username, r.created_at
  FROM access_policy_revisions r LEFT JOIN users u ON u.id = r.user_id`;

function parsePolicy(v: unknown): Policy {
  const p = policySchema.safeParse(v);
  return p.success ? p.data : EMPTY_POLICY;
}

async function latest(db: Queryable): Promise<RevRow | null> {
  return one<RevRow>(db, `${REV_SELECT} ORDER BY r.id DESC LIMIT 1`);
}

async function revisionRow(db: Queryable, rev: number): Promise<RevRow | null> {
  return one<RevRow>(db, `${REV_SELECT} WHERE r.id = $1`, [rev]);
}

async function state(db: Queryable): Promise<StateRow> {
  return (await one<StateRow>(db, "SELECT * FROM access_policy_state WHERE id = 1")) ?? {
    applied_rev: null, applied_at: null, applied_by: null, tailnet_block: null, tailnet_prev_block: null, tailnet_etag: null,
    tailnet_rev: null, tailnet_written_at: null, tailnet_error: null, tailnet_can_rollback: false,
  };
}

async function tailnetAccess(ctx: Ctx): Promise<{ canRead: boolean; canWrite: boolean; canReadDevices: boolean }> {
  if (!ctx.tailscale) return { canRead: false, canWrite: false, canReadDevices: false };
  try {
    return await ctx.tailscale.policyAccess();
  } catch {
    return { canRead: false, canWrite: false, canReadDevices: false };
  }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/* ---------------------------------------------------------------- the policy */

export async function policyView(ctx: Ctx): Promise<PolicyView> {
  const [r, s, a] = await Promise.all([latest(ctx.db), state(ctx.db), tailnetAccess(ctx)]);
  return {
    rev: r ? Number(r.id) : null,
    policy: r ? parsePolicy(r.policy) : EMPTY_POLICY,
    savedAt: r ? iso(r.created_at) : null,
    savedBy: r?.username ?? null,
    comment: r?.comment ?? null,
    appliedRev: s.applied_rev ? Number(s.applied_rev) : null,
    appliedAt: s.applied_at ? iso(s.applied_at) : null,
    tailnet: {
      canRead: a.canRead,
      canWrite: a.canWrite,
      writtenAt: s.tailnet_written_at ? iso(s.tailnet_written_at) : null,
      writtenRev: s.tailnet_rev ? Number(s.tailnet_rev) : null,
      lastError: s.tailnet_error,
      canRollback: s.tailnet_can_rollback,
    },
  };
}

export async function savePolicy(ctx: Ctx, userId: string, policy: Policy, baseRev: number | null, comment: string | undefined): Promise<PolicyView> {
  const cur = await latest(ctx.db);
  const curRev = cur ? Number(cur.id) : null;
  if (curRev !== baseRev) {
    throw new HttpError(409, "conflict", "the access policy changed since you opened it; reload and edit again", { rev: curRev });
  }
  const row = await one<{ id: string }>(ctx.db,
    "INSERT INTO access_policy_revisions (policy, comment, user_id) VALUES ($1, $2, $3) RETURNING id",
    [JSON.stringify(policy), comment ?? null, userId]);
  await audit(ctx.db, {
    userId, action: "policy.save", targetType: "policy", targetId: row!.id,
    summary: `access policy rev ${row!.id} saved (${policy.rules.length} rules)${comment ? `: ${comment}` : ""}`,
  });
  return policyView(ctx);
}

export async function revisions(ctx: Ctx): Promise<PolicyRevisionSummary[]> {
  const s = await state(ctx.db);
  const rows = await many<RevRow>(ctx.db, `${REV_SELECT} ORDER BY r.id DESC LIMIT 200`);
  return rows.map((r) => ({
    rev: Number(r.id), savedAt: iso(r.created_at)!, savedBy: r.username, comment: r.comment,
    rules: parsePolicy(r.policy).rules.length, applied: s.applied_rev === r.id,
  }));
}

export async function revisionDetail(ctx: Ctx, rev: number): Promise<{ rev: number; policy: Policy; savedAt: string; savedBy: string | null; comment: string | null }> {
  const r = await revisionRow(ctx.db, rev);
  if (!r) throw notFound("no such access policy revision");
  return { rev: Number(r.id), policy: parsePolicy(r.policy), savedAt: iso(r.created_at)!, savedBy: r.username, comment: r.comment };
}

/** Saves revision [rev]'s policy as the newest one (apply it afterwards). */
export async function rollbackPolicy(ctx: Ctx, userId: string, rev: number, comment: string | undefined): Promise<PolicyView> {
  const r = await revisionRow(ctx.db, rev);
  if (!r) throw notFound("no such access policy revision");
  const cur = await latest(ctx.db);
  return savePolicy(ctx, userId, parsePolicy(r.policy), cur ? Number(cur.id) : null, comment ?? `back to rev ${rev}`);
}

/* ---------------------------------------------------------------- the fleet */

type Segment = ReturnType<typeof segmentsOf>[number];

interface FleetRow {
  id: string;
  name: string;
  platform: string;
  caps: string[];
  online: boolean;
  last_tel: Json | null;
  tailnet_ip: string | null;
  config: Json | null;
}

const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x): x is Json => !!x && typeof x === "object") : []);
const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);

function fleetDevice(r: FleetRow, segments: readonly Segment[]): FleetDevice {
  const c = r.config ?? {};
  const phone = (r.last_tel?.["phone"] ?? null) as Json | null;
  const engine = (phone?.["engine"] ?? null) as Json | null;
  const acl = (c["acl"] ?? null) as Json | null;
  const status = aclStatusSchema.safeParse(r.last_tel?.["acl"]);
  return {
    id: r.id,
    name: r.name,
    platform: r.platform,
    caps: r.caps ?? [],
    online: r.online,
    engine: typeof engine?.["backend"] === "string" ? (engine["backend"] as string) : null,
    groups: arr(c["groups"]).map((g) => ({
      id: str(g["id"]), name: str(g["name"]), gateway: str(g["gateway"]), prefix: typeof g["prefix"] === "number" ? g["prefix"] : 24,
      enabled: bool(g["enabled"], true), internet: bool(g["internet"], true), tailscale: bool(g["tailscale"], false),
      shareSubnet: bool(g["shareSubnet"], false), devicesSeeEachOther: bool(g["devicesSeeEachOther"], true),
      canReach: Array.isArray(g["canReach"]) ? (g["canReach"] as unknown[]).filter((x): x is string => typeof x === "string") : [],
      more: segments.filter((x) => x.group === g["id"]).map((x) => x.cidr),
    })),
    staticLeases: arr(c["staticLeases"]).map((l) => ({ mac: str(l["mac"]).toLowerCase(), groupId: str(l["groupId"]), ip: str(l["ip"]), label: str(l["label"]) })),
    usbLinks: arr(c["usbLinks"]).map((l) => ({
      id: str(l["id"]), serial: str(l["serial"]), enabled: bool(l["enabled"], true),
      remoteSubnets: Array.isArray(l["remoteSubnets"]) ? (l["remoteSubnets"] as unknown[]).filter((x): x is string => typeof x === "string") : [],
      sharedIp: r.caps?.includes(CAP_TS_ROUTES) && l["shareBoard"] === true && l["mode"] === "PHONE_ROUTER" && normCidr(`${str(l["peerIp"])}/32`) ? str(l["peerIp"]) : null,
    })),
    clients: arr(phone?.["clients"]).map((x) => ({
      mac: str(x["mac"]).toLowerCase(), groupId: str(x["groupId"]), ip: typeof x["ip"] === "string" ? x["ip"] : null,
      hostname: typeof x["hostname"] === "string" ? x["hostname"] : null,
    })),
    tailnetIp: r.tailnet_ip,
    aclRev: acl && typeof acl["rev"] === "string" ? (acl["rev"] as string) : null,
    status: status.success ? status.data : null,
  };
}

/** The fleet as the compiler sees it: every SegAP device with its latest configuration, and the tailnet. */
export async function buildFleet(ctx: Ctx): Promise<{ fleet: Fleet; policyText: string | null; tailnetError: string | null }> {
  const rows = await many<FleetRow & { share_rev: string | null; block: string | null }>(ctx.db, `SELECT b.block, d.id, d.name, d.platform, d.caps, d.online, d.last_tel, d.tailnet_ip,
      c.config, a.share_rev
    FROM devices d
    LEFT JOIN LATERAL (SELECT config FROM device_configs WHERE device_id = d.id ORDER BY id DESC LIMIT 1) c ON true
    LEFT JOIN device_acl a ON a.device_id = d.id
    LEFT JOIN device_address_blocks b ON b.device_id = d.id
    WHERE d.deleted_at IS NULL ORDER BY d.name`);
  const segments = soundSegments(rows.map((r) => ({
    id: r.id, block: r.block, segments: segmentsOf(r.last_tel),
    networks: arr(r.config?.["groups"]).map(groupCidr).filter((c): c is string => c !== null),
  })));
  const fleet: Fleet = {
    // a device that doesn't enforce shares never holds one: compare with the share it was last given instead
    devices: rows.map((r) => {
      const d = fleetDevice(r, segments.get(r.id) ?? []);
      return d.caps.includes(CAP_ACL) ? d : { ...d, aclRev: r.share_rev };
    }),
    tailnet: { machines: [], groups: {} },
  };
  let policyText: string | null = null;
  let tailnetError: string | null = null;
  if (ctx.tailscale) {
    const a = await tailnetAccess(ctx);
    try {
      if (a.canReadDevices) fleet.tailnet.machines = await ctx.tailscale.policyMachines();
      if (a.canRead) {
        policyText = (await ctx.tailscale.readPolicy()).text;
        fleet.tailnet.groups = policyGroups(policyText);
      }
    } catch (e) {
      tailnetError = errText(e);
    }
  }
  return { fleet, policyText, tailnetError };
}

/* ---------------------------------------------------------------- checking */

const unindent = (t: string | null) => (t === null ? null : t.split("\n").map((l) => l.replace(/^[ \t]+/, "")).join("\n"));

function tailnetBlock(c: Compiled, rev: number): (indent: string) => string {
  return (indent) => renderBlock(c.grants, rev, indent);
}

export async function checkPolicy(ctx: Ctx, policy: Policy, rev?: number): Promise<PolicyCheckResult> {
  const { fleet, policyText, tailnetError } = await buildFleet(ctx);
  const c = compile(policy, fleet);
  const a = await tailnetAccess(ctx);
  const cur = await latest(ctx.db);
  const nextRev = rev ?? (cur ? Number(cur.id) : 0) + 1;
  let block = "";
  let tailnetErr = tailnetError;
  if (policy.tailnet.manage && c.problems.length === 0) {
    block = tailnetBlock(c, nextRev)("");
    if (policyText !== null && ctx.tailscale) {
      try {
        const next = spliceBlock(policyText, tailnetBlock(c, nextRev));
        const why = await ctx.tailscale.validatePolicy(next);
        if (why) tailnetErr = `Tailscale would refuse the policy file: ${why}`;
      } catch (e) {
        tailnetErr = errText(e);
      }
    }
  }
  return {
    problems: c.problems,
    warnings: c.warnings,
    devices: c.shares.map((s) => {
      const d = fleet.devices.find((x) => x.id === s.deviceId)!;
      return { deviceId: d.id, name: d.name, platform: d.platform, online: d.online, enforcement: s.enforcement, share: s.share, changed: s.changed, status: d.status };
    }),
    tailnet: {
      managed: policy.tailnet.manage,
      canRead: a.canRead,
      canWrite: a.canWrite,
      grants: c.grants.map((g) => ({ src: g.src, dst: g.dst, ip: g.ip })),
      block,
      current: policyText !== null ? unindent(findBlock(policyText)?.text ?? null) : null,
      error: tailnetErr,
    },
  };
}

export async function testPolicy(ctx: Ctx, policy: Policy | undefined, src: string, dst: string, port: string): Promise<PolicyTestResult> {
  const p = policy ?? (await policyView(ctx)).policy;
  const { fleet } = await buildFleet(ctx);
  return testAccess(p, fleet, src, dst, port);
}

/* ---------------------------------------------------------------- applying */

/** The device's latest configuration (secrets in clear) with [share] as its `acl` (none: no `acl`). */
async function configWithShare(ctx: Ctx, deviceId: string, share: AclShare | null): Promise<{ config: Json; rev: string } | null> {
  const row = await latestRow(ctx.db, "device", deviceId);
  if (!row) return null;
  const config = { ...(decryptSecrets(ctx.ring, row.config as Json, SEGAP_SECRET_PATHS) as Json) };
  if (share) config["acl"] = share;
  else delete config["acl"];
  return { config, rev: row.rev };
}

/** Pushes [deviceId]'s share now. Returns null on success, else why it didn't go. */
async function pushShare(ctx: Ctx, deviceId: string, share: AclShare | null, userId: string | null, rev: number | null): Promise<string | null> {
  const c = await configWithShare(ctx, deviceId, share);
  if (!c) return "the server has no configuration of this device yet";
  try {
    await pushDeviceConfig(ctx.db, ctx.ring, ctx.agents, deviceId, c.config, c.rev, userId, rev ? `access policy rev ${rev}` : "access policy");
    await exec(ctx.db, "UPDATE device_acl SET pushed_rev = $2, pushed_at = now(), push_error = NULL, updated_at = now() WHERE device_id = $1",
      [deviceId, share?.rev ?? null]);
    void ctx.live.pushDevice(deviceId);
    return null;
  } catch (e) {
    const msg = errText(e);
    await exec(ctx.db, "UPDATE device_acl SET push_error = $2, updated_at = now() WHERE device_id = $1", [deviceId, msg.slice(0, 500)]);
    return msg;
  }
}

export async function applyPolicy(ctx: Ctx, userId: string, rev: number, withTailnet: boolean): Promise<PolicyApplyResult> {
  const r = await revisionRow(ctx.db, rev);
  if (!r) throw notFound("no such access policy revision");
  const policy = parsePolicy(r.policy);
  const { fleet, tailnetError } = await buildFleet(ctx);
  const c = compile(policy, fleet);
  if (c.problems.length > 0) throw badRequest(`the access policy has problems: ${c.problems.map((p) => `${p.path}: ${p.message}`).join("; ")}`);

  const devices: PolicyApplyResult["devices"] = [];
  for (const s of c.shares) {
    const d = fleet.devices.find((x) => x.id === s.deviceId)!;
    await exec(ctx.db, `INSERT INTO device_acl (device_id, share, share_rev) VALUES ($1, $2, $3)
      ON CONFLICT (device_id) DO UPDATE SET share = EXCLUDED.share, share_rev = EXCLUDED.share_rev, updated_at = now()`,
    [d.id, s.share ? JSON.stringify(s.share) : null, s.share?.rev ?? null]);
    const capable = d.caps.includes(CAP_ACL);
    if (!s.changed) {
      devices.push({ deviceId: d.id, name: d.name, result: "unchanged", message: null });
    } else if (!capable) {
      devices.push({ deviceId: d.id, name: d.name, result: "skipped", message: "this device's SegAP doesn't enforce access rules yet" });
    } else if (!ctx.agents.isOnline(d.id)) {
      devices.push({ deviceId: d.id, name: d.name, result: "pending", message: "offline: it gets its share when it connects" });
    } else {
      const why = await pushShare(ctx, d.id, s.share, userId, rev);
      const gone = why !== null && !ctx.agents.isOnline(d.id);
      devices.push({ deviceId: d.id, name: d.name, result: gone ? "pending" : why ? "failed" : "pushed", message: gone ? "offline: it gets its share when it connects" : why });
    }
  }

  let tailnet: PolicyApplyResult["tailnet"] = { result: "skipped", message: null };
  if (withTailnet && ctx.tailscale) {
    tailnet = await writeTailnet(ctx, userId, policy.tailnet.manage ? tailnetBlock(c, rev) : null, rev);
  } else if (policy.tailnet.manage) {
    tailnet = { result: "skipped", message: tailnetError ?? "the tailnet block wasn't written" };
  }

  await exec(ctx.db, "UPDATE access_policy_state SET applied_rev = $1, applied_at = now(), applied_by = $2 WHERE id = 1", [rev, userId]);
  const count = (k: string) => devices.filter((x) => x.result === k).length;
  await audit(ctx.db, {
    userId, action: "policy.apply", targetType: "policy", targetId: String(rev),
    summary: `access policy rev ${rev} applied: ${count("pushed")} pushed, ${count("pending")} waiting, ${count("failed")} failed, ${count("skipped")} not enforced; tailnet ${tailnet.result}`,
    details: { devices, tailnet },
  });
  return { rev, devices, tailnet };
}

/**
 * Writes the tailnet block ([block] null: removes it): read the policy file with its ETag, splice, validate, save
 * with If-Match; a policy changed meanwhile is read again once.
 */
async function writeTailnet(ctx: Ctx, userId: string | null, block: ((indent: string) => string) | null, rev: number | null,
  restore?: string | null): Promise<PolicyApplyResult["tailnet"]> {
  const ts = ctx.tailscale!;
  const a = await tailnetAccess(ctx);
  if (!a.canWrite) {
    const s = await state(ctx.db);
    if (block === null && !s.tailnet_block) return { result: "unchanged", message: null };
    const msg = "the Tailscale API credential can't change the tailnet policy file (give its OAuth client the Policy File write scope); copy the block from the preview instead";
    await exec(ctx.db, "UPDATE access_policy_state SET tailnet_error = $1 WHERE id = 1", [msg]);
    return { result: "skipped", message: msg };
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const cur = await ts.readPolicy();
      const prev = findBlock(cur.text)?.text ?? null;
      const next = restore !== undefined
        ? (restore === null ? removeBlock(cur.text) : restoreBlock(cur.text, restore))
        : (block ? spliceBlock(cur.text, block) : removeBlock(cur.text));
      if (next === cur.text) {
        await exec(ctx.db, "UPDATE access_policy_state SET tailnet_error = NULL WHERE id = 1");
        return { result: "unchanged", message: null };
      }
      const why = await ts.validatePolicy(next);
      if (why) {
        const msg = `Tailscale refused the policy file: ${why}`;
        await exec(ctx.db, "UPDATE access_policy_state SET tailnet_error = $1 WHERE id = 1", [msg.slice(0, 2000)]);
        return { result: "failed", message: msg };
      }
      const w = await ts.writePolicy(next, cur.etag);
      // a rollback can be undone by applying again, not by another rollback
      await exec(ctx.db, `UPDATE access_policy_state SET tailnet_block = $1, tailnet_prev_block = $2, tailnet_etag = $3, tailnet_rev = $4,
        tailnet_written_at = now(), tailnet_error = NULL, tailnet_can_rollback = $5 WHERE id = 1`,
      [findBlock(next)?.text ?? null, prev, w.etag, rev, restore === undefined]);
      await audit(ctx.db, {
        userId, action: "policy.tailnet.write", targetType: "policy", targetId: rev ? String(rev) : null,
        summary: restore !== undefined ? "the tailnet policy file's SegAP block was put back" : block ? `the tailnet policy file's SegAP block was written (rev ${rev})` : "the SegAP block was removed from the tailnet policy file",
      });
      return { result: "written", message: null };
    } catch (e) {
      if (e instanceof TsApiError && e.status === 412 && attempt === 1) continue;
      const msg = e instanceof TsApiError && e.status === 412
        ? "the tailnet policy file kept changing while SegAP wrote it: try again"
        : errText(e);
      await exec(ctx.db, "UPDATE access_policy_state SET tailnet_error = $1 WHERE id = 1", [msg.slice(0, 2000)]);
      return { result: "failed", message: msg };
    }
  }
}

/** Puts the tailnet block back as it was before the last write. */
export async function rollbackTailnet(ctx: Ctx, userId: string): Promise<PolicyApplyResult["tailnet"]> {
  if (!ctx.tailscale) throw new HttpError(503, "unavailable", "Tailscale isn't set up on this server");
  const s = await state(ctx.db);
  if (!s.tailnet_can_rollback) throw conflict(s.tailnet_written_at ? "the tailnet block was already put back; apply the policy to write it again" : "SegAP hasn't written the tailnet policy file yet");
  return writeTailnet(ctx, userId, null, s.tailnet_rev ? Number(s.tailnet_rev) : null, s.tailnet_prev_block);
}

/* ---------------------------------------------------------------- a device's share */

interface AclRow {
  share: AclShare | null;
  share_rev: string | null;
  pushed_rev: string | null;
  pushed_at: Date | null;
  push_error: string | null;
}

/** At a device's hello (agents/routes.ts): its share when the applied policy has one it doesn't have yet. */
export async function deliverShare(ctx: Ctx, deviceId: string, caps: string[]): Promise<void> {
  if (!caps.includes(CAP_ACL)) return;
  const a = await one<AclRow>(ctx.db, "SELECT share, share_rev, pushed_rev, pushed_at, push_error FROM device_acl WHERE device_id = $1", [deviceId]);
  if (!a) return;
  const row = await latestRow(ctx.db, "device", deviceId);
  const has = row && typeof (row.config as Json)["acl"] === "object" ? (((row.config as Json)["acl"] as Json)["rev"] as string | undefined) ?? null : null;
  if (has === a.share_rev) return;
  const s = await state(ctx.db);
  const why = await pushShare(ctx, deviceId, a.share, s.applied_by, s.applied_rev ? Number(s.applied_rev) : null);
  if (why) ctx.log.warn({ deviceId, why }, "the access policy share didn't reach the device");
}

/**
 * A device configuration an admin saves keeps the device's share as the policy set it (`acl` is managed by the
 * access policy, not edited per device).
 */
export async function keepShare(db: Queryable, deviceId: string, config: Json): Promise<Json> {
  const a = await one<{ share: AclShare | null }>(db, "SELECT share FROM device_acl WHERE device_id = $1", [deviceId]);
  if (!a) return config;
  const out = { ...config };
  if (a.share) out["acl"] = a.share;
  else delete out["acl"];
  return out;
}

export async function deviceShare(ctx: Ctx, deviceId: string): Promise<DeviceAclView> {
  const d = await one<{ caps: string[]; last_tel: Json | null; last_tel_at: Date | null }>(ctx.db,
    "SELECT caps, last_tel, last_tel_at FROM devices WHERE id = $1 AND deleted_at IS NULL", [deviceId]);
  if (!d) throw notFound("no such device");
  const a = await one<AclRow>(ctx.db, "SELECT share, share_rev, pushed_rev, pushed_at, push_error FROM device_acl WHERE device_id = $1", [deviceId]);
  const st = aclStatusSchema.safeParse(d.last_tel?.["acl"]);
  return {
    share: a?.share ?? null,
    pushedRev: a?.pushed_rev ?? null,
    pushedAt: a?.pushed_at ? iso(a.pushed_at) : null,
    pushError: a?.push_error ?? null,
    status: st.success ? st.data : null,
    statusAt: st.success && d.last_tel_at ? iso(d.last_tel_at) : null,
    capable: (d.caps ?? []).includes(CAP_ACL),
  };
}

/* ---------------------------------------------------------------- what rules can name */

export async function targets(ctx: Ctx): Promise<PolicyTargetOption[]> {
  const { fleet, policyText } = await buildFleet(ctx);
  const out: PolicyTargetOption[] = [
    { value: "internet", label: "The internet", group: "General" },
    { value: "tailnet", label: "The whole tailnet", group: "General", detail: "100.64.0.0/10" },
  ];
  const names = new Map<string, string[]>();
  for (const d of fleet.devices) {
    for (const g of d.groups) {
      const key = g.name.trim();
      if (!key) continue;
      names.set(key, [...(names.get(key) ?? []), d.name]);
    }
  }
  for (const [name, devs] of [...names].sort((a, b) => a[0].localeCompare(b[0]))) {
    out.push({ value: `network:${name}`, label: name, group: "Networks (every device)", detail: devs.join(", ") });
  }
  for (const d of fleet.devices) {
    for (const g of d.groups) out.push({ value: `network:${d.id}/${g.id}`, label: `${g.name} on ${d.name}`, group: "Networks (one device)", detail: `${g.gateway}/${g.prefix}` });
  }
  const clients = new Map<string, { label: string; detail: string }>();
  for (const d of fleet.devices) {
    for (const l of d.staticLeases) if (l.mac) clients.set(l.mac, { label: l.label || l.mac, detail: `${l.mac} · fixed ${l.ip} on ${d.name}` });
    for (const c of d.clients) if (c.mac && !clients.has(c.mac)) clients.set(c.mac, { label: c.hostname || c.mac, detail: `${c.mac} · seen on ${d.name}` });
  }
  for (const [mac, c] of clients) out.push({ value: `client:${mac}`, label: c.label, group: "Devices on SegAP networks", detail: c.detail });
  for (const d of fleet.devices) {
    out.push({ value: `segap:${d.id}`, label: d.name, group: "SegAP phones and routers", detail: d.platform === "openwrt" ? "router" : "phone" });
  }
  for (const d of fleet.devices) {
    for (const l of d.usbLinks) out.push({ value: `board:${l.serial.toUpperCase()}`, label: `Board ${l.serial} on ${d.name}`, group: "HaLow boards" });
  }
  const tags = new Set<string>([...(policyText ? policyTags(policyText) : []), ...fleet.tailnet.machines.flatMap((m) => m.tags)]);
  for (const t of [...tags].sort()) out.push({ value: t, label: t, group: "Tailnet tags" });
  for (const g of Object.keys(fleet.tailnet.groups).sort()) out.push({ value: g, label: g, group: "Tailnet groups", detail: fleet.tailnet.groups[g]!.join(", ") });
  const users = new Set(fleet.tailnet.machines.map((m) => m.owner).filter((x): x is string => !!x));
  for (const u of [...users].sort()) out.push({ value: `user:${u}`, label: u, group: "Tailnet users" });
  for (const a of ["autogroup:member", "autogroup:tagged", "autogroup:internet"]) out.push({ value: a, label: a, group: "Tailnet autogroups" });
  return out;
}
