/*
 * HaLow meshes (CONFIG-SETS.md section 2): the mesh editor's pure helpers. The draft is the API's own document
 * (`MeshDocInput`): the password is a value, the mask (keep the stored one), `{ generate: true }` or null with `open`.
 * The server's planner decides (POST /meshes/:id/plan); these checks only catch mistakes while typing, with the
 * firmware's rules (1-4 gateways, numbers 1-4, pools .100+25(k-1)…, 4 peers, the region's channel table).
 */
import {
  MESH_MAX_GATEWAYS,
  MESH_MAX_PEERS,
  MESH_POINTS_PER_GATEWAY,
  SECRET_MASK,
  meshGatewayPool,
  regionChannels,
  type MeshDoc,
  type MeshDocInput,
  type MeshMember,
  type MeshStatus,
  type NodeSummary,
} from "@segap/shared";

export type MeshDraft = MeshDocInput;
export type PassMode = "keep" | "generate" | "set" | "open";

/** How the draft's password reads in the form. */
export function passModeOf(d: Pick<MeshDraft, "pass" | "open">): PassMode {
  if (d.open || d.pass === null) return "open";
  if (d.pass === SECRET_MASK) return "keep";
  if (typeof d.pass === "object") return "generate";
  return "set";
}

/** The draft with the password chosen in the form. */
export function withPassMode(d: MeshDraft, mode: PassMode, typed = ""): MeshDraft {
  switch (mode) {
    case "open":
      return { ...d, open: true, pass: null };
    case "keep":
      return { ...d, open: false, pass: SECRET_MASK };
    case "generate":
      return { ...d, open: false, pass: { generate: true } };
    case "set":
      return { ...d, open: false, pass: typed };
  }
}

/** The region's channels as select groups ("1 MHz", "2 MHz"…), values "ch:bw". */
export function meshChannelOptions(region: string): { group: string; items: { value: string; label: string }[] }[] {
  const list = regionChannels(region) ?? [];
  const bws = [...new Set(list.map((c) => c.bw))].sort((a, b) => a - b);
  return bws.map((bw) => ({
    group: `${bw} MHz`,
    items: list.filter((c) => c.bw === bw).map((c) => ({ value: `${c.ch}:${bw}`, label: `Channel ${c.ch}, ${bw} MHz` })),
  }));
}

/** Whether the region's table has [channel] at [bw]. */
export function channelInRegion(region: string, channel: number, bw: number): boolean {
  return (regionChannels(region) ?? []).some((c) => c.ch === channel && c.bw === bw);
}

/** The region's first channel at the widest width up to [bw] (when the region changes). */
export function firstChannel(region: string, bw = 2): { channel: number; bw: 1 | 2 | 4 | 8 } {
  const list = regionChannels(region) ?? [];
  const at = (w: number) => list.find((c) => c.bw === w);
  const pick = at(bw) ?? at(2) ?? at(1) ?? list[0];
  return { channel: pick?.ch ?? 1, bw: (pick?.bw ?? 1) as 1 | 2 | 4 | 8 };
}

/** The /24's first three octets ("192.168.160"), or null. */
export function subnetBase(subnet: string): string | null {
  const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.0\/24$/.exec(subnet.trim());
  return m ? m[1]! : null;
}

/** Whether [subnet] is a private /24 written as its network address. */
export function privateSubnet24(subnet: string): boolean {
  const base = subnetBase(subnet);
  if (!base) return false;
  const [a, b, c] = base.split(".").map(Number) as [number, number, number];
  if ([a, b, c].some((x) => x > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Gateway k's router address in the mesh's /24. */
export function gatewayIp(subnet: string, k: number): string | null {
  const base = subnetBase(subnet);
  return base ? `${base}.${k}` : null;
}

/** Gateway k's DHCP pool: .100+25(k-1) to .124+25(k-1). */
export function gatewayPoolText(subnet: string, k: number): string | null {
  const base = subnetBase(subnet);
  if (!base) return null;
  const [a, b] = meshGatewayPool(k);
  return `${base}.${a} – ${base}.${b}`;
}

/** The numbers the gateways get: their own, else the lowest free one in order (the planner's rule). */
export function gatewayNumbers(members: readonly MeshMember[]): Map<string, number> {
  const out = new Map<string, number>();
  const used = new Set(members.filter((m) => m.role === "gateway" && m.gw).map((m) => m.gw!));
  for (const m of members) {
    if (m.role !== "gateway") continue;
    if (m.gw) {
      out.set(m.nodeId, m.gw);
      continue;
    }
    let k = 1;
    while (used.has(k)) k++;
    used.add(k);
    out.set(m.nodeId, k);
  }
  return out;
}

/** The lowest gateway number 1-4 no gateway has, or null when all four are taken. */
export function nextGatewayNumber(members: readonly MeshMember[]): number | null {
  const used = new Set(gatewayNumbers(members).values());
  for (let k = 1; k <= MESH_MAX_GATEWAYS; k++) if (!used.has(k)) return k;
  return null;
}

/** Why unit [n] can't be a member of this mesh, or null. [otherMesh]: the mesh it is in already (another one). */
export function meshJoinProblem(n: Pick<NodeSummary, "board" | "backend">, otherMesh: string | null): string | null {
  const board = (n.board ?? "").toLowerCase();
  if (board !== "rc32") return board === "xiao" ? "the XIAO (Morse) has no mesh: only RC32 units can mesh" : "only RC32 units can mesh";
  if (n.backend && n.backend.toLowerCase() !== "heltec") return "its HaLow build has no mesh (Heltec backend only)";
  if (otherMesh) return `already in mesh "${otherMesh}"`;
  return null;
}

/** A new member: a gateway takes the next number, a point chooses its gateway automatically. */
export function newMember(nodeId: string, role: "gateway" | "point", members: readonly MeshMember[]): MeshMember {
  if (role === "gateway") return { nodeId, role, gw: nextGatewayNumber(members) ?? undefined, prio: 5 };
  return { nodeId, role, select: "auto", failbackS: 60, failS: 40 };
}

/** The member switched to [role] (its role-only fields reset). */
export function withRole(m: MeshMember, role: "gateway" | "point", members: readonly MeshMember[]): MeshMember {
  if (m.role === role) return m;
  return { ...newMember(m.nodeId, role, members.filter((x) => x.nodeId !== m.nodeId)), peers: m.peers };
}

/** What is wrong with the draft while typing (the planner says the rest). */
export function meshDraftProblems(d: MeshDraft): string[] {
  const out: string[] = [];
  const gws = d.members.filter((m) => m.role === "gateway");
  if (d.members.length > 0 && gws.length === 0) out.push("A mesh needs a gateway: make one member a gateway.");
  if (gws.length > MESH_MAX_GATEWAYS) out.push(`At most ${MESH_MAX_GATEWAYS} gateways.`);
  const nums = gws.map((m) => m.gw).filter((x): x is number => !!x);
  const dup = nums.filter((x, i) => nums.indexOf(x) !== i);
  if (dup.length) out.push(`Two gateways have number ${dup[0]}.`);
  const have = new Set(gatewayNumbers(d.members).values());
  for (const m of d.members) {
    if (m.role === "point" && m.select && /^[1-4]$/.test(m.select) && !have.has(Number(m.select))) {
      out.push(`A point prefers gateway ${m.select}, which no gateway has.`);
    }
    if ((m.peers?.length ?? 0) > MESH_MAX_PEERS) out.push(`At most ${MESH_MAX_PEERS} peers per member.`);
  }
  if (!channelInRegion(d.region, d.channel, d.bw)) out.push(`Channel ${d.channel} at ${d.bw} MHz is not in region ${d.region}'s table.`);
  if (!privateSubnet24(d.subnet)) out.push("The subnet must be a private /24, such as 192.168.160.0/24.");
  if (!d.ssid.trim()) out.push("Give the mesh an ID.");
  if (!d.open && typeof d.pass === "string" && d.pass !== SECRET_MASK && !/^[\x20-\x7e]{8,63}$/.test(d.pass)) {
    out.push("The password needs 8-63 plain characters.");
  }
  return out;
}

/** Warnings: more points than the gateways list (8 each). */
export function meshDraftWarnings(d: MeshDraft): string[] {
  const gws = d.members.filter((m) => m.role === "gateway").length;
  const points = d.members.length - gws;
  if (gws > 0 && points > gws * MESH_POINTS_PER_GATEWAY) {
    return [`${points} points on ${gws} gateway${gws === 1 ? "" : "s"}: the firmware lists ${MESH_POINTS_PER_GATEWAY} points per gateway (about 16 leases).`];
  }
  return [];
}

/** The mesh's document (from the server, password masked) as a draft. */
export function meshDocToDraft(doc: MeshDoc): MeshDraft {
  return structuredClone({ ...doc, pass: doc.open ? null : doc.pass === null ? null : SECRET_MASK }) as MeshDraft;
}

/** The draft as the API takes it (unset optional fields left out, peers only with restrictPeers). */
export function meshDraftToDoc(d: MeshDraft): MeshDocInput {
  const members = d.members.map((m) => {
    const out: MeshMember = { nodeId: m.nodeId, role: m.role };
    if (m.role === "gateway") {
      if (m.gw) out.gw = m.gw;
      if (m.prio !== undefined) out.prio = m.prio;
    } else {
      if (m.select) out.select = m.select;
      if (m.failbackS !== undefined) out.failbackS = m.failbackS;
      if (m.failS !== undefined) out.failS = m.failS;
    }
    if (d.restrictPeers && m.peers?.length) out.peers = m.peers;
    return out;
  });
  const doc: MeshDocInput = { region: d.region, channel: d.channel, bw: d.bw, ssid: d.ssid.trim(), pass: d.open ? null : d.pass, open: d.open, subnet: d.subnet.trim(), restrictPeers: d.restrictPeers, members };
  if (d.txPower !== undefined) doc.txPower = d.txPower;
  return doc;
}

/** A new mesh's document: a free 10.60.N.0/24, region US 2 MHz, a password the server makes. */
export function defaultMeshDoc(takenSubnets: readonly string[] = []): MeshDraft {
  let n = 0;
  while (takenSubnets.includes(`10.60.${n}.0/24`) && n < 255) n++;
  return { region: "US", channel: 30, bw: 2, ssid: "", pass: { generate: true }, open: false, subnet: `10.60.${n}.0/24`, restrictPeers: false, members: [] };
}

export const MESH_STATUS_LABELS: Record<MeshStatus, string> = {
  never: "never applied",
  applied: "applied",
  changed: "changed, not applied",
  applying: "applying",
  failed: "failed",
  drift: "changed on the units",
};

export const MESH_STATUS_COLORS: Record<MeshStatus, string> = {
  never: "gray",
  applied: "teal",
  changed: "yellow",
  applying: "blue",
  failed: "red",
  drift: "orange",
};

export const SELECT_LABELS: Record<string, string> = {
  auto: "Automatic",
  "1": "Prefer gateway 1",
  "2": "Prefer gateway 2",
  "3": "Prefer gateway 3",
  "4": "Prefer gateway 4",
  off: "Off (the DHCP lease's gateway)",
};

/** The mode a unit reports, in words. */
export function reportedModeText(mode: string | null): string {
  if (mode === "mesh_gw") return "gateway";
  if (mode === "mesh_point") return "point";
  if (!mode) return "not reported";
  return mode;
}
