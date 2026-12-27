/*
 * The HaLow mesh planner (CONFIG-SETS.md section 2; the firmware's rules: HaLowRouter firmware/README.md "Mesh with
 * several gateways"). From a mesh's document, what the server knows of its members' units and their stored
 * configurations: what each member gets by key path (gateway numbers, the gateways' .k router addresses and DHCP
 * pools, the points' gateway choice, the peers), what changes from its stored configuration, the guard rules the
 * change hits, the problems (nothing is applied while there is one) and the warnings. Pure: the server plans and
 * applies with it, the UI previews with it.
 */
import { SECRET_MASK } from "../api.js";
import { guardHits, type GuardHit } from "../hlr/guard.js";
import { canonText, getPath, setPath } from "../hlr/partial.js";
import { regionChannels } from "../hlr/schema.js";
import {
  MESH_MAX_GATEWAYS, MESH_MAX_PEERS, MESH_POINTS_PER_GATEWAY, meshGatewayPool, type MeshDoc, type MeshMember, type MeshPlan, type MeshPlanUnit,
} from "../meshes.js";

type J = Record<string, unknown>;

/** What the planner knows of a member's unit. */
export interface MeshPlanNode {
  nodeId: string;
  name: string;
  /** `sys.board` ("rc32", "xiao"), null when not known yet. */
  board: string | null;
  /** `sys.halow_backend` ("heltec", "morse"), null when not known. */
  backend: string | null;
  /** `sys.caps.mesh_gw_max` (0: the build has no mesh), null when not reported. */
  meshGwMax: number | null;
  /** Its HaLow MAC (what other members list as a peer), null when not known. */
  halowMac: string | null;
  /** The mesh it is a member of, when that is another mesh. */
  otherMesh: { id: string; name: string } | null;
}

export const MESH_NETMASK = "255.255.255.0";
export const MESH_DEFAULT_PRIO = 5;
export const MESH_DEFAULT_FAILBACK_S = 60;
export const MESH_DEFAULT_FAIL_S = 40;

const OCTET = "(25[0-5]|2[0-4]\\d|1?\\d?\\d)";
const SUBNET24_RE = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.0/24$`);

/** Whether [subnet] is a private /24 ("a.b.c.0/24" in 10/8, 172.16/12 or 192.168/16). */
export function privateSubnet24(subnet: string): boolean {
  if (!SUBNET24_RE.test(subnet)) return false;
  const [a, b] = subnet.split(".").map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const ipNum = (ip: string) => ip.split(".").reduce((n, p) => n * 256 + Number(p), 0);
/** Whether the /24 [net] overlaps the network of [ip] with [mask] (the shorter prefix wins, as in the firmware). */
function sameNet(net: string, ip: string, mask: string): boolean {
  const m = (ipNum(mask) & ipNum("255.255.255.0")) >>> 0;
  return ((ipNum(net) & m) >>> 0) === ((ipNum(ip) & m) >>> 0);
}

/** The networks a unit serves itself beside HaLow (those switched on): the firmware refuses a HaLow network that overlaps one. */
function ownLans(cfg: J | null): { label: string; ip: string; mask: string }[] {
  const out: { label: string; ip: string; mask: string }[] = [];
  for (const [key, label, modes] of [["wifi", "Wi-Fi access point's network", ["ap", "apsta"]], ["eth", "Ethernet network", ["lan"]], ["usb", "USB network", ["lan"]]] as const) {
    const s = cfg?.[key] as J | undefined;
    const lan = s?.["lan"] as J | undefined;
    if (!(modes as readonly string[]).includes(String(s?.["mode"]))) continue;
    const ip = String(lan?.["ip"] ?? ""), mask = String(lan?.["mask"] ?? "255.255.255.0");
    if (/^\d+(\.\d+){3}$/.test(ip) && /^\d+(\.\d+){3}$/.test(mask)) out.push({ label, ip, mask });
  }
  return out;
}

/** "a.b.c" of the mesh's subnet "a.b.c.0/24". */
const prefixOf = (subnet: string) => subnet.split("/")[0]!.split(".").slice(0, 3).join(".");

/**
 * Key paths a mesh owns on its members (a config set does not set them there, CONFIG-SETS.md 1.5): the HaLow network's
 * keys, the HaLow LAN, the mesh's keys, `halow.fail_s`, the DNS proxy, and `halow.tx_power_dbm` when the mesh sets it.
 */
export function meshOwnsPath(path: string, doc: Pick<MeshDoc, "txPower"> | null): boolean {
  if (/^halow\.(mode|region|channel|bw|ssid|pass|open|fail_s)$/.test(path)) return true;
  if (/^halow\.lan(\.|$)/.test(path) || /^halow\.mesh_/.test(path) || path === "sys.dns_proxy") return true;
  return path === "halow.tx_power_dbm" && doc?.txPower !== undefined;
}

/** A unit's `halow.mesh_peers` as the firmware keeps it: 4 entries, upper case, "" for none. */
export function normPeers(v: unknown): string[] {
  const list = Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x.toUpperCase() : "")) : [];
  return [0, 1, 2, 3].map((i) => list[i] ?? "");
}

/**
 * The gateway numbers of [members] by member index: a gateway's own number when it gives one (the first gateway that
 * gives a number keeps it), else the lowest free one in member order; null when none is left (more than 4 gateways).
 */
export function meshGatewayNumbers(members: readonly MeshMember[]): Map<number, number | null> {
  const out = new Map<number, number | null>();
  const taken = new Set<number>();
  members.forEach((m, i) => {
    if (m.role === "gateway" && m.gw !== undefined && !taken.has(m.gw)) {
      out.set(i, m.gw);
      taken.add(m.gw);
    }
  });
  members.forEach((m, i) => {
    if (m.role !== "gateway" || out.has(i)) return;
    // a number given twice: the second gateway gets a free one too (and the duplicate is a problem)
    let k: number | null = null;
    for (let n = 1; n <= MESH_MAX_GATEWAYS; n++) {
      if (!taken.has(n)) {
        k = n;
        break;
      }
    }
    if (k !== null) taken.add(k);
    out.set(i, k);
  });
  return out;
}

/**
 * What member [m] gets, by key path (secrets in clear): its gateway number [gw] (gateways), and [peerMacs], the HaLow
 * MACs of its peers (with `restrictPeers`; else none: any unit with the mesh's ID and password peers).
 */
export function meshMemberTarget(doc: MeshDoc, m: MeshMember, gw: number | null, peerMacs: readonly string[]): J {
  const t: J = {
    "halow.mode": m.role === "gateway" ? "mesh_gw" : "mesh_point",
    "halow.region": doc.region,
    "halow.channel": doc.channel,
    "halow.bw": doc.bw,
    "halow.ssid": doc.ssid,
  };
  if (doc.open) {
    t["halow.open"] = true;
    t["halow.pass"] = "";
  } else {
    t["halow.pass"] = doc.pass ?? "";
    t["halow.open"] = false;
  }
  if (doc.txPower !== undefined) t["halow.tx_power_dbm"] = doc.txPower;
  t["halow.mesh_peers"] = normPeers(doc.restrictPeers ? peerMacs.slice(0, MESH_MAX_PEERS) : []);
  const net = prefixOf(doc.subnet);
  if (m.role === "gateway") {
    if (gw !== null) {
      const [lo, hi] = meshGatewayPool(gw);
      t["halow.mesh_gw_id"] = gw;
      t["halow.lan.ip"] = `${net}.${gw}`;
      t["halow.lan.mask"] = MESH_NETMASK;
      t["halow.lan.dhcp"] = true;
      t["halow.lan.dhcp_start"] = `${net}.${lo}`;
      t["halow.lan.dhcp_end"] = `${net}.${hi}`;
      t["halow.lan.nat"] = true;
    }
    t["halow.mesh_prio"] = m.prio ?? MESH_DEFAULT_PRIO;
    t["sys.dns_proxy"] = true;
  } else {
    const select = m.select ?? "auto";
    t["halow.mesh_select"] = select;
    t["halow.mesh_failback_s"] = m.failbackS ?? MESH_DEFAULT_FAILBACK_S;
    t["halow.fail_s"] = m.failS ?? MESH_DEFAULT_FAIL_S;
    // a point that follows the gateways needs the DNS proxy (the firmware refuses another choice without it)
    if (select !== "off") t["sys.dns_proxy"] = true;
  }
  return t;
}

/** [base] (a unit's configuration) with the key paths of [target] set; `halow.pass` from [pass] when given. */
export function withMeshTarget(base: J, target: J, pass?: string | null): J {
  const out = structuredClone(base);
  for (const [p, v] of Object.entries(target)) setPath(out, p, p === "halow.pass" && pass !== undefined && pass !== null ? pass : structuredClone(v));
  return out;
}

const same = (path: string, a: unknown, b: unknown) =>
  path === "halow.mesh_peers" ? canonText(normPeers(a)) === canonText(normPeers(b)) : canonText(a) === canonText(b);

/** The key paths of [target] whose value differs in [cfg] (sorted). */
export function meshChanges(cfg: J | null, target: J): string[] {
  return Object.keys(target).filter((p) => !cfg || !same(p, getPath(cfg, p), target[p])).sort();
}

/** Why the unit of [n] cannot be a mesh member, or null (RC32 on the Heltec backend only). */
export function meshIneligible(n: MeshPlanNode): string | null {
  const board = (n.board ?? "").toLowerCase();
  const backend = (n.backend ?? "").toLowerCase();
  if (board === "xiao") return "a XIAO (Morse backend) has no mesh";
  if (backend === "morse") return "its HaLow backend is Morse, which has no mesh";
  if (n.meshGwMax === 0) return "its firmware has no mesh (sys.caps.mesh_gw_max 0)";
  if (!board) return "its board is not known yet: only RC32 units on the Heltec backend can mesh";
  if (board !== "rc32") return `its board is ${n.board}: only RC32 units on the Heltec backend can mesh`;
  return null;
}

/**
 * The plan of [doc] (its password in clear, or null when open) over [nodes] (what the server knows of the members'
 * units) and [configs] (each unit's stored configuration, secrets in clear; null or absent: not known). The units'
 * targets are given with the password masked.
 */
export function planMesh(doc: MeshDoc, nodes: readonly MeshPlanNode[], configs: Readonly<Record<string, J | null | undefined>>): MeshPlan {
  const problems: string[] = [];
  const warnings: string[] = [];
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const name = (id: string) => byId.get(id)?.name ?? id;
  const members = doc.members;
  // the mesh itself
  const gateways = members.filter((m) => m.role === "gateway");
  const points = members.filter((m) => m.role === "point");
  if (!gateways.length) problems.push("the mesh has no gateway: at least one member must be a gateway");
  if (gateways.length > MESH_MAX_GATEWAYS) problems.push(`${gateways.length} gateways: at most ${MESH_MAX_GATEWAYS} (the firmware's limit)`);
  const seen = new Map<string, number>();
  for (const m of members) seen.set(m.nodeId, (seen.get(m.nodeId) ?? 0) + 1);
  for (const [id, k] of seen) if (k > 1) problems.push(`${name(id)} is listed ${k} times`);
  const given = new Map<number, string[]>();
  for (const m of gateways) if (m.gw !== undefined) given.set(m.gw, [...(given.get(m.gw) ?? []), name(m.nodeId)]);
  for (const [k, who] of given) if (who.length > 1) problems.push(`gateway number ${k} is given to ${who.join(" and ")}: each gateway needs its own`);
  const table = regionChannels(doc.region);
  if (!table) problems.push(`region ${doc.region} is not in the regulatory table`);
  else if (!table.some((c) => c.ch === doc.channel && c.bw === doc.bw)) problems.push(`channel ${doc.channel} at ${doc.bw} MHz is not in region ${doc.region}'s table`);
  if (!privateSubnet24(doc.subnet)) problems.push(`the mesh's subnet ${doc.subnet} is not a private /24 (10.x.x.0, 172.16-31.x.0 or 192.168.x.0)`);
  if (!doc.open && !doc.pass) problems.push("a closed mesh needs a password");
  if (doc.open) warnings.push("an open mesh: any unit in range with its mesh ID can join it");
  if (gateways.length && points.length > MESH_POINTS_PER_GATEWAY * gateways.length) {
    warnings.push(`${points.length} points on ${gateways.length} gateway(s): the firmware lists ${MESH_POINTS_PER_GATEWAY} points per gateway (about 16 live leases each)`);
  }
  // the gateways' numbers, and what the points prefer
  const numbers = meshGatewayNumbers(members);
  const assigned = new Set([...numbers.values()].filter((k): k is number => k !== null));
  // peers (restrictPeers): each member's list, by node id
  const memberIds = new Set(members.map((m) => m.nodeId));
  const peersOf = new Map(members.map((m) => [m.nodeId, doc.restrictPeers ? [...new Set(m.peers ?? [])] : []]));
  const units: MeshPlanUnit[] = members.map((m, i) => {
    const n = byId.get(m.nodeId);
    const ps: string[] = [];
    const ws: string[] = [];
    const gw = m.role === "gateway" ? numbers.get(i) ?? null : null;
    if (!n) ps.push("no such unit");
    else {
      const why = meshIneligible(n);
      if (why) ps.push(why);
      if (n.otherMesh) ps.push(`already a member of mesh ${n.otherMesh.name}`);
    }
    if (m.role === "gateway") {
      if (gw === null) ps.push(`no gateway number left (at most ${MESH_MAX_GATEWAYS} gateways)`);
      if (m.select !== undefined || m.failbackS !== undefined || m.failS !== undefined) ws.push("the gateway choice, failback and silent-gateway time are a point's settings: not used on a gateway");
    } else {
      if (m.gw !== undefined || m.prio !== undefined) ws.push("the gateway number and priority are a gateway's settings: not used on a point");
      const sel = m.select ?? "auto";
      if (/^[1-4]$/.test(sel) && !assigned.has(Number(sel))) ps.push(`prefers gateway ${sel}, which the mesh does not have`);
    }
    // peers
    const listed = m.peers ?? [];
    const peerMacs: string[] = [];
    if (doc.restrictPeers) {
      if (listed.length > MESH_MAX_PEERS) ps.push(`${listed.length} peers: at most ${MESH_MAX_PEERS}`);
      if (!listed.length) ps.push("restricted peers: list at least one peer (an empty list lets it peer with any unit)");
      for (const p of new Set(listed)) {
        if (p === m.nodeId) ps.push("lists itself as a peer");
        else if (!memberIds.has(p)) ps.push(`peer ${name(p)} is not a member of the mesh`);
        else {
          const mac = byId.get(p)?.halowMac ?? null;
          if (!mac) ps.push(`${name(p)}'s HaLow MAC is not known yet (a peer is listed by it)`);
          else peerMacs.push(mac.toUpperCase());
          if (!(peersOf.get(p) ?? []).includes(m.nodeId)) ws.push(`lists ${name(p)} as a peer, but ${name(p)} does not list it: they do not peer`);
        }
      }
    } else if (listed.length) {
      ws.push("peers are listed but the mesh does not restrict peers: it peers with any unit with the mesh's ID and password");
    }
    // what it gets, and what changes
    const target = meshMemberTarget(doc, m, gw, peerMacs);
    const cfg = configs[m.nodeId] ?? null;
    if (!cfg) ws.push("its configuration is not known yet: every key counts as a change");
    const changes = meshChanges(cfg, target);
    for (const own of ownLans(cfg)) {
      if (sameNet(`${prefixOf(doc.subnet)}.0`, own.ip, own.mask)) ps.push(`its ${own.label} (${own.ip}) is in the mesh's subnet ${doc.subnet}: give one of them another`);
    }
    const net = prefixOf(doc.subnet);
    const pool = gw !== null ? meshGatewayPool(gw) : null;
    const shown = { ...target };
    if (typeof shown["halow.pass"] === "string" && shown["halow.pass"] !== "") shown["halow.pass"] = SECRET_MASK;
    return {
      nodeId: m.nodeId, name: name(m.nodeId), role: m.role, gw, ip: gw !== null ? `${net}.${gw}` : null,
      pool: pool ? [`${net}.${pool[0]}`, `${net}.${pool[1]}`] : null, target: shown, changes, problems: ps, warnings: ws,
    };
  });
  // with restricted peers: a point with no chain of peers to a gateway
  if (doc.restrictPeers && gateways.length) {
    const linked = (a: string, b: string) => (peersOf.get(a) ?? []).includes(b) && (peersOf.get(b) ?? []).includes(a);
    const reach = new Set(gateways.map((g) => g.nodeId));
    for (let changed = true; changed;) {
      changed = false;
      for (const m of members) {
        if (reach.has(m.nodeId)) continue;
        if ([...reach].some((r) => linked(m.nodeId, r))) {
          reach.add(m.nodeId);
          changed = true;
        }
      }
    }
    for (const u of units) if (u.role === "point" && !reach.has(u.nodeId)) u.warnings.push("no chain of peers that list each other leads to a gateway");
  }
  // the guard rules the changes hit (the apply needs each acknowledged)
  const guard = new Map<string, GuardHit>();
  members.forEach((m, i) => {
    const u = units[i]!;
    if (!u.changes.length) return;
    const before = configs[m.nodeId] ?? {};
    const after = withMeshTarget(before, meshMemberTarget(doc, m, u.gw, []));
    for (const h of guardHits(u.changes, { board: byId.get(m.nodeId)?.board ?? null, before, after })) {
      const g = guard.get(h.rule);
      guard.set(h.rule, g ? { ...g, paths: [...new Set([...g.paths, ...h.paths])].sort() } : { ...h, paths: [...h.paths] });
    }
  });
  return {
    ok: !problems.length && units.every((u) => !u.problems.length),
    problems, warnings, units, guard: [...guard.values()],
  };
}
