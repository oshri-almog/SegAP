/*
 * REST API types for the web UI (see server/API.md). Request bodies have zod schemas (the server validates
 * them); responses are plain interfaces.
 */
import { z } from "zod";
import type { EngineState, Location, PingResult, Platform } from "./protocol.js";
import type { TsFunnelMode, TsFunnelState, TsNodeKeys } from "./tailscale.js";

export const ROLES = ["viewer", "operator", "admin"] as const;
export type Role = (typeof ROLES)[number];
export const roleSchema = z.enum(ROLES);

/** Masked secret value in configs returned without `secrets=1`; sending it back means "unchanged". */
export const SECRET_MASK = "••••••";

export const CSRF_HEADER = "x-requested-with";
export const CSRF_VALUE = "segap-ui";

export interface ApiError {
  error: { code: string; message: string; details?: unknown };
}

/* ---------------------------------------------------------------- users */

export interface User {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  disabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

const password = z.string().min(10).max(200);
const username = z.string().min(2).max(40).regex(/^[a-zA-Z0-9._-]+$/, "letters, digits, . _ - only");

export const setupBodySchema = z.object({
  token: z.string().min(8).max(200),
  username,
  password,
  displayName: z.string().min(1).max(80),
});
export const loginBodySchema = z.object({ username: z.string().min(1).max(40), password: z.string().min(1).max(200) });
export const passwordBodySchema = z.object({ current: z.string().min(1).max(200), password });
export const userCreateSchema = z.object({ username, displayName: z.string().min(1).max(80), role: roleSchema, password });
export const userPatchSchema = z.object({
  displayName: z.string().min(1).max(80).optional(),
  role: roleSchema.optional(),
  disabled: z.boolean().optional(),
  password: password.optional(),
});

/* ---------------------------------------------------------------- sites, enrollment, audit */

export interface Site {
  id: string;
  name: string;
  notes: string;
  deviceCount: number;
  nodeCount: number;
}
export const siteCreateSchema = z.object({ name: z.string().min(1).max(80), notes: z.string().max(2000).optional() });
export const sitePatchSchema = siteCreateSchema.partial();

/**
 * "device": a phone, or a router with Tailscale of its own, over the tailnet (POST /agent/v1/enroll). "router": a
 * router code, also taken by the public enrollment endpoint (Tailscale Funnel), and the only kind that gives a router
 * without Tailscale a key to join the tailnet.
 */
export const ENROLLMENT_KINDS = ["device", "router"] as const;
export type EnrollmentKind = (typeof ENROLLMENT_KINDS)[number];
/** How long a code is valid by default, and at most, by kind (hours). */
export const ENROLLMENT_HOURS: Record<EnrollmentKind, { default: number; max: number }> = {
  device: { default: 24, max: 168 },
  router: { default: 1, max: 24 },
};
export interface Enrollment {
  id: string;
  kind: EnrollmentKind;
  name: string | null;
  siteId: string | null;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  deviceId: string | null;
  createdBy: string | null;
}
export const enrollmentCreateSchema = z.object({
  name: z.string().max(80).optional(),
  siteId: z.string().uuid().optional(),
  /** Default "device". */
  kind: z.enum(ENROLLMENT_KINDS).optional(),
  /** Default and maximum by kind (ENROLLMENT_HOURS). */
  hours: z.number().int().min(1).max(168).optional(),
}).refine((b) => (b.hours ?? 0) <= ENROLLMENT_HOURS[b.kind ?? "device"].max, {
  path: ["hours"], message: `a router code is valid at most ${ENROLLMENT_HOURS.router.max} h`,
});
export interface EnrollmentCreated {
  enrollment: Enrollment;
  code: string;
  /** segap://mgmt/enroll?u=<serverUrl>&c=<code>, with &p=<publicEnrollUrl> while public enrollment is on. */
  link: string;
  serverUrl: string;
  /** Router codes: the public enrollment URL (Tailscale Funnel) while it is on and published; null otherwise. */
  publicEnrollUrl: string | null;
  /**
   * Router codes: public enrollment as it stands once the code is created (in mode "auto" this code opened it, and it
   * closes when the code is used or expires, unless another open router code keeps it open); null for device codes and
   * without Tailscale control.
   */
  publicEnroll: { mode: TsFunnelMode; state: TsFunnelState; error: string | null } | null;
}

/**
 * DELETE /devices/:id?removeTailnet=1: what happened to the device's Tailscale machines (the router-level node and
 * its networks' nodes, as its last telemetry `ts[]` named them). `skipped`: why none was removed (no API access that
 * can change machines, none reported).
 */
export interface DeviceTailnetRemoval {
  removed: { group: string; nodeId: string; name: string }[];
  failed: { group: string; message: string }[];
  skipped: string | null;
}

export interface AuditEntry {
  id: string;
  at: string;
  user: { id: string; username: string } | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  summary: string;
  details: unknown;
}

/* ---------------------------------------------------------------- devices */

export interface EngineSummary {
  state: EngineState;
  backend: string | null;
  profileId: string | null;
  profileName: string | null;
  ssid: string | null;
  channel: number | null;
}

/** A SegAP device: a phone (the app, platform "android") or a router (segapd, platform "openwrt"). */
export interface DeviceSummary {
  id: string;
  name: string;
  siteId: string | null;
  online: boolean;
  connectedAt: string | null;
  lastSeenAt: string | null;
  /** The app's version on a phone, segapd's on a router. */
  appVersion: string | null;
  /** The phone's model, or the router's board name ("GL.iNet GL-MT1300"). */
  model: string | null;
  android: string | null;
  root: boolean | null;
  platform: Platform;
  /** Routers: the OS ("OpenWrt 22.03.4 r20123 / GL 4.3.31"); null on phones. */
  os: string | null;
  /** Routers: the CPU architecture ("mipsel_24kc"); null on phones. */
  arch: string | null;
  /**
   * The server logs this router's per-network Tailscale nodes in by itself when they wait for a login (needs API
   * access that can create keys). On for routers enrolled, off (and refused) for phones.
   */
  tsAutoLogin: boolean;
  /** Networks (group ids) whose node an admin logged out: automatic login leaves them until one is logged in again. */
  tsLoginPaused: string[];
  engine: EngineSummary | null;
  clientCount: number;
  rc32Count: number;
  battery: { pct: number | null; charging: boolean | null; tempC: number | null } | null;
  location: { lat: number; lon: number; accM: number | null; at: string } | null;
  configRev: string | null;
  enrolledAt: string;
  notes: string;
}

export interface DeviceDetail {
  device: DeviceSummary;
  telemetry: unknown;
  telemetryAt: string | null;
}

export const devicePatchSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  siteId: z.string().uuid().nullable().optional(),
  notes: z.string().max(4000).optional(),
  /** Admin: automatic login of the device's per-network Tailscale nodes (DeviceSummary.tsAutoLogin). */
  tsAutoLogin: z.boolean().optional(),
});
export const deviceListQuerySchema = z.object({ siteId: z.string().uuid().optional(), platform: z.enum(["android", "openwrt"]).optional() });

/* ---------------------------------------------------------------- per-network Tailscale nodes (routers) */

const groupIdSchema = z.string().regex(/^[a-z0-9]{1,16}$/, "a network id such as g1");
/**
 * POST /devices/:id/ts/authkey: log a network's Tailscale node in, with a one-off auth key the admin pasted (`key`),
 * or with a key the server creates (`auto: true`, TsNodeKeys). The key is sent once and never stored or logged.
 */
export const tsNodeLoginSchema = z.object({
  group: groupIdSchema,
  key: z.string().trim().min(1).max(200).optional(),
  auto: z.literal(true).optional(),
});
/** removeMachine: also delete the node's machine from the tailnet (admin console), through the Tailscale API. */
export const tsNodeLogoutSchema = z.object({ group: groupIdSchema, removeMachine: z.boolean().optional() });
export interface TsNodeLoginResult {
  /** The node's state after the login, as the device answered (Running, NeedsMachineAuth…), or null. */
  state: string | null;
  method: "key" | "auto";
  /** auto: the tag the key carried. */
  tag: string | null;
}
/** What the server last did by itself for a network's node (automatic login). */
export interface TsAutoAttempt {
  group: string;
  at: string;
  ok: boolean;
  message: string;
  /** The next try after a failure (backoff), or null. */
  nextAt: string | null;
}
/**
 * GET /devices/:id/ts (admins): automatic login of the router's per-network nodes, and their login links. A link
 * (whoever opens it puts the node, and the subnet it shares, in their own tailnet) is kept in the server's memory only,
 * never stored, and served only here.
 */
export interface DeviceTsInfo {
  nodeKeys: TsNodeKeys;
  autoLogin: boolean;
  paused: string[];
  attempts: TsAutoAttempt[];
  /** The login link each node waiting for a login last reported (since the router connected). */
  links: { group: string; authUrl: string; at: string }[];
  /** Keys created for this device within the last hour, and the most it gets in an hour. */
  mintsLastHour: number;
  mintsPerHour: number;
}

/**
 * A stored configuration revision. `rev` is an opaque id of the content (equal configs, equal ids: it repeats
 * after a rollback); `id` names this one stored row.
 */
export interface ConfigRevision {
  id: string;
  rev: string;
  config: Record<string, unknown>;
  source: "device" | "server";
  createdAt: string;
  user: { id: string; username: string } | null;
  comment: string | null;
  /** GET /nodes/:id/config only: the board could not be read now, so this is the last stored revision; why. */
  fetchError?: string;
}
export interface RevisionSummary {
  id: string;
  rev: string;
  source: "device" | "server";
  createdAt: string;
  user: { id: string; username: string } | null;
  comment: string | null;
  summary: string;
}

export const configPutSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  baseRev: z.string().min(1).max(128),
  comment: z.string().max(500).optional(),
});
export const rollbackSchema = z.object({ rev: z.string().min(1).max(128), comment: z.string().max(500).optional() });
export const profileSelectSchema = z.object({ profileId: z.string().min(1).max(64) });
export const hotspotActionSchema = z.object({ action: z.enum(["start", "stop"]) });
export const networkEnableSchema = z.object({ groupId: z.string().min(1).max(64), on: z.boolean() });
export const pingBodySchema = z.object({
  target: z.string().min(1).max(253).regex(/^[a-zA-Z0-9.:-]+$/),
  count: z.number().int().min(1).max(10).optional(),
});
export type { PingResult };

export interface SeriesPoint {
  t: string;
  [k: string]: number | string | null;
}
export const seriesQuerySchema = z.object({
  metric: z.string().min(1).max(64),
  from: z.union([z.string(), z.number()]).optional(),
  to: z.union([z.string(), z.number()]).optional(),
  bucket: z.string().regex(/^\d+\s*(s|m|h|d)$/).optional(),
});

/* ---------------------------------------------------------------- nodes */

export interface NodeLink {
  kind: string;
  upRssi: number | null;
  apRssi: number | null;
  rttMs: number | null;
  loss: number | null;
  at: string;
}

/**
 * One of a unit's interfaces, as HaLowRouter 1.8.1+ reports it (`/api/clients` units[].ifs): only interfaces that
 * are switched on, in the order halow, wifi, eth, usb.
 */
export interface UnitInterface {
  /** "halow" | "wifi" | "eth" | "usb" */
  iface: string;
  /** ap, sta, apsta (Wi-Fi access point and client), gate (mesh gate), mesh (mesh point), lan, wan (uplink) */
  role: string;
  /** false: switched on but not working now (a LAN without an address, an uplink not linked): shown struck through. */
  up: boolean;
}

/** What a unit last reported about itself in a clients list (HaLowRouter 1.8.1+). */
export interface UnitDetails {
  ifs: UnitInterface[];
  /** Battery %, null without a battery. */
  batteryPct: number | null;
  /** null: GPS switched off. */
  gps: { state: "no receiver" | "no fix" | "fix"; sats: number | null } | null;
  /** Uptime at `at`; now it is `uptimeS` + the time since `at`. */
  uptimeS: number | null;
  /** When the report that carried this was received. */
  at: string;
}

export interface NodeSummary {
  id: string;
  name: string;
  factoryMac: string | null;
  halowMac: string | null;
  board: string | null;
  backend: string | null;
  fw: string | null;
  halowMode: string | null;
  siteId: string | null;
  /**
   * Something reported the unit within the report window: 3 minutes, or 3 telemetry intervals
   * (`Settings.telemetry.intervalS`) when that is longer.
   */
  online: boolean;
  lastSeenAt: string | null;
  /**
   * The phone the unit is reached through. `approved`: that phone is approved for the unit (the first phone that
   * reached it, one an admin approved with `approveVia`, a phone in the same site as one of those, or a phone in
   * the unit's site; never a removed phone). Through a phone that is not approved the server sends no login,
   * reads no configuration and refuses every change and action (403 `node_unapproved`).
   */
  via: { deviceId: string; deviceName: string; serial: string | null; approved?: boolean } | null;
  usbAttached: boolean;
  manageable: boolean;
  parentId: string | null;
  ip: string | null;
  link: NodeLink | null;
  battery: { pct: number | null; voltage: number | null } | null;
  temperatureC: number | null;
  position: { lat: number; lon: number; source: "gps" | "phone" | "fixed"; at: string } | null;
  fixedPosition: { lat: number; lon: number } | null;
  /** Interfaces, battery, GPS state and uptime from the unit's last clients list; null before HaLowRouter 1.8.1. */
  details: UnitDetails | null;
}

export const nodePatchSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  siteId: z.string().uuid().nullable().optional(),
  fixedPosition: z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }).nullable().optional(),
  /** Admin: the unit's admin login (approves no phone). */
  credentials: z.object({ user: z.string().min(1).max(32), pass: z.string().max(64) }).optional(),
  /**
   * Admin: approve phone `viaDeviceId` for the unit (`via.approved`). Required with it: the phone the admin was
   * shown (`via.deviceId`), never whichever phone holds the route when the request arrives. It must be a phone that
   * is not removed and that reaches or reached the unit (400 otherwise).
   */
  approveVia: z.literal(true).optional(),
  viaDeviceId: z.string().uuid().optional(),
});

export const nodeConfigPutSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  baseRev: z.string().max(128).optional(),
  apply: z.boolean().optional(),
  comment: z.string().max(500).optional(),
});

export const NODE_ACTIONS = ["reboot", "ping", "scan", "log", "fwup-check", "fwup-install"] as const;
export const nodeActionSchema = z.object({
  action: z.enum(NODE_ACTIONS),
  args: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

/* ---------------------------------------------------------------- topology, overview, settings */

export interface TopologyNode {
  id: string;
  kind: "internet" | "phone" | "unit" | "device";
  label: string;
  sub: string | null;
  /** The phone's or unit's id (its page); null for devices and the internet. */
  refId: string | null;
  /** Phones and units: online now. Devices: active in their unit's or phone's list. null: the internet. */
  online: boolean | null;
  ip: string | null;
  mac: string | null;
  siteId: string | null;
  lastSeenAt: string | null;
  /** The phone a unit or device is reached through (its name), null for phones. */
  viaPhone: string | null;
  /** Units only. */
  unit: {
    /** ap, sta, gate, mesh, mesh_gw, mesh_point, off (status and clients lists differ) */
    halowMode: string | null;
    fw: string | null;
    board: string | null;
    usbAttached: boolean;
    /** null before HaLowRouter 1.8.1. */
    details: UnitDetails | null;
    /** From its own status (USB unit, or one the server polls), else details.batteryPct. */
    batteryPct: number | null;
    hasPosition: boolean;
  } | null;
  /** Phones and routers (kind "phone": an enrolled SegAP device) only. */
  phone: { batteryPct: number | null; charging: boolean | null; appVersion: string | null; model: string | null; platform: Platform } | null;
  /** Devices only: how it is connected to the unit or phone it is on. */
  device: {
    /** halow, wifi, eth, usb (a phone's hotspot clients: wifi). */
    iface: string | null;
    /** The unit (name) or phone (name) whose list it is in. */
    on: string;
    /** Seconds since its unit last saw it (null: unknown or seen now). */
    lastSeenS: number | null;
  } | null;
}
/**
 * kind: "uplink" (internet → phone), "usb" (phone → its USB unit), "halow", "mesh" (a HaLow link where either end
 * is in a mesh), "wifi", "eth", "unknown" (a unit whose parent is not known).
 */
export interface TopologyEdge {
  from: string;
  to: string;
  kind: string;
  /** The child's reading of its parent (dBm). */
  upRssi: number | null;
  /** The parent's reading of the child (dBm). */
  apRssi: number | null;
  rttMs: number | null;
  /** 0..100 %. */
  loss: number | null;
  /** When the link values were reported; null when there are none. */
  at: string | null;
}
export interface Topology {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
}

export interface Overview {
  devices: { total: number; online: number };
  nodes: { total: number; online: number };
  clients: number;
  weakLinks: { nodeId: string; name: string; upRssi: number | null; apRssi: number | null; rttMs: number | null; loss: number | null }[];
  recentEvents: AuditEntry[];
}

/**
 * The shortest retention (days) the server accepts. The 5-minute averages are refreshed from the raw samples of
 * the last day and the hourly ones from the 5-minute averages of the last 3 days: a table kept for less than
 * that (plus one chunk) would have its averages recomputed from nothing, leaving permanent gaps.
 */
export const RETENTION_MIN = { rawDays: 2, fiveMinDays: 4, hourDays: 30 } as const;

/** What is wrong with a retention setting, or null. */
export function retentionProblem(r: { rawDays: number; fiveMinDays: number; hourDays: number }): string | null {
  if (r.rawDays < RETENTION_MIN.rawDays) return `keep raw samples at least ${RETENTION_MIN.rawDays} days`;
  if (r.fiveMinDays < RETENTION_MIN.fiveMinDays) return `keep 5-minute averages at least ${RETENTION_MIN.fiveMinDays} days`;
  if (r.hourDays < RETENTION_MIN.hourDays) return `keep hourly averages at least ${RETENTION_MIN.hourDays} days`;
  if (!(r.rawDays <= r.fiveMinDays && r.fiveMinDays <= r.hourDays)) return "keep raw ≤ 5-minute ≤ hourly retention";
  return null;
}

export const settingsSchema = z.object({
  retention: z.object({
    rawDays: z.number().int().min(1).max(3650),
    fiveMinDays: z.number().int().min(1).max(3650),
    hourDays: z.number().int().min(1).max(36500),
  }),
  telemetry: z.object({
    /**
     * Seconds between a phone's reports. A report of a unit counts for 3 of them, at least 3 minutes: the unit is
     * online, and the phone reaches it (keeps its route against phones that are not approved), that long.
     */
    intervalS: z.number().int().min(10).max(3600),
    watchIntervalS: z.number().int().min(2).max(60),
    location: z.boolean(),
  }),
});
export type Settings = z.infer<typeof settingsSchema>;

export type LiveMessage =
  | { type: "device"; device: DeviceSummary }
  | { type: "node"; node: NodeSummary }
  | { type: "telemetry"; deviceId: string; at: string }
  | { type: "audit"; entry: AuditEntry };

export type { Location, Platform };

/* ---------------------------------------------------------------- Phase 2: maps and signal by location */

export interface GeoMap {
  nodes: { id: string; name: string; lat: number; lon: number; source: string; parentId: string | null; link: NodeLink | null;
    halowMode: string | null; online: boolean; fixed: boolean }[];
  /** Enrolled devices with a position: phones (their fix) and routers (their fixed position). */
  phones: { id: string; name: string; lat: number; lon: number; online: boolean; at: string | null; platform: Platform }[];
}

export interface CoverageCell {
  geometry: { type: "Polygon"; coordinates: number[][][] };
  ap: string;
  apName: string;
  n: number;
  rssiMed: number;
  rssiP10: number;
  rssiP90: number;
  rttMed: number | null;
  lossAvg: number | null;
}

export interface BestApCell {
  geometry: { type: "Polygon"; coordinates: number[][][] };
  ap: string;
  apName: string;
  rssiMed: number;
  n: number;
  runnerUp: { ap: string; apName: string; rssiMed: number; n: number } | null;
}

export interface TrackPoint {
  t: string;
  lat: number;
  lon: number;
  upRssi: number | null;
  apRssi: number | null;
  rttMs: number | null;
  loss: number | null;
  apId: string | null;
}

export interface ApRecommendation {
  nodeId: string;
  name: string;
  position: { lat: number; lon: number } | null;
  current: { ap: string | null; apName: string | null; rssiMed: number | null };
  candidates: { ap: string; apName: string; bssid: string | null; rssiMed: number; n: number; lossAvg: number | null }[];
  best: { ap: string; apName: string; bssid: string | null; rssiMed: number; gainDb: number } | null;
  proposedBases: string[];
  currentBases: string[] | null;
  reason: string;
  /** As in NodeSummary: the unit answers admin calls through a connected phone (applying an order may still need an approved one). */
  manageable: boolean;
  /** As in NodeSummary: something reported the unit within the report window (3 minutes, or 3 telemetry intervals). */
  online: boolean;
}

export const basesBodySchema = z.object({
  bases: z.array(z.string()).min(1).max(4),
  apply: z.boolean().optional(),
  comment: z.string().max(500).optional(),
  /** The `rev` of the unit's configuration the order was chosen from: 409 when the board's differs now. */
  baseRev: z.string().min(1).max(128).optional(),
});
