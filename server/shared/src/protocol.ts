/*
 * SegAP agent protocol, version 1 (see server/PROTOCOL.md). These schemas validate what the agent sends;
 * unknown keys are dropped (the format grows on both sides).
 */
import { z } from "zod";
import { linuxUsersReportSchema } from "./linuxusers.js";
import { aclStatusSchema } from "./policy.js";

export const PROTO_VERSION = 1;

const epochMs = z.number().int().nonnegative();

export const engineStateSchema = z.enum(["STOPPED", "STARTING", "RUNNING", "FAILED", "UNKNOWN"]);
export type EngineState = z.infer<typeof engineStateSchema>;

export const errorCodeSchema = z.enum([
  "unknown_op", "invalid", "conflict", "busy", "unavailable", "timeout", "failed", "forbidden",
]);

/* ---------------------------------------------------------------- enrollment */

/**
 * What runs the agent: the SegAP app on Android (the default when left out), or segapd on an OpenWrt router
 * (P5). A router sends `model` = its board name, `appVersion` = segapd's version, `appCode` 0, no `android`.
 */
export const PLATFORMS = ["android", "openwrt"] as const;
export const platformSchema = z.enum(PLATFORMS);
export type Platform = z.infer<typeof platformSchema>;

/** Optional device fields of enroll and hello for routers: the platform, the OS and the CPU architecture. */
const platformFields = {
  platform: platformSchema.optional(),
  /** e.g. "OpenWrt 22.03.4 r20123 / GL 4.3.31". */
  os: z.string().max(120).optional(),
  /** e.g. "mipsel_24kc". */
  arch: z.string().max(40).optional(),
};

export const enrollRequestSchema = z.object({
  code: z.string().min(4).max(64),
  device: z.object({
    name: z.string().max(80).optional(),
    model: z.string().max(80).optional(),
    android: z.string().max(20).optional(),
    appVersion: z.string().max(20).optional(),
    appCode: z.number().int().optional(),
    root: z.boolean().optional(),
    /** The device's own MAC (NODE-NAMING.md): the router node's name at enrollment. */
    mac: z.string().regex(/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i).optional().catch(undefined),
    ...platformFields,
    /** Accepted here too; `needsTailnet` at the top level is the documented place. */
    needsTailnet: z.boolean().optional(),
  }),
  /**
   * P5b: a router without Tailscale of its own asks for a single-use key to join the tailnet (`tailscale` in the
   * answer). Only for platform "openwrt"; anything else gets `tailscale: null` with a reason.
   */
  needsTailnet: z.boolean().optional(),
});
export type EnrollRequest = z.infer<typeof enrollRequestSchema>;

/**
 * P5b: the router-level Tailscale login in the enroll answer. `authKey`: single use, pre-approved, expires within
 * 1 h, in this answer only (never stored or logged by the server). `hostname`: a suggestion (the device's name as a
 * machine name). `server`: this server on the tailnet, to connect by address when the router cannot resolve
 * `*.ts.net` (TLS SNI and Host = `name`).
 */
export interface EnrollTailscale {
  authKey: string;
  tags: string[];
  expiresAt: string;
  hostname: string;
  server: { name: string; ips: string[] };
}

export interface EnrollResponse {
  deviceId: string;
  token: string;
  serverName: string;
  /** Only when the request had needsTailnet: the key, or null (enrollment still done) with `tailscaleReason`. */
  tailscale?: EnrollTailscale | null;
  /** Only with `tailscale: null`: why there is no key. */
  tailscaleReason?: string;
}

/**
 * P5b: the public enrollment endpoint, published through Tailscale Funnel when an admin turns it on (Admin →
 * Tailscale): `POST https://<server>.ts.net:8443/api/v1/agent/enroll`, the same request and answer as
 * `POST /agent/v1/enroll` on the tailnet. Its full URL is the enrollment link's `p=`.
 */
export const PUBLIC_ENROLL_PORT = 8443;
export const PUBLIC_ENROLL_PATH = "/api/v1/agent/enroll";

/* ---------------------------------------------------------------- telemetry */

export const phoneClientSchema = z.object({
  mac: z.string(),
  groupId: z.string().nullish(),
  ip: z.string().nullish(),
  hostname: z.string().nullish(),
  rssi: z.number().int().nullish(),
  linkDownKbps: z.number().nullish(),
  linkUpKbps: z.number().nullish(),
  uploadBytes: z.number().nullish(),
  downloadBytes: z.number().nullish(),
  uploadRate: z.number().nullish(),
  downloadRate: z.number().nullish(),
  connectedSince: z.number().nullish(),
  /** ESP32 devices: the radio or port it is on (a carrier of esp32Config.ts: radio0, eth…). */
  on: z.string().max(32).nullish(),
});
export type PhoneClient = z.infer<typeof phoneClientSchema>;

export const engineSchema = z.object({
  state: engineStateSchema,
  backend: z.string().nullish(),
  profileId: z.string().nullish(),
  ssid: z.string().nullish(),
  channel: z.number().int().nullish(),
  frequencyMhz: z.number().int().nullish(),
  iface: z.string().nullish(),
  upstream: z.string().nullish(),
  reason: z.string().nullish(),
});

export const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  accM: z.number().nonnegative().nullish(),
  altM: z.number().nullish(),
  time: epochMs.nullish(),
  /**
   * "fixed": a router's configured position (its config's `location`); "gps": its own receiver; "board": the receiver
   * of a HaLow board on its USB (`from`: the board's serial). Absent on phones (a fix of the phone).
   */
  source: z.string().max(16).nullish(),
  from: z.string().max(32).nullish(),
  speedKmh: z.number().nullish(),
  courseDeg: z.number().nullish(),
  hdop: z.number().nullish(),
  sats: z.number().int().nullish(),
});
export type Location = z.infer<typeof locationSchema>;

export const batterySchema = z.object({
  pct: z.number().min(0).max(100).nullish(),
  charging: z.boolean().nullish(),
  tempC: z.number().nullish(),
});

export const phoneTelemetrySchema = z.object({
  configRev: z.string().nullish(),
  engine: engineSchema.nullish(),
  clients: z.array(phoneClientSchema).max(256).default([]),
  battery: batterySchema.nullish(),
  location: locationSchema.nullish(),
});
export type PhoneTelemetry = z.infer<typeof phoneTelemetrySchema>;

/** Raw board JSON: parsed server-side (see api/src/halow.ts). */
const rawJson = z.record(z.string(), z.unknown());

export const RC32_LOGIN_STATES = ["ok", "unknown", "refused", "asked", "locked"] as const;
export type Rc32LoginState = (typeof RC32_LOGIN_STATES)[number];

export const rc32TelemetrySchema = z.object({
  linkId: z.string(),
  serial: z.string().nullish(),
  name: z.string().nullish(),
  mode: z.string().nullish(),
  iface: z.string().nullish(),
  ip: z.string().nullish(),
  /** The phone's own address on the link. */
  phoneIp: z.string().nullish(),
  up: z.boolean().nullish(),
  error: z.string().nullish(),
  statusAt: epochMs.nullish(),
  status: rawJson.nullish(),
  clientsAt: epochMs.nullish(),
  clients: rawJson.nullish(),
  /* ESP32 devices 0.3: */
  /** The place it is plugged in: "main", "hub 2"… */
  where: z.string().max(16).nullish(),
  /** The parts of its configuration the device sets ("usb", "wifi", "halow"…): nobody else changes them. */
  owns: z.array(z.string().max(32)).max(8).nullish(),
  /** The device's login to it; "asked": it asked this server, "locked": the board refuses logins for a while. */
  login: z.enum(RC32_LOGIN_STATES).nullish().catch(undefined),
  /** What the configuration wants of it is not on it yet. */
  pending: z.boolean().nullish(),
  /** Why the board refused its settings or went back from them (not sent again until `usb.apply`). */
  failed: z.string().max(200).nullish(),
  /** It still has the factory's admin password. */
  factoryLogin: z.boolean().nullish(),
});
export type Rc32Telemetry = z.infer<typeof rc32TelemetrySchema>;

/* Router telemetry (P5): optional, sent by segapd only. */

/** One Wi-Fi radio of the router. */
export const routerRadioSchema = z.object({
  name: z.string().max(32),
  /** "2g" | "5g". */
  band: z.string().max(8).nullish(),
  channel: z.number().int().nullish(),
  /** The radio also carries a Wi-Fi uplink (repeater): its channel follows that network's. */
  sharedWithUplink: z.boolean().nullish(),
  up: z.boolean().nullish(),
  /* ESP32 devices 0.3 (`name` = the carrier: radio0, wifi:<linkId>): */
  id: z.string().max(32).nullish(),
  /** "ESP32-C6", and its firmware. */
  chip: z.string().max(24).nullish(),
  fw: z.string().max(24).nullish(),
  /** What the radio can do. */
  bands: z.array(z.enum(["2g", "5g"])).max(2).nullish(),
  /** How many networks it can carry. */
  nets: z.number().int().nullish(),
});
export type RouterRadioTelemetry = z.infer<typeof routerRadioSchema>;

/** One network on one radio or port of an ESP32 device (a subnet of its own). */
export const segmentSchema = z.object({
  /** The network's id. */
  group: z.string().max(64),
  /** The carrier. */
  on: z.string().max(32),
  cidr: z.string().max(64),
  gateway: z.string().max(64).nullish(),
  ssid: z.string().max(64).nullish(),
  channel: z.number().int().nullish(),
  up: z.boolean().nullish(),
  /** It has the network's own addresses (the others get a /26 the device picks). */
  first: z.boolean().nullish(),
  clients: z.number().int().nullish(),
  problem: z.string().max(200).nullish(),
});
export type SegmentTelemetry = z.infer<typeof segmentSchema>;

/** A network port of an ESP32 device: eth, usbeth, usbport. */
export const portSchema = z.object({
  name: z.string().max(32),
  model: z.string().max(80).nullish(),
  present: z.boolean(),
  up: z.boolean().nullish(),
  role: z.enum(["off", "wan", "lan"]).nullish(),
  /** usbport: what the main USB-C port is now (console, boards, network). */
  use: z.string().max(16).nullish(),
  mbit: z.number().nullish(),
  mac: z.string().max(32).nullish(),
  error: z.string().max(200).nullish(),
});
export type PortTelemetry = z.infer<typeof portSchema>;

/** The GPS receiver on an ESP32 device's own pins; also the answer of `gps.look`. */
export const gpsStateSchema = z.object({
  /** off, looking, none (no receiver answers), no-fix, fix. */
  state: z.string().max(16),
  sats: z.number().int().nullish(),
  hdop: z.number().nullish(),
  fixAgeS: z.number().nullish(),
  error: z.string().max(200).nullish(),
});
export type GpsState = z.infer<typeof gpsStateSchema>;

/** ESP32 devices 0.4, `router.update` in every report: the radio's firmware, and what its look for updates came to. */
export const updateTelemetrySchema = z.object({
  /** As release files name it: "osptek-p4c5-rev1". */
  board: z.string().max(64).nullish(),
  radio: z.object({
    chip: z.string().max(16).nullish(),
    /** Build of its firmware; 0: one from before ours. */
    build: z.number().int().nonnegative().nullish(),
    wanted: z.number().int().nonnegative().nullish(),
    needed: z.boolean().nullish(),
    problem: z.string().max(200).nullish(),
  }).nullish(),
  auto: z.string().max(16).nullish(),
  /** The switch "Firmware from the management server" is on there. */
  serverAllowed: z.boolean().nullish(),
  /** Why nothing installs itself now. */
  blocked: z.string().max(200).nullish(),
  /** A version newer than the running one. */
  newer: z.string().max(40).nullish(),
  last: z.object({
    at: epochMs.nullish(), ok: z.boolean().nullish(), automatic: z.boolean().nullish(), what: z.string().max(16).nullish(), source: z.string().max(16).nullish(),
    from: z.string().max(40).nullish(), to: z.string().max(40).nullish(), message: z.string().max(200).nullish(),
  }).nullish(),
});
export type UpdateTelemetry = z.infer<typeof updateTelemetrySchema>;

/** One value of a sensor: a number, yes or no, or a text. */
export const thingValueSchema = z.object({
  name: z.string().max(32), value: z.union([z.number(), z.boolean(), z.string().max(64)]).nullable(), unit: z.string().max(16).nullish(), ageS: z.number().nullish(),
});
/** A sensor, button or switch that an ESP32 device hears (0.4: over ESP-NOW). */
export const thingSchema = z.object({
  id: z.string().max(32),
  via: z.string().max(16),
  name: z.string().max(64).nullish(),
  listed: z.boolean().default(false),
  format: z.string().max(16).nullish(),
  fields: z.string().max(200).nullish(),
  /** Encrypted: nobody else can have sent it. */
  secure: z.boolean().nullish(),
  key: z.boolean().nullish(),
  /** Its user allowed switching it from here. */
  send: z.boolean().nullish(),
  everyMin: z.number().int().nonnegative().nullish(),
  silent: z.boolean().nullish(),
  why: z.string().max(200).nullish(),
  rssi: z.number().nullish(),
  battery: z.number().nullish(),
  lastS: z.number().nullish(),
  heard: z.number().nullish(),
  lost: z.number().nullish(),
  /** Left out in reports while nobody looks. */
  values: z.array(thingValueSchema).max(32).nullish(),
});
export type Thing = z.infer<typeof thingSchema>;
export const thingServiceSchema = z.object({
  via: z.string().max(16),
  title: z.string().max(40).nullish(),
  mode: z.string().max(16).nullish(),
  /** off, no_radio, waiting, radio_old, paused, starting, running, failed. */
  state: z.string().max(16),
  why: z.string().max(200).nullish(),
  /** How long unknown devices may still appear. */
  pairingS: z.number().nullish(),
  mac: z.string().max(32).nullish(),
  channel: z.number().int().nullish(),
  formats: z.array(z.string().max(16)).max(16).nullish(),
  heard: z.number().nullish(),
  lost: z.number().nullish(),
  sent: z.number().nullish(),
  failed: z.number().nullish(),
  clientKey: z.boolean().nullish(),
});
export type ThingService = z.infer<typeof thingServiceSchema>;
/** `things.list`, and `router.things` in telemetry (at most 64 devices). */
export const thingsSchema = z.object({
  services: z.array(thingServiceSchema).max(8).default([]),
  devices: z.array(thingSchema).max(128).default([]),
  more: z.boolean().nullish(),
});
export type Things = z.infer<typeof thingsSchema>;

export const routerTelemetrySchema = z.object({
  uptimeS: z.number().nonnegative().nullish(),
  memAvailMB: z.number().nonnegative().nullish(),
  flashFreeKB: z.number().nonnegative().nullish(),
  /** SegAP's storage (an SD card or USB drive) when there is one. */
  storage: z.object({
    path: z.string().max(200),
    freeMB: z.number().nonnegative().nullish(),
    totalMB: z.number().nullish(),
    /** ESP32 devices: the card's state (READY, NONE, ERROR…) and why. */
    state: z.string().max(16).nullish(),
    error: z.string().max(200).nullish(),
  }).nullish(),
  radios: z.array(routerRadioSchema).max(8).default([]),
  /** The warnings of the router's own status page, e.g. a network whose devices it can't keep apart. */
  warnings: z.array(z.string().max(1000)).max(32).nullish(),
  /* ESP32 devices 0.3: */
  segments: z.array(segmentSchema).max(32).nullish(),
  ports: z.array(portSchema).max(4).nullish(),
  gps: gpsStateSchema.nullish(),
  /** 1, 2: it runs without its optional parts after repeated crashes; 0 or absent: normally. */
  safeMode: z.number().int().nullish(),
  /** The last crash in one line, until it is erased. */
  crash: z.string().max(200).nullish(),
  /* ESP32 devices 0.4; what can't be read costs nobody the rest of the report: */
  update: updateTelemetrySchema.nullish().catch(undefined),
  things: thingsSchema.nullish().catch(undefined),
});
export type RouterTelemetry = z.infer<typeof routerTelemetrySchema>;

/**
 * One of the router's uplinks (a netifd interface: wan, wwan, tethering, modem_*…; on an ESP32 device wifi, eth,
 * usbeth, usbport, and a HaLow board as `usb.<linkId>` with `link`, which its configuration calls `usb:<linkId>`).
 */
export const uplinkTelemetrySchema = z.object({
  name: z.string().max(32),
  device: z.string().max(32).nullish(),
  up: z.boolean(),
  gateway: z.string().max(64).nullish(),
  metric: z.number().int().nullish(),
  /** The uplink reaches the internet (segapd's check), when known. */
  internet: z.boolean().nullish(),
  /** Its own address, when known. */
  ip: z.string().max(64).nullish(),
  /* ESP32 devices 0.3: */
  /** The USB link's id, for an uplink that is a HaLow board. */
  link: z.string().max(16).nullish(),
  label: z.string().max(80).nullish(),
  /** ACTIVE, READY, CHECKING, DOWN…: as the device's page says it. */
  state: z.string().max(16).nullish(),
  /** The internet goes through it now. */
  current: z.boolean().nullish(),
  /** Chosen with "Use now" (uplink.use). */
  pinned: z.boolean().nullish(),
  rttMs: z.number().nullish(),
  sinceS: z.number().nullish(),
});
export type UplinkTelemetry = z.infer<typeof uplinkTelemetrySchema>;

/**
 * The Tailscale node SegAP runs for one network (P3: a network with an exit node or a shared subnet). `state` is
 * tailscaled's BackendState (NeedsLogin, NeedsMachineAuth, Running, Stopped, Starting, NoState) or segapd's own
 * ("unavailable": no binary, not enough memory…). `authUrl`: the login link while it waits for a login.
 */
export const tsNodeTelemetrySchema = z.object({
  group: z.string().max(64),
  state: z.string().max(40),
  /** The node's stable ID (tailscaled's Self.ID), when known: removing the device can remove the machine by it. */
  nodeId: z.string().max(64).nullish(),
  hostname: z.string().max(80).nullish(),
  ip: z.string().max(64).nullish(),
  authUrl: z.string().max(400).nullish(),
  exit: z.object({
    ip: z.string().max(64).nullish(),
    name: z.string().max(80).nullish(),
    online: z.boolean().nullish(),
    active: z.boolean().nullish(),
  }).nullish(),
  subnet: z.object({ cidr: z.string().max(64).nullish(), approved: z.boolean().nullish() }).nullish(),
  /** ESP32 devices 0.3 (cap ts.routes): every subnet it offers, the boards' ones too. */
  routes: z.array(z.object({ cidr: z.string().max(64), approved: z.boolean().nullish() })).max(16).nullish(),
  version: z.string().max(40).nullish(),
  memMB: z.number().nonnegative().nullish(),
  /** Why the node is not running, when segapd knows (e.g. "not enough memory for another Tailscale node"). */
  error: z.string().max(400).nullish(),
});
export type TsNodeTelemetry = z.infer<typeof tsNodeTelemetrySchema>;

const telemetryBody = {
  time: epochMs,
  watch: z.boolean().optional(),
  phone: phoneTelemetrySchema,
  rc32: z.array(rc32TelemetrySchema).max(8).default([]),
  /** Routers only (P5). */
  router: routerTelemetrySchema.nullish(),
  uplinks: z.array(uplinkTelemetrySchema).max(16).nullish(),
  /** Per-network Tailscale nodes (routers; phones may send it later). */
  ts: z.array(tsNodeTelemetrySchema).max(16).nullish(),
  /** The access policy share the device applied (cap "acl"; ACCESS-POLICY.md "What devices report"). */
  acl: aclStatusSchema.nullish(),
};

export const telSchema = z.object({ t: z.literal("tel"), seq: z.number().int().nonnegative(), ...telemetryBody });
export type Tel = z.infer<typeof telSchema>;

/** `status.get` answer: a tel without t/seq. */
export const statusSnapshotSchema = z.object(telemetryBody);
export type StatusSnapshot = z.infer<typeof statusSnapshotSchema>;

export const telBatchSchema = z.object({
  t: z.literal("tel.batch"),
  items: z.array(telSchema.omit({ t: true }).extend({ t: z.literal("tel").optional() })).max(300),
});

/* ---------------------------------------------------------------- hello / evt / res */

export const helloSchema = z.object({
  t: z.literal("hello"),
  proto: z.number().int(),
  time: epochMs.optional(),
  app: z.object({ version: z.string().max(20), code: z.number().int().optional() }),
  device: z.object({
    model: z.string().max(80).optional(),
    android: z.string().max(20).optional(),
    root: z.boolean().optional(),
    name: z.string().max(80).optional(),
    /** The device's own MAC (a router's LAN MAC, a phone's Wi-Fi MAC): its Tailscale machines' names (NODE-NAMING.md). */
    mac: z.string().regex(/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i).optional().catch(undefined),
    ...platformFields,
  }).default({}),
  caps: z.array(z.string().max(32)).max(64).default([]),
  configRev: z.string().max(128).nullish(),
  /** Linux boards: SegAP's two accounts (linuxusers.ts); one that can't be read never costs the board its connection. */
  linuxUsers: linuxUsersReportSchema.nullish().catch(undefined),
});
export type Hello = z.infer<typeof helloSchema>;

export const evtSchema = z.object({
  t: z.literal("evt"),
  time: epochMs.optional(),
  kind: z.string().max(64),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type Evt = z.infer<typeof evtSchema>;

export const resSchema = z.object({
  t: z.literal("res"),
  id: z.string().max(64),
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.object({
    code: z.string().max(32),
    message: z.string().max(4000).default(""),
    details: z.unknown().optional(),
  }).optional(),
});
export type Res = z.infer<typeof resSchema>;

export const agentMessageSchema = z.discriminatedUnion("t", [
  helloSchema, telSchema, telBatchSchema, evtSchema, resSchema,
]);
export type AgentMessage = z.infer<typeof agentMessageSchema>;

/* ---------------------------------------------------------------- server → agent */

export interface Welcome {
  t: "welcome";
  deviceId: string;
  name: string;
  time: number;
  telemetry: { intervalS: number; watchIntervalS: number; location: boolean };
  /** This server and what it can do for the device (absent: a server from before ESP32 0.3). */
  server?: { version: string; features: ServerFeature[] };
}

/**
 * login.ask: answers `rc32.login.wanted`; segments: counts reported segments to their network; esp32.v03: knows the 0.3 configuration;
 * updates: answers `updates.look` and hands out firmware.
 */
export const SERVER_FEATURES = ["login.ask", "segments", "esp32.v03", "updates"] as const;
export type ServerFeature = (typeof SERVER_FEATURES)[number];

/**
 * Requests. `ts.authkey` `{ group, key }`: log that network's Tailscale node in with a one-off auth key (never
 * stored or logged by the agent); `ts.logout` `{ group }`: log it out (its state is removed). Both need the cap
 * "tailscale-nodes" (segapd, P5).
 */
export type AgentOp =
  | "config.get" | "config.put" | "profile.select" | "hotspot.start" | "hotspot.stop" | "network.enable"
  | "status.get" | "watch.set" | "logs.get" | "diag.ping" | "node.http" | "rc32.login.set"
  | "ts.authkey" | "ts.logout" | "usb.pair"
  | "segapd.upgrade" | "segapd.upgrade.status" | "segapd.releases"
  | "node.confirm.arm" | "node.confirm.cancel" | "node.blob.put" | "node.blob.drop"
  | "linux.passwd.set"
  | Esp32Op;

/** The requests only ESP32 devices answer (ESP32_OP_INFO: who may ask, and the cap each needs). */
export const ESP32_OPS = [
  "diag.console", "diag.coredump", "segapd.install", "segapd.confirm", "segapd.back",
  "uplink.use", "uplink.fault", "port.look", "radio.survey", "gps.look",
  "storage.list", "storage.read", "storage.delete", "storage.eject", "storage.mount", "storage.format",
  "usb.apply", "rc32.login.none",
  "updates.offer", "updates.image", "updates.get", "updates.check", "updates.install",
  "things.list", "things.pair", "things.add", "things.set", "things.send", "things.forget",
] as const;
export type Esp32Op = (typeof ESP32_OPS)[number];

/**
 * The capability (hello `caps`) of an agent that relays HaLowRouter signed management: `node.http` takes
 * `headers: { "X-HLR-Auth" }` and returns the reply's X-HLR-* headers in `result.headers` (MGMT.md §11).
 */
export const CAP_NODE_SIGN = "node.sign";

/**
 * The capability of an agent that prepares the RC32 on its USB for management over the board's console (`usb.pair`:
 * a rooted phone with SegAP, or segapd): pairs it with the server's key (HaLowRouter 1.9), sets a new admin password,
 * a new rescue AP password and automatic updates.
 */
export const CAP_USB_PAIR = "usb.pair";

/**
 * The capability of an agent that relays a call through a HaLowRouter tunnel (`node.http` target `{ via, ip, port }`,
 * PROTOCOL.md "Tunnels"; HaLowRouter `caps.mgmt.tunnel`): it connects to the via unit (the board on one of its USB
 * links) at the lease's port, sends `HLRT1 <token> <ip> <port>`, and relays the signed request over that stream.
 */
export const CAP_NODE_TUNNEL = "node.tunnel";

/**
 * The capability of an agent that holds confirms the server signed in advance and delivers them itself when it loses
 * the server (`node.confirm.arm` / `node.confirm.cancel`, PROTOCOL.md "Pre-signed confirms").
 */
export const CAP_NODE_CONFIRM = "node.confirm";

/**
 * The capability of an agent that holds firmware images the server hands it in pieces (`node.blob.put` /
 * `node.blob.drop`) and uploads one to a unit as a signed multipart POST /api/ota (`node.http` with `bodyBlob`;
 * PROTOCOL.md "Firmware images from the server"; HaLowRouter 1.10 `caps.mgmt.ota`).
 */
export const CAP_NODE_BLOB = "node.blob";

/** The 2.4 GHz channel may be 0 (automatic) and its width left as the radio is set (`keepWidth24`). */
export const CAP_AUTO24 = "radio.auto24";
/**
 * A SegAP board with an ESP32 (platform openwrt): no exit node; without CAP_CARRIERS one Wi-Fi network, without
 * CAP_TS_ROUTES no subnet shared on Tailscale.
 */
export const CAP_ESP32 = "esp32";

/* ESP32 devices, from 0.2.1. The first two are announced only while "Remote access for tests" is on there. */
export const CAP_CONSOLE = "diag.console";
/** `segapd.install`: an image from the server (`node.blob.put` first). */
export const CAP_INSTALL = "segapd.install";
/** The crash dump (its `data` needs the switch). */
export const CAP_COREDUMP = "diag.coredump";
/** `segapd.confirm`, `segapd.back`. */
export const CAP_TRIAL = "segapd.trial";
/* ESP32 devices, from 0.3.0. */
/** Networks on several radios and ports (`groups[].on`), several uplinks, HaLow settings of boards, fixed addresses, ports. */
export const CAP_CARRIERS = "net.carriers";
export const CAP_UPLINK_USE = "uplink.use";
/** Its own radio has 5 GHz (an ESP32-C5). */
export const CAP_RADIO_5G = "radio.5g";
/** Several networks on its own radio (0.3.1). */
export const CAP_MULTINET = "radio.multinet";
/** `shareSubnet` through the device's own Tailscale machine. */
export const CAP_TS_ROUTES = "ts.routes";
/** It asks for the login of a HaLow board (`rc32.login.wanted`) and takes `rc32.login.none`. */
export const CAP_LOGIN_ASK = "rc32.login.ask";
export const CAP_USB_APPLY = "usb.apply";
export const CAP_GPS = "gps";
export const CAP_STORAGE = "storage";
/* ESP32 devices, from 0.4.0. */
/** `esp32.update`, the requests `updates.*`, `router.update`. */
export const CAP_UPDATES = "updates";
/** A service for sensors and switches that its radio's firmware can do: the requests `things.*`, `router.things`. */
export const CAP_THINGS = "things";
/** Its radio can do ESP-NOW: `esp32.espnow`. */
export const CAP_ESPNOW = "espnow";

/** Each ESP32 request: who may cause it ("server": only the server by itself) and the cap it needs. */
export const ESP32_OP_INFO: Record<Esp32Op, { role: "operator" | "admin" | "server"; cap: string }> = {
  "diag.console": { role: "admin", cap: CAP_CONSOLE },
  "diag.coredump": { role: "admin", cap: CAP_COREDUMP },
  "segapd.install": { role: "admin", cap: CAP_INSTALL },
  "segapd.confirm": { role: "admin", cap: CAP_TRIAL },
  "segapd.back": { role: "admin", cap: CAP_TRIAL },
  "uplink.use": { role: "operator", cap: CAP_UPLINK_USE },
  "uplink.fault": { role: "admin", cap: CAP_UPLINK_USE },
  "port.look": { role: "operator", cap: CAP_CARRIERS },
  "radio.survey": { role: "operator", cap: CAP_CARRIERS },
  "gps.look": { role: "operator", cap: CAP_GPS },
  "storage.list": { role: "operator", cap: CAP_STORAGE },
  // files under track/: admins only
  "storage.read": { role: "operator", cap: CAP_STORAGE },
  "storage.delete": { role: "admin", cap: CAP_STORAGE },
  "storage.eject": { role: "admin", cap: CAP_STORAGE },
  "storage.mount": { role: "admin", cap: CAP_STORAGE },
  "storage.format": { role: "admin", cap: CAP_STORAGE },
  "usb.apply": { role: "operator", cap: CAP_USB_APPLY },
  "rc32.login.none": { role: "server", cap: CAP_LOGIN_ASK },
  "updates.offer": { role: "server", cap: CAP_UPDATES },
  "updates.image": { role: "server", cap: CAP_UPDATES },
  "updates.get": { role: "operator", cap: CAP_UPDATES },
  "updates.check": { role: "operator", cap: CAP_UPDATES },
  "updates.install": { role: "admin", cap: CAP_UPDATES },
  "things.list": { role: "operator", cap: CAP_THINGS },
  "things.pair": { role: "operator", cap: CAP_THINGS },
  "things.add": { role: "operator", cap: CAP_THINGS },
  // `send: true` of a device is set at the device only
  "things.set": { role: "operator", cap: CAP_THINGS },
  "things.send": { role: "operator", cap: CAP_THINGS },
  "things.forget": { role: "admin", cap: CAP_THINGS },
};

/** The capabilities (hello `caps`) a router (segapd) sends besides the phone's ones it supports. */
export const ROUTER_CAPS = ["openwrt", "tailscale-nodes", "usb-boards", "uplinks"] as const;

export interface Req {
  t: "req";
  id: string;
  op: AgentOp;
  args: Record<string, unknown>;
  timeoutMs: number;
}

/* ---------------------------------------------------------------- op results */

export const configGetResultSchema = z.object({ config: z.record(z.string(), z.unknown()), rev: z.string() });
export const configPutResultSchema = z.object({
  rev: z.string(),
  /** The hotspot on the air matches the saved config (false: it still needs "Apply changes"). */
  applied: z.boolean().default(true),
  /** What the phone saved (it may normalise the input); stored under `rev`. */
  config: z.record(z.string(), z.unknown()).optional(),
});
/** profile.select / network.enable: the saved config after the change (older apps answer {}). */
export const configChangeResultSchema = z.object({
  rev: z.string().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});
export const hotspotResultSchema = z.object({ state: engineStateSchema });
/** ts.authkey / ts.logout: the node's state after it (tailscaled's BackendState), when the agent knows it. */
export const tsNodeResultSchema = z.object({ state: z.string().max(40).nullish(), nodeId: z.string().max(64).nullish() });
export const watchResultSchema = z.object({ until: epochMs });
export const logsResultSchema = z.object({ text: z.string() });
export const pingResultSchema = z.object({
  sent: z.number().int(),
  received: z.number().int(),
  lossPct: z.number(),
  rttMinMs: z.number().nullish(),
  rttAvgMs: z.number().nullish(),
  rttMaxMs: z.number().nullish(),
  output: z.string().default(""),
});
export type PingResult = z.infer<typeof pingResultSchema>;

/** A `node.http` target through a via unit's tunnel (cap `node.tunnel`): the lease's port and token, the destination. */
export interface NodeHttpViaTarget {
  via: { serial: string; port: number; token: string };
  ip: string;
  port: number;
}

export interface NodeHttpArgs {
  target: { serial: string } | { ip: string; port?: number } | NodeHttpViaTarget;
  method: "GET" | "POST";
  path: string;
  /**
   * Sent in this order (the server sorts the keys byte-wise, which is also the order segapd's encoder uses): a signed
   * call's signature covers the arguments in the order the unit receives them.
   */
  query?: Record<string, string>;
  body?: string;
  contentType?: string;
  auth?: { user: string; pass: string };
  timeoutMs?: number;
  /**
   * HaLowRouter 1.9 signed management (agents with the capability "node.sign"): the one request header an agent
   * passes through, `X-HLR-Auth`. A call with it never gets Basic auth added.
   */
  headers?: { "X-HLR-Auth": string };
  /** Agents refuse /api/factory, /api/usb/flashmode and /api/mgmt/unpair unless the server sets this. */
  dangerous?: boolean;
  /**
   * Agents with `node.blob`: the body is a blob the agent holds (instead of `body`), sent as the file part `field` of
   * `multipart/form-data` with the agent's own boundary. POST /api/ota only, with `X-HLR-Auth`; no `contentType`.
   */
  bodyBlob?: NodeHttpBodyBlob;
}

/** `node.http` `bodyBlob`: the blob, the multipart file field and its file name. */
export interface NodeHttpBodyBlob {
  blobId: string;
  field: string;
  filename: string;
}

/* ---------------------------------------------------------------- firmware images (cap node.blob) */

/** The largest blob an agent holds (and the largest firmware image the server stores): 8 MiB. */
export const BLOB_MAX_BYTES = 8 * 1024 * 1024;
/** The largest piece of one `node.blob.put` (decoded): 192 KiB. */
export const BLOB_PIECE_BYTES = 196_608;
/** A blob id: 1-64 of `[A-Za-z0-9._:-]`. */
export const BLOB_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
/** How many blobs an agent holds at most. */
export const BLOB_MAX_HELD = 2;

/** `node.blob.put` args: a piece of blob `blobId` at `offset` (pieces in order), `data` base64. */
export interface NodeBlobPutArgs {
  blobId: string;
  size: number;
  sha256: string;
  offset: number;
  data: string;
}
/** `node.blob.put` result: bytes received so far; `complete` once all of them are there and the SHA-256 matched. */
export const blobPutResultSchema = z.object({ blobId: z.string().max(64), received: z.number().int().nonnegative(), complete: z.boolean() });
export const blobDropResultSchema = z.object({ dropped: z.boolean() });

export const nodeHttpResultSchema = z.object({
  status: z.number().int(),
  contentType: z.string().nullish(),
  body: z.string().nullish(),
  bodyB64: z.string().nullish(),
  /** Agents with "node.sign": the reply's X-HLR-* headers (X-HLR-RSig, X-HLR-Next), names in any case. */
  headers: z.record(z.string(), z.string()).nullish(),
});
export type NodeHttpResult = z.infer<typeof nodeHttpResultSchema>;

/* ---------------------------------------------------------------- HaLowRouter management over USB */

/** `usb.pair` args (send with timeoutMs 60000; the agent refuses less than 30000). */
export interface UsbPairArgs {
  serial: string;
  /** The server's X25519 public key (64 lowercase hex): the board pairs with it (1.9+); left out: no pairing. */
  serverPub?: string;
  /** A new admin password (4-63 printable characters); left out: the agent makes one. */
  adminPass?: string;
  /** A new rescue Wi-Fi AP password (8-63); left out: the agent makes one. */
  apPass?: string;
  setAdminPass?: boolean;
  setApPass?: boolean;
  /** sys.auto_update (default true; null: unchanged). */
  autoUpdate?: boolean | null;
}

const loginSchema = z.object({ user: z.string().max(64), pass: z.string().max(128) });

/** `usb.pair` result: `pair` is the board's own answer (the server checks its proof and kid before it stores the key). */
export const usbPairResultSchema = z.object({
  serial: z.string().max(32),
  fw: z.string().max(40).nullish(),
  board: z.string().max(40).nullish(),
  mgmt: z.boolean().default(false),
  pair: z.object({ pub: z.string().max(64), kid: z.string().max(16), fm: z.string().max(12), proof: z.string().max(64) }).nullish(),
  pairSkipped: z.string().max(40).nullish(),
  config: z.object({ keys: z.array(z.string().max(80)).max(64).default([]), applied: z.boolean().nullish(), reboot: z.boolean().nullish(),
    error: z.string().max(400).nullish() }).nullish(),
  login: loginSchema.nullish(),
  apPass: z.string().max(128).nullish(),
  apSkipped: z.string().max(40).nullish(),
});
export type UsbPairResult = z.infer<typeof usbPairResultSchema>;

/** evt `rc32.config.changed`: the app changed the RC32 on its USB (its API or its console); key names only, never values. */
export const rc32ConfigChangedSchema = z.object({
  serial: z.string().max(32),
  linkId: z.string().max(64).nullish(),
  via: z.string().max(16).nullish(),
  keys: z.array(z.string().max(80)).max(200).default([]),
  reboot: z.boolean().nullish(),
});

/** evt `rc32.prepared`: the user ran "Prepare for management" in the app (accepted only from a phone approved for the unit). */
export const rc32PreparedSchema = z.object({
  serial: z.string().max(32),
  linkId: z.string().max(64).nullish(),
  time: z.number().nullish(),
  fw: z.string().max(40).nullish(),
  board: z.string().max(40).nullish(),
  mgmt: z.boolean().nullish(),
  keys: z.array(z.string().max(80)).max(64).default([]),
  login: loginSchema.nullish(),
  apPass: z.string().max(128).nullish(),
});

/* ---------------------------------------------------------------- pre-signed confirms (cap node.confirm) */

/** One confirm the agent may deliver: exactly the `node.http` arguments it sends (POST, a confirm path, X-HLR-Auth). */
export type ArmedConfirm = NodeHttpArgs & { method: "POST"; path: "/api/config/confirm" | "/api/fwup/confirm"; headers: { "X-HLR-Auth": string } };

/** `node.confirm.arm` args (PROTOCOL.md "Pre-signed confirms"). */
export interface ConfirmArmArgs {
  armId: string;
  /** Deliver after this long without any frame from the server (1000-60000 ms; the server sends 15000). */
  downMs: number;
  /** The arm lasts this long from its receipt (1000-120000 ms): the confirms' nonces expire on the units. */
  validMs: number;
  confirms: ArmedConfirm[];
}
export const confirmArmResultSchema = z.object({ armId: z.string().max(64), armed: z.number().int() });
export const confirmCancelResultSchema = z.object({ cancelled: z.boolean(), delivered: z.number().int().nullish() });

/** evt `node.confirm.delivered`: the agent delivered an arm while it had lost the server; the answers as node.http returns them. */
export const confirmDeliveredSchema = z.object({
  armId: z.string().max(64),
  reason: z.string().max(40).nullish(),
  results: z.array(z.object({
    index: z.number().int().min(0).max(15),
    status: z.number().int().nullish(),
    body: z.string().max(65_536).nullish(),
    headers: z.record(z.string(), z.string()).nullish(),
    error: z.object({ code: z.string().max(32), message: z.string().max(400).default("") }).nullish(),
  })).max(16),
});
export type ConfirmDelivered = z.infer<typeof confirmDeliveredSchema>;

/** A refusal by the via unit of a tunnelled `node.http` (error `unavailable`, `details.tunnel`): its HLRT1 ERR code, or `via`. */
export const TUNNEL_ERRORS = ["token", "dest", "busy", "memory", "connect", "via"] as const;

/* ---------------------------------------------------------------- ESP32 devices: requests and events (0.2.1, 0.3) */

/** The largest piece of a crash dump one `diag.coredump` returns (decoded). */
export const COREDUMP_PIECE_BYTES = 196_608;
/** The same for a file on the card (`storage.read`). */
export const STORAGE_PIECE_BYTES = 196_608;
/** The longest console output (bytes). */
export const CONSOLE_OUTPUT_BYTES = 65_536;

/** `diag.console`: the device has a list of the lines it allows; `dangerous` opens its second part. */
export interface ConsoleArgs { line: string; timeoutMs?: number; dangerous?: boolean }
export const consoleResultSchema = z.object({ output: z.string(), truncated: z.boolean().default(false) });

/** `diag.coredump`: about the dump, with `length` also a piece of it; `erase`: remove it (answers {}). */
export type CoredumpArgs = { offset?: number; length?: number } | { erase: true };
export const coredumpResultSchema = z.object({
  /** 0: no crash dump. */
  size: z.number().int().nonnegative(),
  version: z.string().max(40).nullish(),
  /** The image it belongs to (SHA-256 of its .elf). */
  elfSha: z.string().max(64).nullish(),
  task: z.string().max(40).nullish(),
  pc: z.union([z.string().max(20), z.number()]).nullish(),
  reason: z.string().max(400).nullish(),
  /** base64. */
  data: z.string().nullish(),
});
export type CoredumpResult = z.infer<typeof coredumpResultSchema>;

/** `segapd.install`: the blob becomes the firmware, on trial; `holdMin`: how long the trial may wait for this server. */
export interface InstallArgs { blobId: string; size: number; sha256: string; version: string; holdMin?: number }
export const installResultSchema = z.object({ version: z.string().max(40) });

/** `uplink.use`: a name as the configuration has it; "auto" ends it. */
export interface UplinkUseArgs { name: string }
/** `uplink.fault` (tests): what the device pretends about an uplink, for that long. */
export const UPLINK_FAULTS = ["none", "link", "gateway", "internet"] as const;
export type UplinkFault = (typeof UPLINK_FAULTS)[number];
export interface UplinkFaultArgs { name: string; fault: UplinkFault; seconds: number }

/** `port.look`: it looked for the Ethernet module again. */
export const portLookResultSchema = z.object({
  state: z.string().max(16).nullish(), model: z.string().max(80).nullish(), error: z.string().max(200).nullish(),
});
export type PortLookResult = z.infer<typeof portLookResultSchema>;

/** `radio.survey` `{ band }`: how busy the channels are; `best`: the one the device would choose. */
export const surveyResultSchema = z.object({
  channels: z.array(z.object({
    channel: z.number().int(), networks: z.number().int(), strongest: z.number().nullish(), best: z.boolean().nullish(),
  })).max(64),
});
export type SurveyResult = z.infer<typeof surveyResultSchema>;

export interface StorageListArgs { dir: string; from?: number; max?: number }
export const storageListResultSchema = z.object({
  files: z.array(z.object({
    name: z.string().max(255),
    size: z.number().nonnegative(),
    /** Seconds since 1970; null while the device had no time. */
    time: z.number().nullish(),
  })).max(1000),
  more: z.boolean().default(false),
});
export type StorageList = z.infer<typeof storageListResultSchema>;
export interface StorageReadArgs { path: string; offset: number; length: number }
/** `size`: of the whole file; `data`: base64. */
export const storageReadResultSchema = z.object({ size: z.number().nonnegative(), data: z.string() });

/** `usb.apply`: send a board (all without `serial`) the settings again that it refused. */
export interface UsbApplyArgs { serial?: string }

/**
 * `rc32.login.none`: why the device gets no login for the board. `click`: an admin has been asked (the login may still
 * come, as `rc32.login.set`).
 */
export const LOGIN_NONE_CODES = ["unknown", "no-login", "off", "click", "limit"] as const;
export type LoginNoneCode = (typeof LOGIN_NONE_CODES)[number];
export interface LoginNoneArgs { serial: string; code: LoginNoneCode; message: string }

/** evt `rc32.login.wanted`: a board is plugged in and the device has no login that it takes. */
export const rc32LoginWantedSchema = z.object({
  serial: z.string().regex(/^[0-9A-Fa-f]{12}$/),
  linkId: z.string().max(64).nullish(),
  /** The board's factory MAC (12 hex digits), when the device knows it. */
  fm: z.string().max(12).nullish(),
  /** none, stored or default: the login it tried last. */
  tried: z.string().max(16).nullish(),
});
