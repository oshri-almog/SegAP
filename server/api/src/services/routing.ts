/*
 * How the server reaches a unit (S18): directly, or through another unit's tunnel (HaLowRouter `caps.mgmt.tunnel`,
 * the HaLowRouter repository's docs/MGMT.md §12; PROTOCOL.md "Tunnels").
 *
 * Directly: the board on a phone's (or router's) USB by its serial, or a unit by its address through the phone that
 * lists it, when the phone routes that address ("Networks behind the RC32" in "Phone is the router" mode, with NAT off
 * on the RC32's HaLow LAN). The draft's cases the routed path cannot serve ("RC32 is the router", NAT on, units behind
 * a station's NAT, managing up the tree) go through a tunnel: the via unit, the board on one of the agent's USB links,
 * paired, reporting `caps.mgmt.tunnel`, opens the TCP connection to the unit from its own stack and splices the bytes.
 * The request inside stays the unit's own signed request, end to end.
 *
 * Choice per unit:
 * 1. the board on an agent's USB: directly (its serial);
 * 2. a unit the agent routes to: directly, unless the server last reached it through a tunnel (`relay_node_id`), which
 *    is kept while that tunnel works;
 * 3. else through a via unit that lists it (an ancestor of the unit in the clients tree), or, to manage up the tree,
 *    through a station of the unit whose uplink gateway it is (the destination is then that gateway's address);
 * 4. else directly anyway (the phone answers why not).
 * A direct call the agent could not open (forbidden: not routed; unavailable: no connection) is tried once more
 * through a tunnel when one exists, and the unit then stays on the tunnel. Leases (signed POST /api/mgmt/tunnel on
 * the via unit) are cached per (agent, via unit) until 30 s before they expire; a `token` refusal drops the lease and
 * the call is tried once more with a new one. Only signed calls go through a tunnel (the agents refuse anything else).
 */
import { CAP_NODE_SIGN, CAP_NODE_TUNNEL, inSubnet, subnetOf, type NodeHttpViaTarget } from "@segap/shared";
import type { AgentHub } from "../agents/hub.js";
import type { KeyRing } from "../crypto.js";
import { exec, many, one, type Queryable } from "../db.js";
import { HttpError } from "../http.js";
import { keyMismatch, mgmtCapsOf } from "./manage.js";
import { signedCall, type Route } from "./mgmt.js";
import { getNodeRow, nodeRoute, NODE_SELECT, type NodeRow } from "./nodes.js";

type Log = { warn(o: unknown, msg?: string): void; info?(o: unknown, msg?: string): void };
type J = Record<string, unknown>;

/** A lease is used until this long before it expires. */
const LEASE_MARGIN_S = 30;
/** The lease the server asks for. */
export const LEASE_TTL_S = 300;
/** How far up the clients tree a via unit is looked for. */
const MAX_DEPTH = 8;

export interface Lease {
  port: number;
  token: string;
  expiresAt: number;
  maxConns: number | null;
}

/** Leases by `<agent device id>|<via node id>`: one lease per opener (a new one replaces the old one on the via unit). */
const leases = new Map<string, Lease>();

export function forgetLeases(viaNodeId?: string) {
  if (!viaNodeId) leases.clear();
  else for (const k of [...leases.keys()]) if (k.endsWith(`|${viaNodeId}`)) leases.delete(k);
}

/** A route the server decided on: the agent and target, and the via unit when it goes through a tunnel. */
export interface ChosenRoute {
  route: Route;
  /** The via unit, when the route is a tunnel. */
  via: NodeRow | null;
  /** A tunnel the call may fall back to when the direct route fails (only for a direct route). */
  fallback: TunnelChoice | null;
}

export interface TunnelChoice {
  via: NodeRow;
  /** The destination's address as the via unit reaches it. */
  ip: string;
}

/** Whether [via] can open tunnels for the server now: its board on a connected agent's USB that relays signed calls and tunnels, paired, `caps.mgmt.tunnel`. */
export function canTunnel(hub: AgentHub, via: NodeRow): boolean {
  if (!via.via_serial || !via.via_device_id || !via.via_approved || !via.mgmt_key_enc || keyMismatch(via)) return false;
  const conn = hub.get(via.via_device_id);
  if (!conn || !conn.caps.includes(CAP_NODE_TUNNEL) || !conn.caps.includes(CAP_NODE_SIGN)) return false;
  return mgmtCapsOf(via)?.tunnel === true;
}

/**
 * The tunnel unit [n] can be reached through, or null: the nearest ancestor in the clients tree that can tunnel (the
 * destination is the unit's address as listed), else a station of the unit that can tunnel, whose uplink gateway the
 * unit is (the destination is that gateway's address, as the station reports it), else a station beside
 * it on the same access point, else a gateway of the unit's mesh.
 * [ip]: another address of the unit (a new one to prove).
 */
export async function tunnelFor(db: Queryable, hub: AgentHub, n: NodeRow, ip: string | null = n.ip): Promise<TunnelChoice | null> {
  if (!n.mgmt_key_enc) return null;
  let parentId = n.parent_id;
  const seen = new Set([n.id]);
  for (let depth = 0; parentId && depth < MAX_DEPTH && !seen.has(parentId); depth++) {
    seen.add(parentId);
    const p = await getNodeRow(db, parentId);
    if (!p) break;
    if (ip && canTunnel(hub, p)) return { via: p, ip };
    parentId = p.parent_id;
  }
  // managing up the tree: a station of [n] whose own uplink gateway is [n]
  const kids = await many<NodeRow>(db, `${NODE_SELECT} WHERE n.parent_id = $1 AND n.via_serial IS NOT NULL AND n.uplink_gw IS NOT NULL`, [n.id]);
  for (const k of kids) if (k.uplink_gw && canTunnel(hub, k)) return { via: k, ip: k.uplink_gw };
  // a station beside it, on the same access point: its clients tree has the unit too (an access point no agent has on USB)
  if (ip && n.parent_id) {
    const beside = await many<NodeRow>(db, `${NODE_SELECT} WHERE n.parent_id = $1 AND n.id <> $2 AND n.via_serial IS NOT NULL AND n.uplink_gw IS NOT NULL`, [n.parent_id, n.id]);
    for (const b of beside) if (inSubnet(ip, subnetOf(b.uplink_gw, "255.255.255.0")) && canTunnel(hub, b)) return { via: b, ip };
  }
  // a mesh point: any gateway of its mesh (one /24) reaches it, whichever one it uses
  if (ip) {
    const gws = await many<NodeRow>(db, `${NODE_SELECT} WHERE n.id <> $1 AND n.via_serial IS NOT NULL AND n.halow_mode IN ('mesh_gw', 'gate') AND n.ip IS NOT NULL`, [n.id]);
    for (const g of gws) if (inSubnet(ip, subnetOf(g.ip, "255.255.255.0")) && canTunnel(hub, g)) return { via: g, ip };
  }
  return null;
}

/** The agent's USB link to the board [serial], from its stored configuration (SegAP's config.json `usbLinks`), or null when not known. */
async function agentLink(db: Queryable, deviceId: string, serial: string | null): Promise<J | null | undefined> {
  const row = await one<{ config: J }>(db, "SELECT config FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1", [deviceId]);
  const links = row?.config?.["usbLinks"];
  if (!Array.isArray(links)) return undefined;
  const all = links.filter((l): l is J => !!l && typeof l === "object");
  if (serial) return all.find((l) => String(l["serial"] ?? "").toUpperCase() === serial.toUpperCase()) ?? null;
  return all.length === 1 ? all[0]! : null;
}

/**
 * Whether the agent [n] is reached through routes to the unit's address: the link of the board whose network lists it
 * is "Phone is the router" and the address is on the link or in its "Networks behind the RC32", and NAT is not on on
 * that board's HaLow LAN for it. Unknown (no stored configuration, no such link): true, as before tunnels.
 */
export async function routesDirectly(db: Queryable, n: NodeRow, board: NodeRow | null): Promise<boolean> {
  if (!n.via_device_id || !n.ip) return false;
  const link = await agentLink(db, n.via_device_id, board?.via_serial ?? null);
  if (link === undefined || link === null) return true;
  if (link["mode"] !== "PHONE_ROUTER") return false;
  const own = subnetOf(link["gateway"], prefixMask(link["prefix"]));
  const remote = Array.isArray(link["remoteSubnets"]) ? (link["remoteSubnets"] as unknown[]).map(String) : [];
  if (!(own && inSubnet(n.ip, own)) && !remote.some((c) => inSubnet(n.ip, c))) return false;
  if (board) {
    // NAT on the board's HaLow LAN rewrites the units' answers (HaLowRouter's NAPT): the phone's connection never opens
    const cfg = await one<{ config: J }>(db, "SELECT config FROM node_configs WHERE node_id = $1 ORDER BY id DESC LIMIT 1", [board.id]);
    const lan = (cfg?.config?.["halow"] as J | undefined)?.["lan"] as J | undefined;
    if (lan && lan["nat"] === true && inSubnet(n.ip, subnetOf(lan["ip"], lan["mask"]))) return false;
  }
  return true;
}

function prefixMask(p: unknown): string | null {
  const len = typeof p === "number" ? p : Number(p);
  if (!Number.isInteger(len) || len < 0 || len > 32) return null;
  const m = len === 0 ? 0 : (~0 << (32 - len)) >>> 0;
  return [24, 16, 8, 0].map((s) => (m >>> s) & 255).join(".");
}

/** The board on the USB of the agent [n] is reached through (the board whose network lists it), when there is one. */
async function listingBoard(db: Queryable, n: NodeRow): Promise<NodeRow | null> {
  if (!n.via_device_id) return null;
  const boards = await many<NodeRow>(db, `${NODE_SELECT} WHERE n.via_device_id = $1 AND n.via_serial IS NOT NULL`, [n.via_device_id]);
  if (boards.length <= 1) return boards[0] ?? null;
  // several boards on one agent: the one that is an ancestor of the unit
  let parentId = n.parent_id;
  for (let depth = 0; parentId && depth < MAX_DEPTH; depth++) {
    const hit = boards.find((b) => b.id === parentId);
    if (hit) return hit;
    parentId = (await one<{ parent_id: string | null }>(db, "SELECT parent_id FROM nodes WHERE id = $1", [parentId]))?.parent_id ?? null;
  }
  return null;
}

/**
 * The route for a signed call to [n] ([ChosenRoute]). [preferDirect]: ignore a remembered tunnel (a retry after the
 * tunnel failed). Throws 423 offline when neither a direct route nor a tunnel exists.
 */
export async function chooseRoute(db: Queryable, hub: AgentHub, n: NodeRow, opts: { preferDirect?: boolean } = {}): Promise<ChosenRoute> {
  const direct = nodeRoute(n);
  if (direct && "serial" in direct.target) return { route: direct, via: null, fallback: null };
  const tunnel = await tunnelFor(db, hub, n);
  if (!tunnel) {
    if (direct) return { route: direct, via: null, fallback: null };
    throw new HttpError(423, "offline", n.via_device_id ? "the phone this unit is seen through is not connected" : "no phone reaches this unit");
  }
  const remembered = !opts.preferDirect && n.relay_node_id === tunnel.via.id;
  if (direct && !remembered && (await routesDirectly(db, n, await listingBoard(db, n)))) {
    return { route: direct, via: null, fallback: tunnel };
  }
  return { route: { deviceId: tunnel.via.via_device_id!, target: { ip: tunnel.ip } }, via: tunnel.via, fallback: null };
}

/** The tunnel target for [choice]: a lease from the cache, or a new one (signed POST /api/mgmt/tunnel on the via unit). */
export async function tunnelTarget(db: Queryable, ring: KeyRing, hub: AgentHub, via: NodeRow, ip: string, log?: Log, minValidMs = 0): Promise<NodeHttpViaTarget> {
  const lease = await leaseFor(db, ring, hub, via, log, minValidMs);
  return { via: { serial: via.via_serial!, port: lease.port, token: lease.token }, ip, port: 80 };
}

/** The lease of (agent, [via]): the cached one while it has [minValidMs] (and the margin) left, else a new one. */
async function leaseFor(db: Queryable, ring: KeyRing, hub: AgentHub, via: NodeRow, log?: Log, minValidMs = 0): Promise<Lease> {
  const key = `${via.via_device_id}|${via.id}`;
  const cached = leases.get(key);
  if (cached && cached.expiresAt - Math.max(LEASE_MARGIN_S * 1000, minValidMs) > Date.now()) return cached;
  leases.delete(key);
  const r = await signedCall(db, ring, hub, via, { method: "POST", path: "/api/mgmt/tunnel", body: JSON.stringify({ ttl_s: LEASE_TTL_S }), timeoutMs: 10_000 }, log);
  const j = (r.json && typeof r.json === "object" ? r.json : {}) as J;
  const port = typeof j["port"] === "number" ? j["port"] : NaN;
  const token = typeof j["token"] === "string" ? j["token"] : "";
  if (r.status === 503) throw new HttpError(503, "node_unreachable", `${via.name ?? via.hostname} can't open a tunnel now (busy or low on memory): try again in a moment`);
  if (r.status >= 300 || j["ok"] !== true || !Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{32}$/.test(token)) {
    throw new HttpError(502, "device_error", `${via.name ?? via.hostname} refused a tunnel (it answered ${r.status})`);
  }
  const ttl = typeof j["expires_s"] === "number" ? j["expires_s"] : typeof j["ttl_s"] === "number" ? j["ttl_s"] : LEASE_TTL_S;
  const lease: Lease = { port, token, expiresAt: Date.now() + ttl * 1000, maxConns: typeof j["max_conns"] === "number" ? j["max_conns"] : null };
  leases.set(key, lease);
  return lease;
}

/** Drops the lease of (agent, via) after a `token` refusal. */
export function dropLease(via: NodeRow) {
  leases.delete(`${via.via_device_id}|${via.id}`);
}

/** Records which via unit the server reached [nodeId] through (null: directly). */
export async function recordRelay(db: Queryable, nodeId: string, viaId: string | null): Promise<void> {
  await exec(db,
    `UPDATE nodes SET relay_node_id = $2, relay_at = CASE WHEN $2::uuid IS NULL THEN NULL ELSE now() END
      WHERE id = $1 AND relay_node_id IS DISTINCT FROM $2::uuid`, [nodeId, viaId]);
}

/** The via unit's tunnel refusal code of a failed `node.http` (`details.tunnel`), or null. */
export function tunnelRefusal(e: unknown): string | null {
  if (!(e instanceof HttpError)) return null;
  const d = e.details as { details?: { tunnel?: unknown } } | undefined;
  const code = d?.details?.tunnel;
  return typeof code === "string" ? code : null;
}

/** Whether a failed direct call was refused or never opened by the agent (nothing reached the unit): forbidden, unavailable. */
export function notOpened(e: unknown): boolean {
  if (!(e instanceof HttpError)) return false;
  const agentCode = (e.details as { agentCode?: string } | undefined)?.agentCode;
  return agentCode === "forbidden" || agentCode === "unavailable";
}
