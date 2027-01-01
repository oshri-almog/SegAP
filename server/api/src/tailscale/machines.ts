/*
 * SegAP's Tailscale machines (NODE-NAMING.md), pure: from the machines SegAP devices claim and the tailnet's machine
 * list, what to rename, what to remove, which routes to approve, and what to only show (old machines of a person's
 * account). The service (services/machines.ts) gathers the input and carries the actions out.
 */
import { cidrContains, normCidr } from "../policy/ipv4.js";

export const SEGAP_NODE_TAG = "tag:segap-node";
/** A machine no SegAP device claims is removed once it has been offline this long. */
export const STALE_MS = 24 * 3_600_000;

/** A machine a SegAP device claims: its own node, or one of its networks' nodes. */
export interface Claim {
  nodeId: string;
  deviceId: string;
  deviceName: string;
  kind: "device" | "network";
  network: string | null;
  name: string;
  /** The network's id (network nodes). */
  group?: string;
  /** Device nodes: addresses (/32) of HaLow boards its configuration offers to the tailnet (`shareBoard`). */
  boards?: string[];
  /** The device logs its networks' nodes in with SegAP's tagged keys (cap tailscale-nodes). */
  joinsTagged?: boolean;
}

export interface Machine {
  nodeId: string;
  /** The machine name (the first label of its MagicDNS name). */
  name: string;
  tags: string[];
  online: boolean;
  lastSeen: string | null;
  owner: string | null;
  advertisedRoutes: string[];
  enabledRoutes: string[];
}

export type MachineStatus = "ok" | "rename" | "stale" | "waiting" | "legacy";

export interface MachineRow {
  nodeId: string;
  name: string;
  expectedName: string | null;
  deviceId: string | null;
  deviceName: string | null;
  network: string | null;
  kind: "device" | "network" | null;
  online: boolean;
  lastSeen: string | null;
  owner: string | null;
  tagged: boolean;
  status: MachineStatus;
  /** Routes it advertises inside the pool, or of its HaLow boards, that aren't approved yet. */
  unapproved: string[];
}

export interface MachinePlan {
  rows: MachineRow[];
  renames: { nodeId: string; from: string; to: string }[];
  /** Claimed network nodes of a person's account on devices that join with SegAP's keys: log them out once (the device logs back in tagged). */
  migrations: { nodeId: string; name: string; deviceId: string; network: string | null; group: string }[];
  removals: { nodeId: string; name: string }[];
  approvals: { nodeId: string; name: string; routes: string[] }[];
}

/** The machine name of an API device name ("segap-home-2.tailnet.ts.net" → "segap-home-2"). */
export const shortName = (n: string) => n.split(".")[0] ?? n;

/**
 * [machines] against [claims]: claimed SegAP-tagged machines get their expected name and their routes inside [pool]
 * (and those of the HaLow boards they may offer) approved; a SegAP-tagged machine no device claims is removed once offline for [staleMs]; an untagged "segap-"
 * machine no device claims is an old one of a person's account (shown, never removed here). A board's address that two
 * devices offer isn't approved: Tailscale would take either, and a grant for one board would cover the other (fleetIssues names them). Machines that aren't
 * SegAP's (the server, people's own devices) are left out.
 */
export function planMachines(claims: readonly Claim[], machines: readonly Machine[], pool: string | null, now: number, staleMs = STALE_MS,
  retired: ReadonlySet<string> = new Set()): MachinePlan {
  const plan: MachinePlan = { rows: [], renames: [], removals: [], approvals: [], migrations: [] };
  const byNode = new Map(claims.map((c) => [c.nodeId, c]));
  const taken = new Set(machines.map((m) => m.name));
  // one machine per name: when two claim the same one (an old identity still reported), the online one gets it
  const wanted = new Set<string>();
  const order = [...machines].sort((a, b) => Number(b.online) - Number(a.online));
  const winner = new Map<string, string>();
  for (const m of order) {
    const c = byNode.get(m.nodeId);
    if (c && m.tags.includes(SEGAP_NODE_TAG) && !winner.has(c.name)) winner.set(c.name, m.nodeId);
  }
  const poolC = pool ? normCidr(pool) : null;
  const own = (c: Claim, route: string) => !claims.some((o) => o.deviceId !== c.deviceId && o.boards?.includes(route));
  for (const m of machines) {
    const tagged = m.tags.includes(SEGAP_NODE_TAG);
    const c = byNode.get(m.nodeId);
    const segapName = m.name.startsWith("segap-") && !m.tags.includes("tag:segap-mgmt");
    if (!c && !tagged && !segapName) continue;
    const row: MachineRow = {
      nodeId: m.nodeId, name: m.name, expectedName: c && tagged ? c.name : null, deviceId: c?.deviceId ?? null,
      deviceName: c?.deviceName ?? null, network: c?.network ?? null, kind: c?.kind ?? null, online: m.online,
      lastSeen: m.lastSeen, owner: m.owner, tagged, status: "ok", unapproved: [],
    };
    if (c) {
      // only machines SegAP made (tagged) are renamed: a device's own Tailscale app or the router's own is the user's
      if (!tagged && c.kind === "network" && c.group && c.joinsTagged && m.online) {
        plan.migrations.push({ nodeId: m.nodeId, name: m.name, deviceId: c.deviceId, network: c.network, group: c.group });
      }
      if (tagged && m.name !== c.name) {
        row.status = "rename";
        // another machine has the name (an old node): rename once it's gone
        if (!taken.has(c.name) && winner.get(c.name) === m.nodeId && !wanted.has(c.name)) {
          wanted.add(c.name);
          plan.renames.push({ nodeId: m.nodeId, from: m.name, to: c.name });
        }
      }
      if (tagged && (poolC || c.boards?.length)) {
        const enabled = new Set(m.enabledRoutes.map((r) => normCidr(r) ?? r));
        row.unapproved = m.advertisedRoutes.map((r) => normCidr(r) ?? r)
          .filter((r) => ((poolC && cidrContains(poolC, r)) || (c.boards?.includes(r) && own(c, r))) && !enabled.has(r));
        if (row.unapproved.length) plan.approvals.push({ nodeId: m.nodeId, name: m.name, routes: [...new Set([...m.enabledRoutes, ...row.unapproved])] });
      }
    } else if (retired.has(m.nodeId)) {
      // SegAP replaced it itself (a phone's personal node moved to a tagged one): removed once it is offline
      row.status = m.online ? "waiting" : "stale";
      if (!m.online) plan.removals.push({ nodeId: m.nodeId, name: m.name });
    } else if (tagged) {
      const seen = m.lastSeen ? Date.parse(m.lastSeen) : NaN;
      const gone = !m.online && Number.isFinite(seen) && now - seen >= staleMs;
      row.status = gone ? "stale" : "waiting";
      if (gone) plan.removals.push({ nodeId: m.nodeId, name: m.name });
    } else {
      row.status = "legacy";
    }
    plan.rows.push(row);
  }
  // after removals, a rename waiting for a removed machine's name can go too
  const freed = new Set(plan.removals.map((r) => machines.find((m) => m.nodeId === r.nodeId)?.name));
  for (const row of plan.rows) {
    if (row.status === "rename" && row.expectedName && freed.has(row.expectedName) && winner.get(row.expectedName) === row.nodeId
      && !plan.renames.some((r) => r.nodeId === row.nodeId || r.to === row.expectedName)) {
      plan.renames.push({ nodeId: row.nodeId, from: row.name, to: row.expectedName });
    }
  }
  return plan;
}
