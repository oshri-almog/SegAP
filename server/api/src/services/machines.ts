/*
 * SegAP's Tailscale machines (NODE-NAMING.md): the machines SegAP devices claim (their own node, their networks'
 * nodes), the plan for the tailnet's machines (tailscale/machines.ts), and carrying it out: renames, route
 * approvals, removals of stale machines, the address plan's auto-approver in the tailnet policy file. Runs every 10
 * minutes (main.ts), after the address plan changes, and when an admin asks.
 */
import { machineSuffix, segapMachineName } from "@segap/shared";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import { exec, many } from "../db.js";
import { autoApproverPool, spliceAutoApprover } from "../policy/hujson.js";
import { cidrContains } from "../policy/ipv4.js";
import { planMachines, SEGAP_NODE_TAG, type Claim, type MachineRow } from "../tailscale/machines.js";
import { TsApiError } from "../tailscale/tsapi.js";
import { planSettings } from "./addressing.js";

type Json = Record<string, unknown>;

interface ClaimRow {
  id: string;
  name: string;
  caps: string[];
  mac: string | null;
  tailnet_node_id: string | null;
  last_tel: Json | null;
  config: Json | null;
}

/** Where the links between a device and its boards are (suggestUsbLink): a board's route outside it is approved by hand. */
const LINK_NETS = "10.48.0.0/16";

/** The addresses of the boards [config] offers to the tailnet. */
const boardRoutes = (config: Json | null): string[] =>
  (Array.isArray(config?.["usbLinks"]) ? (config!["usbLinks"] as Json[]) : [])
    .filter((l) => l["enabled"] !== false && l["shareBoard"] === true && l["mode"] === "PHONE_ROUTER" && typeof l["peerIp"] === "string")
    .map((l) => `${l["peerIp"] as string}/32`).filter((r) => cidrContains(LINK_NETS, r));

/** What SegAP devices claim: each device's own machine and its networks' nodes (from their last reports). */
export async function claims(ctx: Ctx): Promise<Claim[]> {
  const rows = await many<ClaimRow>(ctx.db, `SELECT d.id, d.name, d.caps, d.mac, d.tailnet_node_id, d.last_tel, c.config
    FROM devices d
    LEFT JOIN LATERAL (SELECT config FROM device_configs WHERE device_id = d.id ORDER BY id DESC LIMIT 1) c ON true
    WHERE d.deleted_at IS NULL`);
  const out: Claim[] = [];
  for (const r of rows) {
    const suffix = machineSuffix(r.mac, r.id);
    const own = { deviceId: r.id, deviceName: r.name, kind: "device" as const, network: null, name: segapMachineName(r.name, suffix), boards: boardRoutes(r.config) };
    if (r.tailnet_node_id) {
      out.push({ nodeId: r.tailnet_node_id, ...own });
    }
    const groups = Array.isArray(r.config?.["groups"]) ? (r.config!["groups"] as Json[]) : [];
    const ts = Array.isArray(r.last_tel?.["ts"]) ? (r.last_tel!["ts"] as Json[]) : [];
    for (const n of ts) {
      const nodeId = typeof n["nodeId"] === "string" ? n["nodeId"] : null;
      if (!nodeId) continue;
      const gid = String(n["group"] ?? "");
      // a router's own node (P5b) is reported as the group "router": the device's own machine, no network in its name
      if (gid === "router") {
        out.push({ nodeId, ...own });
        continue;
      }
      const g = groups.find((x) => x["id"] === gid);
      const network = typeof g?.["name"] === "string" && g["name"] ? (g["name"] as string) : gid;
      out.push({ nodeId, deviceId: r.id, deviceName: r.name, kind: "network", network, name: segapMachineName(r.name, suffix, network),
        group: gid, joinsTagged: (r.caps ?? []).includes("tailscale-nodes") });
    }
  }
  return out;
}

export interface MachinesView {
  available: boolean;
  canAct: boolean;
  canWritePolicy: boolean;
  rows: MachineRow[];
  /** The address plan's pool, and the pool the tailnet policy file's auto-approver names now. */
  pool: string | null;
  autoApprover: string | null;
  error: string | null;
}

export interface TidyResult {
  renamed: { name: string; to: string }[];
  /** Personal network nodes logged out to come back with SegAP's key. */
  migrated: string[];
  approved: { name: string; routes: string[] }[];
  removed: string[];
  autoApprover: "written" | "unchanged" | "skipped" | "failed";
  errors: string[];
}

async function gather(ctx: Ctx): Promise<{ view: MachinesView; plan: ReturnType<typeof planMachines> | null; policyText: string | null }> {
  const settings = await planSettings(ctx.db);
  const pool = settings.enabled ? settings.pool : null;
  const empty: MachinesView = { available: false, canAct: false, canWritePolicy: false, rows: [], pool, autoApprover: null, error: null };
  if (!ctx.tailscale) return { view: { ...empty, error: "Tailscale isn't set up on this server" }, plan: null, policyText: null };
  try {
    const [list, cl, ret] = await Promise.all([ctx.tailscale.segapMachineList(), claims(ctx),
      many<{ node_id: string }>(ctx.db, "SELECT node_id FROM tailscale_retired_machines")]);
    const plan = planMachines(cl, list.machines, pool, Date.now(), undefined, new Set(ret.map((r) => r.node_id)));
    let policyText: string | null = null;
    let autoApprover: string | null = null;
    try {
      const a = await ctx.tailscale.policyAccess();
      if (a.canRead) {
        policyText = (await ctx.tailscale.readPolicy()).text;
        autoApprover = autoApproverPool(policyText);
      }
    } catch {
      policyText = null;
    }
    return {
      view: { available: true, canAct: list.canAct, canWritePolicy: list.canWritePolicy, rows: plan.rows, pool, autoApprover, error: null },
      plan, policyText,
    };
  } catch (e) {
    return { view: { ...empty, error: e instanceof Error ? e.message : String(e) }, plan: null, policyText: null };
  }
}

export async function machinesView(ctx: Ctx): Promise<MachinesView> {
  return (await gather(ctx)).view;
}

/**
 * Carries the plan out: renames, route approvals, removals of stale SegAP machines (and of the old machines of a
 * person's account an admin picked, [removeLegacy]), and the auto-approver for the address plan's pool.
 */
export async function tidyMachines(ctx: Ctx, userId: string | null, removeLegacy: string[] = []): Promise<TidyResult> {
  const res: TidyResult = { renamed: [], migrated: [], approved: [], removed: [], autoApprover: "skipped", errors: [] };
  const { view, plan, policyText } = await gather(ctx);
  if (!plan || !ctx.tailscale) {
    if (view.error) res.errors.push(view.error);
    return res;
  }
  const ts = ctx.tailscale;
  const actor = { userId, ip: null };
  const note = (what: string, e: unknown) => res.errors.push(`${what}: ${e instanceof Error ? e.message : String(e)}`);
  if (view.canAct) {
    const legacy = view.rows.filter((r) => r.status === "legacy" && removeLegacy.includes(r.nodeId));
    for (const r of [...plan.removals, ...legacy.map((l) => ({ nodeId: l.nodeId, name: l.name }))]) {
      try {
        await ts.remove(actor, r.nodeId);
        res.removed.push(r.name);
      } catch (e) {
        note(`removing ${r.name}`, e);
      }
    }
    for (const r of plan.removals) await exec(ctx.db, "DELETE FROM tailscale_retired_machines WHERE node_id = $1", [r.nodeId]);
    // a phone's personal network node: logged out once; the phone logs back in with SegAP's key (automatic login)
    for (const mg of plan.migrations) {
      try {
        await exec(ctx.db, `INSERT INTO tailscale_retired_machines (node_id, name, device_id) VALUES ($1, $2, $3)
          ON CONFLICT (node_id) DO NOTHING`, [mg.nodeId, mg.name, mg.deviceId]);
        await ctx.agents.request(mg.deviceId, "ts.logout", { group: mg.group }, 30_000);
        res.migrated.push(mg.name);
      } catch (e) {
        note(`moving ${mg.name} to SegAP's key`, e);
      }
    }
    for (const r of plan.renames) {
      try {
        await ts.rename(actor, r.nodeId, { name: r.to });
        res.renamed.push({ name: r.from, to: r.to });
      } catch (e) {
        note(`renaming ${r.from} to ${r.to}`, e);
      }
    }
    for (const a of plan.approvals) {
      try {
        await ts.approveRoutes(actor, a.nodeId, a.routes);
        res.approved.push({ name: a.name, routes: a.routes });
      } catch (e) {
        note(`approving the routes of ${a.name}`, e);
      }
    }
  } else if (plan.renames.length + plan.removals.length + plan.approvals.length + plan.migrations.length > 0) {
    res.errors.push("the Tailscale API credential can't change machines (it needs Devices → Core: Write)");
  }
  // the auto-approver follows the address plan: its pool while the plan is on, none while it's off
  if (policyText !== null && view.canWritePolicy && view.autoApprover !== view.pool) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        // text and ETag of one read, so a policy edited meanwhile is never overwritten
        const cur = await ts.readPolicy();
        const next = spliceAutoApprover(cur.text, view.pool, SEGAP_NODE_TAG);
        const why = await ts.validatePolicy(next);
        if (why) {
          res.autoApprover = "failed";
          res.errors.push(`Tailscale refused the auto-approver: ${why}`);
          break;
        }
        await ts.writePolicy(next, cur.etag);
        res.autoApprover = "written";
        break;
      } catch (e) {
        if (e instanceof TsApiError && e.status === 412 && attempt === 1) continue;
        res.autoApprover = "failed";
        note("writing the auto-approver", e);
        break;
      }
    }
  } else if (view.autoApprover === view.pool) {
    res.autoApprover = "unchanged";
  }
  const changed = res.renamed.length + res.migrated.length + res.approved.length + res.removed.length + (res.autoApprover === "written" ? 1 : 0);
  if (changed > 0) {
    await audit(ctx.db, {
      userId, action: "tailscale.segap.tidy", targetType: "tailscale", targetId: null,
      summary: `SegAP's Tailscale machines: ${res.renamed.length} renamed, ${res.migrated.length} moved to SegAP's key, ${res.approved.length} with routes approved, ${res.removed.length} removed${res.autoApprover === "written" ? `, auto-approver ${view.pool ?? "removed"}` : ""}`,
      details: res,
    });
  }
  return res;
}
