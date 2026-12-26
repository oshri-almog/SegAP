/*
 * HaLow meshes (CONFIG-SETS.md section 2): an 802.11s mesh of RC32 units (Heltec backend) planned by the server
 * (gateway numbers, addresses, DHCP pools, peers, the firmware's rules in firmware/README.md "Mesh with several
 * gateways") and applied as one coordinated job (kind `mesh`). The API's bodies and answers; the planner is
 * meshes/plan.ts.
 */
import { z } from "zod";
import { SECRET_MASK } from "./api.js";
import { CONFIRM_S_MAX, CONFIRM_S_MIN, GUARD_RULES, type GuardHit } from "./hlr/guard.js";
import { HALOW_REGIONS } from "./hlr/schema.js";

/** At most 4 gateways on one mesh (the firmware's limit). */
export const MESH_MAX_GATEWAYS = 4;
/** The firmware lists 8 points per gateway (about 16 live leases). */
export const MESH_POINTS_PER_GATEWAY = 8;
export const MESH_MAX_MEMBERS = 32;
export const MESH_MAX_PEERS = 4;
/** Gateway k: router IP .k, DHCP pool .100+25(k-1) to .124+25(k-1). */
export const meshGatewayPool = (k: number): [number, number] => [100 + 25 * (k - 1), 124 + 25 * (k - 1)];

export const MESH_ROLES = ["gateway", "point"] as const;
export type MeshRole = (typeof MESH_ROLES)[number];
export const MESH_SELECT = ["auto", "1", "2", "3", "4", "off"] as const;
export type MeshSelect = (typeof MESH_SELECT)[number];
export const MESH_TX_POWERS = [0, 27, 24, 20, 15, 10, 5, 1] as const;

const subnet24 = z.string().regex(/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){2}\.0\/24$/, "a /24 such as 192.168.150.0/24");

export const meshMemberSchema = z.object({
  nodeId: z.string().uuid(),
  role: z.enum(MESH_ROLES),
  /** Gateway: its number 1-4 (absent: the planner gives the lowest free one). */
  gw: z.number().int().min(1).max(MESH_MAX_GATEWAYS).optional(),
  /** Gateway: 1-9, points prefer the lowest (default 5). */
  prio: z.number().int().min(1).max(9).optional(),
  /** Point: automatic (default), prefer gateway 1-4, or off (the DHCP lease's gateway). */
  select: z.enum(MESH_SELECT).optional(),
  /** Point: move back to a better gateway after it has had internet this long (default 60; 0 = stay). */
  failbackS: z.number().int().min(0).max(3600).optional(),
  /** Point: leave a silent gateway after (default 40). */
  failS: z.number().int().min(20).max(600).optional(),
  /** With `restrictPeers`: the members it may peer with (at most 4). */
  peers: z.array(z.string().uuid()).max(MESH_MAX_PEERS).optional(),
}).strict();
export type MeshMember = z.infer<typeof meshMemberSchema>;

export const meshDocSchema = z.object({
  region: z.enum(HALOW_REGIONS as [string, ...string[]]),
  channel: z.number().int().min(1).max(51),
  bw: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8)]),
  /** The mesh ID (halow.ssid on every member). */
  ssid: z.string().min(1).max(32).refine((s) => new TextEncoder().encode(s).length <= 32, "at most 32 bytes (letters outside English take 2 to 4 each)"),
  /** WPA3-SAE password, the mask (keep the stored one), `{ generate: true }`, or null with `open`. */
  pass: z.union([z.string().regex(/^[\x20-\x7e]{8,63}$/, "8-63 printable characters"), z.literal(SECRET_MASK), z.object({ generate: z.literal(true) }).strict()]).nullable(),
  open: z.boolean(),
  /** The mesh's /24: gateway k is .k, its pool .100+25(k-1) to .124+25(k-1). */
  subnet: subnet24,
  /** halow.tx_power_dbm on every member (0 = regulatory maximum); absent: each unit's own. */
  txPower: z.number().int().refine((v) => (MESH_TX_POWERS as readonly number[]).includes(v), "0, 27, 24, 20, 15, 10, 5 or 1 dBm").optional(),
  /** Each member peers only with its listed peers (halow.mesh_peers); off: any unit with the mesh ID and password. */
  restrictPeers: z.boolean(),
  members: z.array(meshMemberSchema).max(MESH_MAX_MEMBERS),
}).strict().refine((d) => d.open === (d.pass === null), { message: "an open mesh has no password; a closed one needs one", path: ["pass"] });
export type MeshDocInput = z.infer<typeof meshDocSchema>;

/** As the server keeps it (the password a string, or null when open). */
export type MeshDoc = Omit<MeshDocInput, "pass"> & { pass: string | null };

const name = z.string().trim().min(1).max(60);

export const meshCreateSchema = z.object({ name, description: z.string().max(500).optional(), doc: meshDocSchema }).strict();
export const meshPutSchema = z.object({
  name,
  description: z.string().max(500),
  doc: meshDocSchema,
  /** The revision the edit started from: an older one is refused (409, details.rev). */
  baseRev: z.number().int().min(1),
}).strict();
export const meshPlanSchema = z.object({ doc: meshDocSchema }).strict();
export const meshApplySchema = z.object({
  /** The gateways' revert timer, 60-600 s. */
  confirmS: z.number().int().min(CONFIRM_S_MIN).max(600).optional(),
  /** The points' revert timer: at least the gateways' + 120 s, at most 900. */
  pointConfirmS: z.number().int().min(CONFIRM_S_MIN + 120).max(CONFIRM_S_MAX).optional(),
  acknowledge: z.array(z.enum(GUARD_RULES)).max(GUARD_RULES.length).optional(),
  comment: z.string().max(500).optional(),
}).strict();
export const meshUseSchema = z.object({ gw: z.enum(["auto", "1", "2", "3", "4"]) }).strict();

/** drift: the revision was applied, but a member no longer runs it (changed on the unit, or rolled back). */
export type MeshStatus = "never" | "applied" | "changed" | "applying" | "failed" | "drift";

export interface MeshSummary {
  id: string;
  name: string;
  description: string;
  rev: number;
  /** The revision its members run (the last applied), or null. */
  appliedRev: number | null;
  status: MeshStatus;
  jobId: string | null;
  members: number;
  gateways: number;
  points: number;
  online: number;
  subnet: string;
  region: string;
  channel: number;
  updatedAt: string;
}

export interface MeshPlanUnit {
  nodeId: string;
  name: string;
  role: MeshRole;
  /** Gateway: its number, router IP and DHCP pool. */
  gw: number | null;
  ip: string | null;
  pool: [string, string] | null;
  /** The configuration it gets (secrets masked), by key path. */
  target: Record<string, unknown>;
  /** The key paths that change from its stored configuration (empty: unchanged). */
  changes: string[];
  problems: string[];
  warnings: string[];
}

export interface MeshPlan {
  ok: boolean;
  problems: string[];
  warnings: string[];
  units: MeshPlanUnit[];
  /** The guard rules the members' changes hit: POST /meshes/:id/apply needs each in `acknowledge`. */
  guard?: GuardHit[];
  /** The revert timers an apply would use (s): the gateways' and the points' (plan previews and the apply's answer). */
  timers?: { gateway: number; point: number };
}

export interface MeshView extends MeshSummary {
  /** The password masked. */
  doc: MeshDoc;
  plan: MeshPlan;
}

export interface MeshLiveGateway {
  gw: number;
  ip: string | null;
  internet: boolean | null;
  prio: number | null;
}

export interface MeshLiveUnit {
  nodeId: string;
  name: string;
  online: boolean;
  /** The role in the mesh plan, and what the unit reports (mesh_gw / mesh_point / other). */
  role: MeshRole;
  reportedMode: string | null;
  /** A point: the gateway it uses now and whether that was chosen by hand (Use, until a restart). */
  selectedGw: number | null;
  manual: boolean;
  heard: MeshLiveGateway[];
  conflicts: string[];
  /** Its signal to its parent or peer, when reported. */
  rssi: number | null;
  statusAt: string | null;
}

export interface MeshLive {
  units: MeshLiveUnit[];
  readAt: string;
}

/** The HaLow networks for Global config → HaLow: each access point with its stations, and each mesh. */
export interface HalowNetworkSummary {
  kind: "ap" | "mesh";
  /** The AP's node id, or the mesh's id. */
  id: string;
  name: string;
  ssid: string | null;
  region: string | null;
  channel: number | null;
  bw: number | null;
  units: { nodeId: string; name: string; role: string; online: boolean }[];
}
