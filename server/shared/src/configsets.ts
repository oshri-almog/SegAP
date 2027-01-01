/*
 * Config sets (CONFIG-SETS.md): named sets of hotspot profiles, networks, client controls, schedules, radio and app
 * defaults (SegAP phones and routers) and HaLow unit defaults, that devices and units follow (linked). One set is the
 * default. Also the bulk actions. The API's bodies and answers; the merge itself is configsets/merge.ts.
 */
import { z } from "zod";
import { SECRET_MASK } from "./api.js";

/* ---------------------------------------------------------------- ids and small values */

/** A set item's id on every device: "f" + 9 of [0-9a-z] (the app's ids are ^[a-z0-9]{1,16}$; its own start g, u, p). */
export const FLEET_ID_RE = /^f[0-9a-z]{9}$/;
export const fleetId = z.string().regex(FLEET_ID_RE, "an id like f0a1b2c3d4");

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const ipv4 = z.string().regex(IPV4_RE, "an IPv4 address");
const MAC_RE = /^[0-9A-Fa-f]{2}([:-][0-9A-Fa-f]{2}){5}$/;
const mac = z.string().regex(MAC_RE, "a MAC address like 0E:5E:A1:00:7C:31");
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "a time like 07:30");

export const CONFIG_SET_PLATFORMS = ["android", "openwrt"] as const;
export type ConfigSetPlatform = (typeof CONFIG_SET_PLATFORMS)[number];

/** A secret as the API takes it: the value, the mask (keep the stored one) or `{ generate: true }` (the server makes one). */
export const networkPasswordSchema = z.union([
  z.string().regex(/^[\x20-\x7e]{8,63}$/, "8-63 printable characters"),
  z.literal(SECRET_MASK),
  z.object({ generate: z.literal(true) }).strict(),
]);

/** Fill-ins an SSID may contain, filled per device. */
export const SSID_FILLINS = ["{device}", "{mac4}", "{site}"] as const;

/* ---------------------------------------------------------------- the set's document */

export const SET_ENGINE_MODES = ["AUTO", "ROOT", "SHIZUKU"] as const;
export const SET_WIFI_MODES = ["KEEP", "OFF"] as const;
export const SET_MAC_MODES = ["RANDOM", "HARDWARE"] as const;
export const SET_TX_POWERS = [0, 17, 14, 11, 8, 5] as const;
export const SET_BANDS = ["2g", "5g"] as const;
export const SET_WIDTHS_5G = [20, 40, 80] as const;

const txPower = z.number().int().refine((v) => (SET_TX_POWERS as readonly number[]).includes(v), "0 (maximum), 17, 14, 11, 8 or 5 dBm");
const bands = z.array(z.enum(SET_BANDS)).min(1).max(2);
const width5 = z.union([z.literal(20), z.literal(40), z.literal(80)]);

/** A hotspot profile of a set (the device keeps its own radio interface and BSSID). */
export const fleetProfileSchema = z.object({
  id: fleetId.optional(),
  name: z.string().trim().min(1).max(30),
  /** May contain {device}, {mac4}, {site}; at most 32 bytes once filled in (checked per device). */
  ssid: z.string().min(1).max(64),
  /** The 2.4 GHz channel; 0 = automatic. */
  channel: z.number().int().min(0).max(13),
  hidden: z.boolean(),
  maxClients: z.number().int().min(1).max(10),
  strictIsolation: z.boolean(),
  band5: z.boolean(),
  /** 0 = automatic. */
  channel5: z.number().int().min(0).max(165),
  txPower,
  bandwidth40: z.boolean(),
  /** The 2.4 GHz width as each radio is set (bandwidth40 is then not used). */
  keepWidth24: z.boolean().optional(),
  /** Absent: each device's own. */
  macMode: z.enum(SET_MAC_MODES).optional(),
  wifiMode: z.enum(SET_WIFI_MODES).optional(),
  engineMode: z.enum(SET_ENGINE_MODES).optional(),
  /** Routers: the bands the SSID runs on; absent: from band5. */
  bands: bands.optional(),
  /** Routers: the 5 GHz width; absent: the radio's current one. */
  width5: width5.optional(),
  /** ESP32 0.3: the 2.4 GHz channels of the boards on its USB, in the order of its links (profiles[].radios). */
  boardChannels: z.array(z.number().int().min(1).max(11)).max(4).optional(),
}).strict();
export type FleetProfile = z.infer<typeof fleetProfileSchema>;

/** A network of a set (each device numbers it itself: CONFIG-SETS.md 1.3). */
export const fleetNetworkSchema = z.object({
  id: fleetId.optional(),
  name: z.string().trim().min(1).max(32),
  password: networkPasswordSchema,
  internet: z.boolean(),
  devicesSeeEachOther: z.boolean(),
  dns1: ipv4,
  dns2: z.union([ipv4, z.literal("")]),
  leaseHours: z.number().int().min(1).max(168),
  tailscale: z.boolean(),
  /** Other networks of the set it may reach (their ids). */
  canReach: z.array(fleetId).max(8),
  exitNodeIp: z.union([ipv4, z.literal("")]),
  exitNodeName: z.string().max(64),
  shareSubnet: z.boolean(),
  enabled: z.boolean(),
  /** Routers: "auto", a netifd uplink or "usb:<linkId>"; absent: auto. */
  uplink: z.string().max(40).optional(),
  uplinkStrict: z.boolean().optional(),
  /** ESP32 0.3: on a device where it is new it also takes every free Wi-Fi radio of boards that are access points already. */
  everyRadio: z.boolean().optional(),
  /** The kinds of device that get it. */
  platforms: z.array(z.enum(CONFIG_SET_PLATFORMS)).min(1).max(2),
}).strict();
export type FleetNetwork = z.infer<typeof fleetNetworkSchema>;

export const blockedClientSchema = z.object({ mac, label: z.string().max(64) }).strict();
/** A known client's fixed address: the same host number in the network's subnet on every device (outside DHCP .100-.200). */
export const fixedClientSchema = z.object({
  mac,
  network: fleetId,
  host: z.number().int().min(2).max(254).refine((h) => h < 100 || h > 200, "2-99 or 201-254 (.100-.200 is the DHCP pool)"),
  label: z.string().max(64),
}).strict();
export type BlockedClient = z.infer<typeof blockedClientSchema>;
export type FixedClient = z.infer<typeof fixedClientSchema>;

/** Radio and app settings forced on every device and in every profile; an absent one is left to the device. */
export const fleetDefaultsSchema = z.object({
  engineMode: z.enum(SET_ENGINE_MODES).optional(),
  wifiMode: z.enum(SET_WIFI_MODES).optional(),
  macMode: z.enum(SET_MAC_MODES).optional(),
  txPower: txPower.optional(),
  bandwidth40: z.boolean().optional(),
  /** With bandwidth40: the 2.4 GHz width as each radio is set. */
  keepWidth24: z.boolean().optional(),
  bands: bands.optional(),
  width5: width5.optional(),
  maxClients: z.number().int().min(1).max(10).optional(),
  strictIsolation: z.boolean().optional(),
  hidden: z.boolean().optional(),
  /** The server's Tailscale auto-login for the device (devices.ts_auto_login). */
  tsAutoLogin: z.boolean().optional(),
}).strict();
export type FleetDefaults = z.infer<typeof fleetDefaultsSchema>;

export const scheduleTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("hotspot") }).strict(),
  z.object({ kind: z.literal("network"), network: fleetId }).strict(),
  z.object({ kind: z.literal("profile"), profile: fleetId }).strict(),
]);
export type ScheduleTarget = z.infer<typeof scheduleTargetSchema>;

export const scheduleSchema = z.object({
  id: fleetId.optional(),
  name: z.string().trim().min(1).max(60),
  enabled: z.boolean(),
  target: scheduleTargetSchema,
  /** 0 = Sunday … 6 = Saturday: the days the window opens. */
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  start: hhmm,
  /** Before `start`: the window runs past midnight. */
  end: hhmm,
  /** IANA time zone, such as Asia/Jerusalem (checked by the server). */
  timezone: z.string().min(1).max(64),
}).strict();
export type Schedule = z.infer<typeof scheduleSchema>;

/** HaLow unit defaults: a partial HaLowRouter configuration (the template rules, and no halow.mesh_* key). */
export const fleetHalowSchema = z.object({ config: z.record(z.string(), z.unknown()) }).strict();

export const configSetDocSchema = z.object({
  profiles: z.array(fleetProfileSchema).max(8),
  /** A profile of the set every device uses, or null (each device keeps its own choice). */
  activeProfile: fleetId.nullable(),
  networks: z.array(fleetNetworkSchema).max(8),
  clients: z.object({ blocked: z.array(blockedClientSchema).max(256), fixed: z.array(fixedClientSchema).max(256) }).strict(),
  defaults: fleetDefaultsSchema,
  schedules: z.array(scheduleSchema).max(32),
  halow: fleetHalowSchema,
}).strict();
/** As the API takes it (ids optional, passwords may be the mask or `{ generate: true }`). */
export type ConfigSetDocInput = z.infer<typeof configSetDocSchema>;

/** As the server keeps it and the merge takes it: every item has its id, every password is a string. */
export interface ConfigSetDoc {
  profiles: (FleetProfile & { id: string })[];
  activeProfile: string | null;
  networks: (Omit<FleetNetwork, "password"> & { id: string; password: string })[];
  clients: { blocked: BlockedClient[]; fixed: FixedClient[] };
  defaults: FleetDefaults;
  schedules: (Schedule & { id: string })[];
  halow: { config: Record<string, unknown> };
}

export const EMPTY_CONFIG_SET_DOC: ConfigSetDoc = {
  profiles: [], activeProfile: null, networks: [], clients: { blocked: [], fixed: [] }, defaults: {}, schedules: [], halow: { config: {} },
};

/** HaLow keys a set may not set (CONFIG-SETS.md 1.1): the template rules plus a mesh's keys. */
export function setHalowPathProblem(path: string): string | null {
  if (/^halow\.mesh_/.test(path)) return "a mesh's settings change with the mesh (Global config → HaLow mesh)";
  return null;
}

/* ---------------------------------------------------------------- request bodies */

const name = z.string().trim().min(1).max(60);
const description = z.string().max(500);

export const configSetCreateSchema = z.object({
  name,
  description: description.optional(),
  /** Start as a copy of this set (its secrets too). */
  copyFrom: z.string().uuid().optional(),
}).strict();

export const configSetPutSchema = z.object({
  name,
  description,
  doc: configSetDocSchema,
  /** The revision the edit started from: an older one is refused (409, details.rev = the current one). */
  baseRev: z.number().int().min(1),
  comment: z.string().max(500).optional(),
}).strict();

export const configSetCheckSchema = z.object({ doc: configSetDocSchema }).strict();

export const configSetSyncSchema = z.object({
  deviceIds: z.array(z.string().uuid()).max(500).optional(),
  nodeIds: z.array(z.string().uuid()).max(500).optional(),
}).strict();

export const configSetRollbackSchema = z.object({ rev: z.number().int().min(1), baseRev: z.number().int().min(1) }).strict();

export const CONFIG_SET_MODES = ["inherit", "set", "none"] as const;
export type ConfigSetMode = (typeof CONFIG_SET_MODES)[number];

/** A device's or unit's set: its site's (or the default), a named one, or none. */
export const assignmentSchema = z.object({
  mode: z.enum(CONFIG_SET_MODES),
  setId: z.string().uuid().nullable().optional(),
}).strict().refine((a) => a.mode !== "set" || !!a.setId, { message: "pick the set", path: ["setId"] });

export const siteSetSchema = z.object({ setId: z.string().uuid().nullable() }).strict();

/* ---------------------------------------------------------------- answers */

export type ConfigSetVia = "device" | "unit" | "site" | "default" | "none";
export type SetSyncStatus = "in-sync" | "pending" | "syncing" | "drift" | "failed" | "none";

export interface ConfigSetStatusCounts {
  inSync: number;
  pending: number;
  syncing: number;
  drift: number;
  failed: number;
}

export interface ConfigSetSummary {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  rev: number;
  updatedAt: string;
  updatedBy: { id: string; username: string } | null;
  /** Devices and units following it, and the sites naming it. */
  devices: number;
  units: number;
  sites: number;
  status: ConfigSetStatusCounts;
  /** What it sets, for the list: profiles, networks, blocked and fixed clients, schedules, defaults and HaLow keys. */
  counts: { profiles: number; networks: number; blocked: number; fixed: number; schedules: number; defaults: number; halowPaths: number };
}

export interface SetDeviceState {
  deviceId: string;
  name: string;
  platform: string;
  online: boolean;
  via: ConfigSetVia;
  siteName: string | null;
  status: SetSyncStatus;
  message: string | null;
  problems: string[];
  appliedRev: number | null;
  syncedAt: string | null;
}

export interface SetUnitState {
  nodeId: string;
  name: string;
  board: string | null;
  online: boolean;
  via: ConfigSetVia;
  siteName: string | null;
  status: SetSyncStatus;
  message: string | null;
  /** The job changing it now (or that last did). */
  jobId: string | null;
  appliedRev: number | null;
  syncedAt: string | null;
}

export interface ConfigSetView extends ConfigSetSummary {
  /** Secrets masked. */
  doc: ConfigSetDoc;
  members: { devices: SetDeviceState[]; units: SetUnitState[]; sites: { id: string; name: string }[] };
}

export interface ConfigSetCheckResult {
  /** Problems of the set itself (nothing is saved while there is one). */
  problems: string[];
  warnings: string[];
  devices: { deviceId: string; name: string; change: "none" | "change" | "problem" | "pending"; summary: string[]; problems: string[] }[];
  units: { nodeId: string; name: string; change: "none" | "change" | "problem" | "pending"; paths: string[]; problems: string[] }[];
}

export interface ConfigSetSyncResult {
  devices: { deviceId: string; name: string; result: "pushed" | "unchanged" | "pending" | "running" | "failed"; message: string | null }[];
  units: { nodeId: string; name: string; result: "job" | "unchanged" | "pending" | "failed"; message: string | null }[];
  /** The job changing units, when one started. */
  jobId: string | null;
}

export interface ConfigSetRevision {
  rev: number;
  name: string;
  createdAt: string;
  user: { id: string; username: string } | null;
  comment: string | null;
}

export interface ConfigSetRevisionDetail extends ConfigSetRevision {
  /** Secrets masked. */
  doc: ConfigSetDoc;
}

/** What the server put on a device last time (CONFIG-SETS.md 1.3). */
export interface SetManaged {
  profiles: string[];
  networks: string[];
  blocked: string[];
  fixed: string[];
  /** The device's own profile that was in use before one of the set's: back in use when the set no longer gives one. */
  ownProfile?: string;
  /** The device's own values under the set's defaults, by profile id ("" = the settings in effect): back when the set drops the default. */
  overridden?: Record<string, Record<string, { own: unknown; forced: unknown }>>;
}

export interface DeviceSetState {
  deviceId: string;
  mode: ConfigSetMode;
  set: { id: string; name: string; rev: number } | null;
  via: ConfigSetVia;
  status: SetSyncStatus;
  message: string | null;
  problems: string[];
  managed: SetManaged;
  appliedRev: number | null;
  syncedAt: string | null;
}

export interface NodeSetState {
  nodeId: string;
  mode: ConfigSetMode;
  set: { id: string; name: string; rev: number } | null;
  via: ConfigSetVia;
  status: SetSyncStatus;
  message: string | null;
  /** The key paths the set manages on it (minus its mesh's). */
  paths: string[];
  jobId: string | null;
  appliedRev: number | null;
  syncedAt: string | null;
  /** The mesh it is a member of. */
  mesh: { id: string; name: string; role: "gateway" | "point" } | null;
}

export interface ScheduleState {
  scheduleId: string;
  name: string;
  enabled: boolean;
  /** Its window is open now. */
  open: boolean;
  lastEdgeAt: string | null;
  nextEdgeAt: string | null;
  /** Devices it reached at its last edge, and those still waiting (offline). */
  reached: number;
  waiting: number;
}

/* ---------------------------------------------------------------- bulk actions */

export const BULK_ACTIONS = [
  "hotspot.start", "hotspot.stop", "hotspot.restart", "profile.select", "network.on", "network.off",
  "config.sync", "set.sync", "unit.reboot", "unit.sync",
] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];

export const BULK_ACTION_LABELS: Record<BulkAction, string> = {
  "hotspot.start": "Start the hotspot",
  "hotspot.stop": "Stop the hotspot",
  "hotspot.restart": "Restart the hotspot",
  "profile.select": "Use a profile",
  "network.on": "Turn a network on",
  "network.off": "Turn a network off",
  "config.sync": "Read the configuration",
  "set.sync": "Sync with its set",
  "unit.reboot": "Restart HaLow units",
  "unit.sync": "Re-read HaLow units",
};

/** Actions on HaLow units; the others are on SegAP devices. */
export const UNIT_BULK_ACTIONS: readonly BulkAction[] = ["unit.reboot", "unit.sync", "set.sync"];

export const bulkScopeSchema = z.object({
  setId: z.string().uuid().optional(),
  siteId: z.string().uuid().optional(),
  deviceIds: z.array(z.string().uuid()).max(500).optional(),
  nodeIds: z.array(z.string().uuid()).max(500).optional(),
  platforms: z.array(z.enum(CONFIG_SET_PLATFORMS)).min(1).max(2).optional(),
}).strict().refine((s) => !!(s.setId || s.siteId || s.deviceIds?.length || s.nodeIds?.length), { message: "pick a set, a site or devices" });

export const bulkSchema = z.object({
  scope: bulkScopeSchema,
  action: z.enum(BULK_ACTIONS),
  /** profile.select: the profile's id on the devices. */
  profile: z.string().regex(/^[a-z0-9]{1,16}$/).optional(),
  /** network.on / network.off: the network's id on the devices. */
  network: z.string().regex(/^[a-z0-9]{1,16}$/).optional(),
}).strict()
  .refine((b) => b.action !== "profile.select" || !!b.profile, { message: "pick the profile", path: ["profile"] })
  .refine((b) => !b.action.startsWith("network.") || !!b.network, { message: "pick the network", path: ["network"] });
export type BulkRequest = z.infer<typeof bulkSchema>;

export interface BulkResult {
  action: BulkAction;
  results: { kind: "device" | "unit"; id: string; name: string; result: "done" | "skipped" | "offline" | "failed"; message: string | null }[];
}
