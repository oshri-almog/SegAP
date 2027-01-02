/*
 * REST API types for the web UI (see server/API.md). Request bodies have zod schemas (the server validates
 * them); responses are plain interfaces.
 */
import { z } from "zod";
import {
  UPLINK_FAULTS, type EngineState, type Location, type PingResult, type Platform, type PortTelemetry, type SegmentTelemetry,
  type UplinkTelemetry,
} from "./protocol.js";
import type { Esp32Board } from "./esp32Config.js";
import type { TsFunnelMode, TsFunnelState, TsNodeKeys } from "./tailscale.js";
import { CONFIRM_S_MAX, CONFIRM_S_MIN, GUARD_RULES, type GuardHit } from "./hlr/guard.js";
import type { JobKind, JobState, JobSummary } from "./jobs.js";
import { enrollLinuxUsersSchema, type LinuxUser } from "./linuxusers.js";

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

/** Every user's password and name: the same rules in the API, the web UI and mgmtctl. */
export const userPasswordSchema = z.string().min(10).max(200);
export const usernameSchema = z.string().min(2).max(40).regex(/^[a-zA-Z0-9._-]+$/, "letters, digits, . _ - only");

const password = userPasswordSchema;
const username = usernameSchema;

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
  /** The config set the site names (CONFIG-SETS.md 1.2); null: its devices and units follow the default set. */
  configSetId?: string | null;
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
  /** Router codes: passwords for SegAP's accounts on a Linux board, sent once the board has connected (linuxusers.ts). */
  linuxUsers: enrollLinuxUsersSchema.optional(),
}).refine((b) => (b.hours ?? 0) <= ENROLLMENT_HOURS[b.kind ?? "device"].max, {
  path: ["hours"], message: `a router code is valid at most ${ENROLLMENT_HOURS.router.max} h`,
}).refine((b) => !(b.linuxUsers?.segapduser || b.linuxUsers?.segapmanaguser) || b.kind === "router", {
  path: ["linuxUsers"], message: "only a code for a router or Linux board sets SegAP passwords",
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
  /** The passwords generated for SegAP's accounts on a Linux board: in this answer only, never in the code or link. */
  linuxPasswords?: Partial<Record<LinuxUser, string>>;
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

/** A profile on a device; `fromSet`: it comes from the config set the device follows (else the device's own). */
export interface DeviceProfileRef {
  id: string;
  name: string;
  fromSet: boolean;
}

/** A SegAP device: a phone (the app, platform "android") or a router (segapd, platform "openwrt"). */
export interface DeviceSummary {
  /** The device's own web page at its tailnet address: only a browser in the tailnet can open it. Null: none, or the address isn't known. */
  pageUrl: string | null;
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
  /** The hotspot profiles of its latest configuration, in its order. */
  profiles: DeviceProfileRef[];
  /** The profile in use there (also while the hotspot is off); null without one. */
  activeProfileId: string | null;
  /** The config set whose items it holds; `choosesProfile`: the set (or an open schedule window of it) picks the profile in use. */
  configSet: { id: string; name: string; choosesProfile: boolean } | null;
  /** It takes an automatic 2.4 GHz channel and "as the radio is set" as the width (the cap radio.auto24). */
  auto24: boolean;
  /** An ESP32 device: what it can do; null on phones and routers. */
  board: Esp32Board | null;
  /** What an admin can do on it from a distance (SegAP boards from 0.2.1); empty: nothing. */
  remote: RemoteFeature[];
  /** It gets the logins of HaLow boards: of every paired unit that is plugged into it (an admin sets it, PUT /devices/:id/board-logins). */
  boardLogins: boolean;
  /** Boards on its USB whose login it asks for, waiting for an admin's click. Admins only: always empty for the others. */
  loginRequests: LoginRequest[];
  clientCount: number;
  rc32Count: number;
  battery: { pct: number | null; charging: boolean | null; tempC: number | null } | null;
  /** `source` as in its telemetry ("fixed": a typed place, "gps", "board"); `from`: the board's serial. */
  location: { lat: number; lon: number; accM: number | null; at: string; source?: string | null; from?: string | null } | null;
  configRev: string | null;
  enrolledAt: string;
  notes: string;
}

/** console: run a command; crash: read a crash dump; install: an image from the server; trial: keep or leave a firmware on trial. */
export type RemoteFeature = "console" | "crash" | "install" | "trial";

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

/* ---------------------------------------------------------------- logins of HaLow boards (services/boardLogins.ts) */

/** A device asks for the login of a board on its USB (GET /login-requests). Open for 10 minutes, opened again while the board still waits. */
export interface LoginRequest {
  id: string;
  deviceId: string;
  nodeId: string;
  serial: string;
  /** The unit's name. */
  unit: string;
  /** Paired with the server: once the device is marked, such a unit's login comes by itself. */
  paired: boolean;
  at: string;
}
/** POST /login-requests/:id. give: this unit; always: this unit, and the device is marked; no: nothing, until the board is plugged in again. */
export const loginAnswerSchema = z.object({ answer: z.enum(["give", "always", "no"]) }).strict();
/** The answer to it. Not confirmed: the login went out, but the device didn't say that it has it; `message` says what now. */
export interface LoginAnswerResult { confirmed: boolean; message: string | null }
export const boardLoginsSchema = z.object({ on: z.boolean() }).strict();

/** How a device came to know a unit's login: an admin's click, as a marked device, approved before, it made it (usb.pair), or the server's own calls to the unit went through it. */
export const LOGIN_HOW = ["click", "marked", "approved", "prepared", "used"] as const;
export type LoginHow = (typeof LOGIN_HOW)[number];
/** GET /nodes/:id `loginHolders` (admins): who was given the unit's login; `renewedAt`: it has a new one since. */
export interface LoginHolder {
  deviceId: string;
  deviceName: string;
  /** The device was removed here. */
  removed: boolean;
  how: LoginHow;
  since: string;
  renewedAt: string | null;
}
/** DELETE /devices/:id: what the removed device still knows, so that an admin can replace it. */
export interface DeviceRemoval {
  tailnet?: DeviceTailnetRemoval;
  /** HaLow units whose login it was given and that have had no new one since. */
  logins: { nodeId: string; name: string; paired: boolean; givenAt: string | null }[];
  /** Wi-Fi networks whose password stands in its configuration. */
  networks: string[];
  /** 0.3: names of the USB links whose HaLow password stands there. */
  halowLinks?: string[];
  /** The MQTT broker (`esp32.mqtt.host`) whose password stands there. */
  mqttBroker?: string;
}

/* ---------------------------------------------------------------- remote access to ESP32 devices (routes/remote.ts, admins) */

/** POST /devices/:id/console: one line of the board's own console. `dangerous`: also commands that restart or disturb it. */
export const consoleSchema = z.object({
  line: z.string().trim().min(1).max(400).regex(/^[^\x00-\x1f\x7f]+$/, "one line without control characters"),
  timeoutMs: z.number().int().min(1000).max(30_000).optional(),
  dangerous: z.boolean().optional(),
}).strict();
export interface ConsoleResult { output: string; truncated: boolean }
/** GET /devices/:id/crash. size 0: no dump is stored; with `task` or `reason` it crashed all the same, and only that was noted. elfSha: the start of the hash that names the image's .elf file. */
export interface CrashInfo { size: number; version: string | null; elfSha: string | null; task: string | null; pc: string | null; reason: string | null }

/** POST /devices/:id/software/image: the image is the body (`application/octet-stream`). */
export const softwareImageQuerySchema = z.object({
  filename: z.string().trim().min(1).max(120).regex(/^[^\\/\0]+$/, "a file name").optional(),
  /** Minutes after the start during which only "Keep this firmware" ends the trial; 0: the server's connection does, after a minute. */
  holdMin: z.coerce.number().int().min(0).max(60).default(0),
});
export interface SoftwareImageResult { version: string; sha256: string; elfSha: string; warnings: string[] }

/* ---------------------------------------------------------------- actions on ESP32 devices (routes/esp32.ts) */

/** POST /devices/:id/uplink: a name of its uplinks, "auto" ends it. */
export const uplinkUseBodySchema = z.object({ name: z.string().min(1).max(32) });
/** POST /devices/:id/uplink/fault (admins): a test, over after `seconds`. */
export const uplinkFaultBodySchema = z.object({
  name: z.string().min(1).max(32), fault: z.enum(UPLINK_FAULTS), seconds: z.number().int().min(1).max(3600),
});
/** POST /devices/:id/radio/survey → SurveyResult (/port/look → PortLookResult, /gps/look → GpsState). */
export const radioSurveyBodySchema = z.object({ band: z.enum(["2g", "5g"]) });
/** POST /devices/:id/usb/apply: "Try again"; without `serial` for every board. */
export const usbApplyBodySchema = z.object({ serial: z.string().regex(/^[0-9A-Fa-f]{12}$/).optional() });

/** A place on the SD card: steps between "/", none of them empty, "." or "..", none that FAT would read as another one.
 * The device gets it without "/" at its ends: "logs/2027-01-01.log", "" for the card itself. */
const cardPath = z.string().max(200).refine((v) => !/[\\\x00-\x1f:*?"<>|]/.test(v)
  && !v.split("/").some((s, i, a) => /[. ]$/.test(s) || (s === "" && i > 0 && i < a.length - 1)), "a path on the card").transform((v) => v.replace(/^\/+|\/+$/g, ""));
/** Whether [path] is the track's folder or in it: where the device was. */
export const isTrackPath = (path: string): boolean => /^\/*track(\/|$)/i.test(path);
/** GET /devices/:id/storage → StorageList; /storage/file → the file; DELETE /storage/file. Files under track/: admins. */
export const storageListQuerySchema = z.object({
  dir: cardPath.default(""), from: z.coerce.number().int().min(0).optional(), max: z.coerce.number().int().min(1).max(200).optional(),
});
export const storageFileQuerySchema = z.object({ path: z.string().min(1).pipe(cardPath) });
/** POST /devices/:id/storage/format (admins); /storage/eject and /storage/mount take no body. */
export const storageFormatBodySchema = z.object({ confirm: z.literal("format") });

/** GET /devices/:id/boards/:serial/halow-channels?region=: without `region` that of the link, else of the device. */
export const boardChannelsQuerySchema = z.object({ region: z.string().regex(/^[A-Z]{2}$/, "a region such as US").optional() });

/** GET /devices/:id/track?from=&to=: where the device was (its reports' positions). */
export interface DeviceTrackPoint {
  t: string;
  lat: number;
  lon: number;
  accM: number | null;
}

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
  via: {
    deviceId: string; deviceName: string; serial: string | null; approved?: boolean;
    /** An admin approved this phone for the unit (not only reaching it first): pairing goes only through such a phone. */
    adminApproved?: boolean;
    /** The phone (or router) relays HaLowRouter signed calls (`node.sign`), and prepares its USB board over the console (`usb.pair`). */
    signs?: boolean;
    usbPair?: boolean;
    /** It holds firmware images from the server and uploads them to units (`node.blob`). */
    blob?: boolean;
  } | null;
  usbAttached: boolean;
  manageable: boolean;
  parentId: string | null;
  ip: string | null;
  link: NodeLink | null;
  battery: { pct: number | null; voltage: number | null } | null;
  temperatureC: number | null;
  /** `from`: the device or unit it has the position of (phone, host-fixed, shared), by name. */
  position: { lat: number; lon: number; source: PositionSource; at: string; from?: string | null } | null;
  fixedPosition: { lat: number; lon: number } | null;
  /** Interfaces, battery, GPS state and uptime from the unit's last clients list; null before HaLowRouter 1.8.1. */
  details: UnitDetails | null;
  /** How the server makes admin calls to the unit now, or why it cannot (`manageable` false). */
  manage: NodeManage;
  /** Signed management (HaLowRouter 1.9): the unit's key, what it says it can do, and a change waiting for its confirm. */
  mgmt: NodeMgmt;
  /**
   * The unit is reached through another unit's tunnel (HaLowRouter `caps.mgmt.tunnel`, its board on the phone's USB):
   * the UI says "through <relay.name>". null: directly (the phone's routed path, or the board on its USB).
   */
  relay?: { nodeId: string; name: string } | null;
  /** The job (network change, template, rollout…) the unit is in now, if any: no other change goes to it meanwhile. */
  job?: { id: string; kind: JobKind; state: JobState } | null;
  /**
   * The ESP32 device it is plugged into sets these parts of its configuration (rc32[].owns: "usb", "wifi", "halow"…):
   * locked here, "set by <device>: change the network there".
   */
  owns?: { deviceId: string; deviceName: string; parts: string[] } | null;
}

/**
 * Where a unit's position is from: its own receiver, the device it is on (`phone`; `host-fixed` when that one's place
 * is a typed one), typed here, or `shared`: what another unit's or device's clients list says of it.
 */
export const POSITION_SOURCES = ["gps", "phone", "fixed", "host-fixed", "shared"] as const;
export type PositionSource = (typeof POSITION_SOURCES)[number];

/* ---------------------------------------------------------------- signed management (HaLowRouter 1.9) */

/** What a unit's firmware says about signed management (`sys.caps.mgmt` in its status, MGMT.md §10). */
export interface MgmtCaps {
  api: number;
  sign: boolean;
  /** Secret fields may be sent AES-GCM encrypted. */
  enc: boolean;
  /** Commit-confirm: POST /api/config?confirm_s= with a revert timer. */
  confirm: boolean;
  /** POST /api/config/check. */
  check: boolean;
  /** `rev` in GET /api/config, `if_rev` on POST. */
  rev: boolean;
  /** Secrets masked in GET /api/config (`*_set` flags; "" on POST keeps one). */
  mask: boolean;
  /** Firmware updates wait for a verify and roll back without one. */
  fwVerify: boolean;
  /** HaLowRouter 1.10: it opens tunnels to other units for the server (MGMT.md §12). */
  tunnel: boolean;
  /** HaLowRouter 1.10: it takes a signed upload of a firmware image (POST /api/ota?size=&sha256=, MGMT.md §12). */
  ota: boolean;
}

/**
 * Why the server cannot make admin calls to a unit now (`NodeManage.reason`):
 * - `no_phone`: no phone reaches it;
 * - `phone_offline`: the phone it is reached through is not connected;
 * - `unpaired`: its firmware has signed management (1.9+) but the server holds no key for it yet: an admin pairs it;
 * - `key_mismatch`: the unit says it is not paired, or paired with another key: an admin pairs it again;
 * - `agent_unsigned`: the unit is paired, but the phone (or router) it is reached through cannot relay signed calls
 *   yet (no `node.sign` capability): update SegAP or segapd there;
 * - `fw_unsupported`: firmware before 1.9, not on a phone's USB: it answers admin calls from its uplink side only with
 *   remote admin on (for bench units), else it is read-only until it runs 1.9;
 * - `no_admin`: it refused admin calls (firmware not known, remote admin off).
 */
export const MANAGE_REASONS = ["no_phone", "phone_offline", "unpaired", "key_mismatch", "agent_unsigned", "fw_unsupported", "no_admin"] as const;
export type ManageReason = (typeof MANAGE_REASONS)[number];

export interface NodeManage {
  /**
   * How admin calls go: `signed` (the unit's management key, from any address), `basic` (the unit's admin login: a
   * board on a phone's USB, a unit not paired yet over USB, or a unit with remote admin on); null when they cannot.
   */
  path: "signed" | "basic" | null;
  /** Why not (`path` null); also set while `path` is `basic` for a unit that should be paired (`unpaired`, `key_mismatch`, `agent_unsigned`). */
  reason: ManageReason | null;
  /** The reason in words, for people. */
  message: string | null;
}

export const PENDING_STATES = ["applied", "rebooting", "verifying", "confirmed", "reverted", "failed", "cancelled"] as const;
export type PendingState = (typeof PENDING_STATES)[number];

/**
 * A change applied with a revert timer (commit-confirm) or a firmware install waiting for its verify, as the server
 * tracks it: `applied` (sent), `rebooting` (the unit restarts to apply it), `verifying` (the server reads the unit back
 * over the signed path; with `autoConfirm` it confirms once the unit shows the change), then `confirmed`, `reverted`
 * (the unit went back: its timer ran out, or an operator reverted), `failed` (not heard from in time to tell) or
 * `cancelled`.
 */
export interface NodePending {
  id: string;
  kind: "config" | "firmware";
  state: PendingState;
  autoConfirm: boolean;
  confirmS: number;
  /** When the unit reverts by itself, as the server estimates it (the unit's own count, `remainingS`, wins). */
  deadline: string;
  /** The unit's own seconds left (`sys.config_pending.remaining_s`, `GET /api/fwup` remaining_s), when read. */
  remainingS: number | null;
  /** The unit restarts to apply it. */
  reboot: boolean;
  /** The key paths changed (config). */
  paths: string[];
  /** firmware: the version installed, and the one before. */
  fwVersion: string | null;
  fwBefore: string | null;
  /** The server read the change back on the unit (it waits for a Confirm when `autoConfirm` is off). */
  verified: boolean;
  /** Unexpected restarts seen while it was pending. */
  reboots: number;
  message: string | null;
  createdAt: string;
  finishedAt: string | null;
  user: { id: string; username: string } | null;
}

export interface NodeMgmt {
  /** The firmware has signed management (`sys.caps.mgmt`, GET /api/mgmt, or the clients sharing says so). */
  capable: boolean;
  caps: MgmtCaps | null;
  /** The server holds a key for the unit. */
  paired: boolean;
  kid: string | null;
  pairedAt: string | null;
  /** What the unit itself last said: paired or not, its key id, when (null: not read yet). */
  unit: { paired: boolean; kid: string | null; at: string } | null;
  /** Pairing over HaLow with the admin login (MGMT.md §6 rule 4): allowed on the unit, and open now (30 minutes after a boot). */
  parentPair: { enabled: boolean; open: boolean; remainingS: number } | null;
  /** Signature failures the unit counted (`sys.mgmt.auth_fail`). */
  authFail: number | null;
  /** The unit runs its factory admin password (`sys.default_pass`). */
  defaultPass: boolean | null;
  /** The unit holds a saved change it applies at its next restart. */
  restartPending: boolean;
  /** The change waiting for its confirm, or the firmware waiting for its verify; null when none. */
  pending: NodePending | null;
  /** Firmware update state (`GET /api/fwup`), as last read: progress and the verify window. */
  fwup: NodeFwup | null;
}

/** A unit's online update (HaLowRouter GET /api/fwup), as last read. */
export interface NodeFwup {
  installed: string | null;
  latest: string | null;
  newer: boolean | null;
  /** idle, checking, downloading, flashing, rebooting, error */
  state: string | null;
  installing: string | null;
  done: number | null;
  total: number | null;
  error: string | null;
  /** 1.9: the running image waits for its verify; rolls back after `remainingS`. */
  pendingVerify: boolean | null;
  remainingS: number | null;
  /** 1.9: what became of the last image on trial ("kept 1.9.0 (healthy for 60 s)", a rollback…). */
  verifyNote?: string | null;
  at: string;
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

const confirmS = z.number().int().min(CONFIRM_S_MIN).max(CONFIRM_S_MAX);

export const nodeConfigPutSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  baseRev: z.string().max(128).optional(),
  apply: z.boolean().optional(),
  comment: z.string().max(500).optional(),
  /** The guard rules (GuardHit.rule) the operator acknowledged: a change that hits one not listed is refused (409 guard_unacknowledged). */
  acknowledge: z.array(z.enum(GUARD_RULES)).max(GUARD_RULES.length).optional(),
  /**
   * Revert timer in seconds (60-900) for a unit with commit-confirm: it reverts by itself unless the change is
   * confirmed. Default: CONFIRM_S_DEFAULT when a guard rule is hit, else none.
   */
  confirmS: confirmS.optional(),
  /** With a revert timer: the server confirms once it read the change back (default), or false: an operator confirms. */
  autoConfirm: z.boolean().optional(),
});

/** POST /nodes/:id/join: the unit becomes a client of the HaLow network of the access point [apId]; its password stays inside the server. */
export const nodeJoinSchema = z.object({
  apId: z.string().uuid(),
  comment: z.string().max(500).optional(),
  /** Rules beyond the ones joining stands for (halow-radio, halow-bases, uplinks). */
  acknowledge: z.array(z.enum(GUARD_RULES)).max(GUARD_RULES.length).optional(),
  confirmS: confirmS.optional(),
});

/** POST /nodes/:id/config/check: what a save would send and the unit's own validator's answer, without saving. */
export const nodeConfigCheckSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  baseRev: z.string().max(128).optional(),
});
export interface NodeConfigCheck {
  /** The unit's validator (POST /api/config/check, 1.9); null when it was not asked (older firmware, not reachable). */
  ok: boolean | null;
  errors: string[];
  warnings: string[];
  /** Why the unit was not asked (`ok` null). */
  unitSkipped: string | null;
  /** The key paths that differ from the stored configuration, and those the edit removes (a save cannot remove a key). */
  changed: string[];
  removed: string[];
  /** The key paths a save sends: everything that changed (signed: a partial document), or the whole document (older firmware). */
  sends: "partial" | "whole";
  sent: string[];
  /** The guard rules the change hits: each needs an acknowledgement, and the change goes with a revert timer. */
  guard: GuardHit[];
  /** The revert timer a save would use by default, or null (none: no guard rule hit, or the unit has no commit-confirm). */
  confirmS: number | null;
  /** Problems the server's own field checks found (the schema of the unit's firmware): advice, the unit decides. */
  local: string[];
}
export interface NodeConfigPutResult {
  rev: string;
  message: string;
  /** The key paths sent. */
  paths: string[];
  /** The change waiting for its confirm (a revert timer), or null. */
  pending: NodePending | null;
  /** The unit applies the change at its next restart. */
  restartPending: boolean;
}

/** POST /nodes/:id/pair (admins): pair the unit, through a phone an admin approved for it. */
export const nodePairSchema = z.object({
  /** While the unit runs its factory admin password, set a random one (default true). */
  setLogin: z.boolean().optional(),
});
export interface NodePairResult {
  node: NodeSummary;
  kid: string;
  /** How the pairing request was admitted: the unit's admin login (`basic`), or signed with the key it replaces. */
  method: "basic" | "signed";
  /** The admin login: a random one was set (`generated`), the unit's was kept, setting one failed; null: not asked. */
  login: "generated" | "kept" | "failed" | null;
  message: string;
}
/**
 * POST /nodes/:id/prepare (admins): prepare the RC32 on a phone's (or router's) USB for management over its console
 * (`usb.pair`): pair it with this server (1.9+), a new random admin password, a new random rescue AP password, automatic
 * updates. Through an agent with the capability `usb.pair` that an admin approved for the unit.
 */
export const nodePrepareSchema = z.object({
  pair: z.boolean().optional(),
  setAdminPass: z.boolean().optional(),
  setApPass: z.boolean().optional(),
  autoUpdate: z.boolean().nullable().optional(),
});
export interface NodePrepareResult {
  node: NodeSummary;
  /** The key id when it was paired, else null (`pairSkipped` says why). */
  kid: string | null;
  fw: string | null;
  pairSkipped: string | null;
  config: { keys: string[]; applied: boolean | null; reboot: boolean | null; error: string | null } | null;
  /** The server keeps the new admin login / AP password (encrypted). */
  login: "set" | null;
  apPass: "set" | null;
  message: string;
}
/** POST /nodes/:id/unpair (admins): `confirm` is the unit's name, typed. `forgetOnly`: forget the key without asking the unit (a unit reset or replaced). */
export const nodeUnpairSchema = z.object({ confirm: z.string().min(1).max(80), forgetOnly: z.boolean().optional() });
/** POST /nodes/:id/login (admins): set a new random admin password on the unit (signed, encrypted) and keep it as its login. */
export const nodeLoginRotateSchema = z.object({ confirm: z.literal(true) });
/** POST /nodes/:id/config/revert: `confirm` true, typed by the UI's dialog. */
export const nodeRevertSchema = z.object({ confirm: z.literal(true) });

export const NODE_ACTIONS = [
  "reboot", "ping", "scan", "scan-start", "scan-results", "wifi-scan", "log", "log-clear", "fwup-status", "fwup-check", "fwup-install",
  "fwup-confirm", "uplink-use", "mesh-use", "halow-switch", "gps-probe", "display", "lora-ping", "lora-cmd", "lora-advert", "factory-reset",
] as const;
export type NodeAction = (typeof NODE_ACTIONS)[number];

/**
 * What each action is: who may run it, whether it is audited as dangerous, what it needs. `factory-reset` needs the
 * unit's name typed (`confirm`); a USB flash mode is never offered remotely.
 */
export const NODE_ACTION_INFO: Record<NodeAction, { label: string; role: "operator" | "admin"; danger: boolean; needsMgmt?: boolean }> = {
  reboot: { label: "Restart", role: "operator", danger: true },
  ping: { label: "Ping from the unit", role: "operator", danger: false },
  scan: { label: "HaLow scan", role: "operator", danger: false },
  "scan-start": { label: "Start a HaLow scan", role: "operator", danger: false },
  "scan-results": { label: "HaLow scan results", role: "operator", danger: false },
  "wifi-scan": { label: "Wi-Fi scan", role: "operator", danger: false },
  log: { label: "System log", role: "operator", danger: false },
  "log-clear": { label: "Clear the log", role: "operator", danger: true },
  "fwup-status": { label: "Firmware update state", role: "operator", danger: false },
  "fwup-check": { label: "Check for a firmware update", role: "operator", danger: false },
  "fwup-install": { label: "Install firmware", role: "operator", danger: true },
  "fwup-confirm": { label: "Keep the new firmware", role: "operator", danger: true, needsMgmt: true },
  "uplink-use": { label: "Use an uplink now", role: "operator", danger: true },
  "mesh-use": { label: "Use a mesh gateway now", role: "operator", danger: true },
  "halow-switch": { label: "Move to a BASE now", role: "operator", danger: true },
  "gps-probe": { label: "Look for the GPS receiver", role: "operator", danger: false },
  display: { label: "Display command", role: "operator", danger: false },
  "lora-ping": { label: "LoRa ping", role: "operator", danger: false },
  "lora-cmd": { label: "Command over the LoRa link", role: "operator", danger: true },
  "lora-advert": { label: "Send the MeshCore advert", role: "operator", danger: false },
  "factory-reset": { label: "Factory reset", role: "admin", danger: true },
};

const actionArg = z.union([z.string().max(200), z.number(), z.boolean()]);
export const nodeActionSchema = z.object({
  action: z.enum(NODE_ACTIONS),
  args: z.record(z.string().max(32), actionArg).optional(),
  /** factory-reset: the unit's name, typed. */
  confirm: z.string().max(80).optional(),
});

/** GET /nodes/:id/channels?region=: the HaLow channels of a region, from the unit (`unit`) or the server's copy of the firmware's table (`table`). */
export interface HalowChannels {
  region: string;
  source: "unit" | "table";
  channels: { ch: number; bw: number; freqKhz: number | null; eirpDbm: number | null }[];
}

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
  phone: {
    batteryPct: number | null; charging: boolean | null; appVersion: string | null; model: string | null; platform: Platform;
    /** ESP32 devices: its uplinks, its networks on each radio and port, and its network ports, as it reported them. */
    uplinks?: UplinkTelemetry[]; segments?: SegmentTelemetry[]; ports?: PortTelemetry[];
  } | null;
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
  /** A second way to a node that has its place already (a board on USB that is also in a HaLow network): dashed, no layout. */
  extra?: boolean;
  /** usb: the board gives internet to the device (wan) or gets it from there (lan). */
  role?: "wan" | "lan" | null;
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
  /**
   * HaLow boards on a device's USB. Optional, as every key added here must be: stored settings that don't parse count as
   * the defaults. giveLogins (default true): devices can get the logins the server keeps (services/boardLogins.ts).
   */
  boards: z.object({ giveLogins: z.boolean().default(true) }).optional(),
});
export type Settings = z.infer<typeof settingsSchema>;

export type LiveMessage =
  | { type: "device"; device: DeviceSummary }
  | { type: "node"; node: NodeSummary }
  | { type: "telemetry"; deviceId: string; at: string }
  | { type: "audit"; entry: AuditEntry }
  /** A job started, moved on or ended (GET /jobs/:id has its units). */
  | { type: "job"; job: JobSummary };

export type { Location, Platform };

/* ---------------------------------------------------------------- Phase 2: maps and signal by location */

export interface GeoMap {
  nodes: { id: string; name: string; lat: number; lon: number; source: string; parentId: string | null; link: NodeLink | null;
    halowMode: string | null; online: boolean; fixed: boolean }[];
  /** Enrolled devices with a position: phones (their fix) and routers (`source` "fixed": typed there; "gps", "board": a receiver's). */
  phones: { id: string; name: string; lat: number; lon: number; online: boolean; at: string | null; platform: Platform; source?: string | null }[];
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
