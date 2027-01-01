/*
 * SegAP's Tailscale machines in the demo (NODE-NAMING.md): what SegAP devices claim in the fictional tailnet (each
 * device's own machine, the depot router's Cameras node), the names they should have, and the plan the server
 * would make (the server's tailscale/machines.ts planMachines): the depot router's own node still has its old name
 * (rename), the Cameras node is named right, an old Staff node no device uses is stale, and an old network node of
 * the demo account is legacy. Tidy renames, approves the shared subnets' routes, removes the stale machines and the
 * legacy ones picked, and writes the address plan's auto-approver into the fictional policy file, in memory.
 */
import { machineSuffix, segapMachineName, type MachineRow, type MachinesView, type TidyResult } from "@segap/shared";
import { cidrContains } from "../lib/addressPlan";
import type { Tailnet } from "./tailnet";
import { type TsNodeModel, type World, BOARD_PI, DEVICE_P4, PHONE_CAR, PHONE_FIELD, PHONE_VAN, ROUTER_DEPOT } from "./world";

type Body = Record<string, unknown>;
type Answer = { status: number; body: unknown };

const NODE_TAG = "tag:segap-node";
const STALE_MS = 24 * 3_600_000;
const MARK_BEGIN = "// >>> SegAP address plan";
const MARK_END = "// <<< SegAP address plan";

/** The MACs the devices report in their hello (fictional, 0E:5E:A1): the last four hex digits name their machines. */
export const DEVICE_MACS: Readonly<Record<string, string>> = {
  [ROUTER_DEPOT]: "0E:5E:A1:00:0E:5E",
  [PHONE_FIELD]: "0E:5E:A1:00:4F:2A",
  [PHONE_VAN]: "0E:5E:A1:00:5B:31",
  [PHONE_CAR]: "0E:5E:A1:00:7C:08",
  [BOARD_PI]: "0E:5E:A1:00:9D:16",
  [DEVICE_P4]: "0E:5E:A1:00:01:09",
};

interface Claim {
  nodeId: string;
  deviceId: string;
  deviceName: string;
  kind: "device" | "network";
  network: string | null;
  name: string;
  group?: string;
}

/** The pool the policy file's auto-approver names (the SegAP-marked entry of autoApprovers.routes), or null. */
export function autoApproverPool(text: string): string | null {
  const m = new RegExp(`${MARK_BEGIN}[^\\n]*\\n\\s*"([^"]+)"\\s*:`).exec(text);
  return m ? m[1]! : null;
}

/** [text] with the SegAP auto-approver for [pool] (null: without it), everything else as it was. */
export function spliceAutoApprover(text: string, pool: string | null): string {
  const b = text.indexOf(MARK_BEGIN);
  const e = b < 0 ? -1 : text.indexOf(MARK_END, b);
  if (b >= 0 && e >= 0) {
    const start = text.lastIndexOf("\n", b) + 1;
    const nl = text.indexOf("\n", e);
    const end = nl < 0 ? text.length : nl + 1;
    const indent = /^[ \t]*/.exec(text.slice(start))![0];
    return text.slice(0, start) + (pool ? block(pool, indent) : "") + text.slice(end);
  }
  if (!pool) return text;
  const at = text.indexOf('\t"grants"');
  const entry = `\t"autoApprovers": {\n\t\t"routes": {\n${block(pool, "\t\t\t")}\t\t},\n\t},\n`;
  return at < 0 ? text.replace(/^\{\n/, `{\n${entry}`) : text.slice(0, at) + entry + text.slice(at);
}

function block(pool: string, indent: string): string {
  return `${indent}${MARK_BEGIN} (managed by the SegAP server: changes here are replaced)\n${indent}"${pool}": ["${NODE_TAG}"],\n${indent}${MARK_END}\n`;
}

export class DemoMachines {
  constructor(
    private w: World,
    private t: Tailnet,
    /** The address plan's pool while it is on. */
    private pool: () => string | null,
    private audit: (action: string, targetType: string | null, targetId: string | null, summary: string, details?: unknown) => void,
  ) {}

  /** What SegAP devices claim: their own machine (by its tailnet address) and their networks' nodes. */
  private claims(): Claim[] {
    const out: Claim[] = [];
    for (const p of this.w.phones) {
      const suffix = machineSuffix(DEVICE_MACS[p.id] ?? null, p.id);
      const own = p.tailnetIp ? this.t.devices.find((d) => d.ips.includes(p.tailnetIp!)) : undefined;
      if (own) out.push({ nodeId: own.nodeId, deviceId: p.id, deviceName: p.name, kind: "device", network: null, name: segapMachineName(p.name, suffix) });
      const groups = Array.isArray(p.config["groups"]) ? (p.config["groups"] as Body[]) : [];
      for (const n of p.ts ?? []) {
        const m = n.ip ? this.t.devices.find((d) => d.ips.includes(n.ip!)) : undefined;
        if (!m) continue;
        const network = String(groups.find((g) => g["id"] === n.group)?.["name"] ?? n.group);
        out.push({ nodeId: m.nodeId, deviceId: p.id, deviceName: p.name, kind: "network", network, name: segapMachineName(p.name, suffix, network), group: n.group });
      }
    }
    return out;
  }

  /** A network claim's node as its device reports it (its shared subnet: the route it advertises, and whether it is approved). */
  private nodeOf(c: Claim | undefined): TsNodeModel | null {
    if (!c || c.kind !== "network") return null;
    const p = this.w.phones.find((x) => x.id === c.deviceId);
    return p?.ts?.find((n) => n.group === c.group) ?? null;
  }

  private plan(now = Date.now()): { rows: MachineRow[]; renames: { nodeId: string; from: string; to: string }[]; removals: { nodeId: string; name: string }[] } {
    const claims = new Map(this.claims().map((c) => [c.nodeId, c]));
    const taken = new Set(this.t.devices.map((m) => m.name));
    const pool = this.pool();
    const rows: MachineRow[] = [];
    const renames: { nodeId: string; from: string; to: string }[] = [];
    const removals: { nodeId: string; name: string }[] = [];
    for (const m of this.t.devices) {
      const tagged = m.tags.includes(NODE_TAG);
      const c = claims.get(m.nodeId);
      const segapName = m.name.startsWith("segap-") && !m.tags.includes("tag:segap-mgmt");
      if (!c && !tagged && !segapName) continue;
      const row: MachineRow = {
        nodeId: m.nodeId, name: m.name, expectedName: c && tagged ? c.name : null, deviceId: c?.deviceId ?? null, deviceName: c?.deviceName ?? null,
        network: c?.network ?? null, kind: c?.kind ?? null, online: m.online, lastSeen: m.lastSeen, owner: m.owner, tagged, status: "ok", unapproved: [],
      };
      if (c) {
        if (tagged && m.name !== c.name) {
          row.status = "rename";
          if (!taken.has(c.name)) renames.push({ nodeId: m.nodeId, from: m.name, to: c.name });
        }
        const sub = this.nodeOf(c)?.subnet;
        if (tagged && pool && sub && !sub.approved && cidrContains(pool, sub.cidr)) row.unapproved = [sub.cidr];
      } else if (tagged) {
        const seen = m.lastSeen ? Date.parse(m.lastSeen) : NaN;
        const gone = !m.online && Number.isFinite(seen) && now - seen >= STALE_MS;
        row.status = gone ? "stale" : "waiting";
        if (gone) removals.push({ nodeId: m.nodeId, name: m.name });
      } else {
        row.status = "legacy";
      }
      rows.push(row);
    }
    return { rows, renames, removals };
  }

  view(): MachinesView {
    const api = this.t.credentials.api;
    return {
      available: !!api,
      canAct: !!api?.canAct,
      canWritePolicy: !!api?.canWritePolicy,
      rows: this.plan().rows,
      pool: this.pool(),
      autoApprover: autoApproverPool(this.t.policyFile),
      error: api ? null : "the server has no Tailscale API access",
    };
  }

  /** POST /tailscale/segap-machines/tidy */
  tidy(b: Body): Answer {
    const removeLegacy = Array.isArray(b["removeLegacy"]) ? (b["removeLegacy"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
    if (b["removeLegacy"] !== undefined && !Array.isArray(b["removeLegacy"])) {
      return { status: 400, body: { error: { code: "invalid", message: "removeLegacy: a list of machine ids" } } };
    }
    const res: TidyResult = { renamed: [], migrated: [], approved: [], removed: [], autoApprover: "skipped", errors: [] };
    const view = this.view();
    const plan = this.plan();
    if (view.canAct) {
      const legacy = plan.rows.filter((r) => r.status === "legacy" && removeLegacy.includes(r.nodeId));
      for (const r of [...plan.removals, ...legacy]) {
        this.t.devices = this.t.devices.filter((d) => d.nodeId !== r.nodeId);
        res.removed.push(r.name);
      }
      const claims = new Map(this.claims().map((c) => [c.nodeId, c]));
      for (const r of plan.renames) {
        const m = this.t.devices.find((d) => d.nodeId === r.nodeId);
        if (!m) continue;
        m.name = r.to;
        m.fqdn = m.fqdn ? m.fqdn.replace(/^[^.]+/, r.to) : null;
        const node = this.nodeOf(claims.get(r.nodeId));
        if (node) node.hostname = r.to;
        res.renamed.push({ name: r.from, to: r.to });
      }
      for (const row of plan.rows) {
        if (!row.unapproved.length) continue;
        const node = this.nodeOf(claims.get(row.nodeId));
        if (node?.subnet) node.subnet = { ...node.subnet, approved: true };
        res.approved.push({ name: row.expectedName ?? row.name, routes: row.unapproved });
      }
    } else if (plan.renames.length + plan.removals.length + plan.rows.filter((r) => r.unapproved.length).length > 0) {
      res.errors.push("the Tailscale API credential can't change machines (it needs Devices → Core: Write)");
    }
    if (view.canWritePolicy && view.autoApprover !== view.pool) {
      this.t.policyFile = spliceAutoApprover(this.t.policyFile, view.pool);
      res.autoApprover = "written";
    } else if (view.autoApprover === view.pool) {
      res.autoApprover = "unchanged";
    }
    const changed = res.renamed.length + res.approved.length + res.removed.length + (res.autoApprover === "written" ? 1 : 0);
    if (changed > 0) {
      this.audit("tailscale.segap.tidy", "tailscale", null,
        `SegAP's Tailscale machines: ${res.renamed.length} renamed, 0 moved to SegAP's key, ${res.approved.length} with routes approved, ${res.removed.length} removed${res.autoApprover === "written" ? `, auto-approver ${view.pool ?? "removed"}` : ""}`,
        res);
    }
    return { status: 200, body: { result: res, view: this.view() } };
  }
}
