/*
 * SegAP agent protocol, version 1 (see server/PROTOCOL.md). These schemas validate what the agent sends;
 * unknown keys are dropped (the format grows on both sides).
 */
import { z } from "zod";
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
  /** "fixed": a router's configured position (its config's `location`); absent on phones (a fix of the phone). */
  source: z.string().max(16).nullish(),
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
  /** Whether the board takes the device's login (cap rc32.login.ask); others say it in `error`. */
  login: z.enum(["ok", "unknown", "refused", "asked", "locked"]).nullish().catch(undefined),
  statusAt: epochMs.nullish(),
  status: rawJson.nullish(),
  clientsAt: epochMs.nullish(),
  clients: rawJson.nullish(),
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
});
export const routerTelemetrySchema = z.object({
  uptimeS: z.number().nonnegative().nullish(),
  memAvailMB: z.number().nonnegative().nullish(),
  flashFreeKB: z.number().nonnegative().nullish(),
  /** SegAP's storage (an SD card or USB drive) when there is one. */
  storage: z.object({ path: z.string().max(200), freeMB: z.number().nonnegative().nullish() }).nullish(),
  radios: z.array(routerRadioSchema).max(8).default([]),
  /** The warnings of the router's own status page, e.g. a network whose devices it can't keep apart. */
  warnings: z.array(z.string().max(1000)).max(32).nullish(),
  /* ESP32 boards, from 0.2.1: */
  /** 1, 2: it runs without its optional parts after repeated crashes; 0 or absent: normally. */
  safeMode: z.number().int().nullish(),
  /** The last crash in one line, until it is erased. */
  crash: z.string().max(200).nullish(),
});
export type RouterTelemetry = z.infer<typeof routerTelemetrySchema>;

/** One of the router's uplinks (a netifd interface: wan, wwan, tethering, modem_*…). */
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
  /** What this server can do besides version 1 of the protocol (absent on older servers). `login.ask`: it answers `rc32.login.wanted`. */
  server?: { version: string; features: string[] };
}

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
  | "diag.console" | "diag.coredump" | "segapd.install" | "segapd.confirm" | "segapd.back" | "rc32.login.none";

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
/** A SegAP board with an ESP32 (platform openwrt): one Wi-Fi network, no exit node, no subnet shared on Tailscale. */
export const CAP_ESP32 = "esp32";

/**
 * For looking after a SegAP board from a distance (ESP32, from 0.2.1; PROTOCOL.md "Remote access"). The first two are
 * sent only while "Remote access for tests" is on at the board's own setup page.
 */
export const CAP_CONSOLE = "diag.console";
export const CAP_INSTALL = "segapd.install";
export const CAP_COREDUMP = "diag.coredump";
/** It takes `segapd.confirm` (keep the firmware on trial) and `segapd.back` (the other slot's firmware again). */
export const CAP_TRIAL = "segapd.trial";
/** It asks for the login of a board on its USB (evt `rc32.login.wanted`) and takes the server's no (`rc32.login.none`). */
export const CAP_LOGIN_ASK = "rc32.login.ask";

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

/** evt `rc32.login.wanted`: a board on the agent's USB, whose login it doesn't have (cap rc32.login.ask). */
export const rc32LoginWantedSchema = z.object({
  serial: z.string().regex(/^[0-9A-Fa-f]{12}$/),
  linkId: z.string().max(64).nullish(),
  fm: z.string().max(12).nullish(),
  tried: z.string().max(16).nullish(),
});

/** `rc32.login.none`: why the login doesn't come. Sent for answers that time doesn't change, and `click` once. */
export type LoginNoneCode = "unknown" | "no-login" | "off" | "click" | "limit";

/* ---------------------------------------------------------------- remote access (caps diag.console, diag.coredump, segapd.*) */

export const consoleResultSchema = z.object({ output: z.string(), truncated: z.boolean().default(false) });

/** The largest piece of a crash dump one `diag.coredump` returns (decoded). */
export const COREDUMP_PIECE_BYTES = 196_608;
/** `diag.coredump`: what crashed. `size` 0: no dump is stored; `task`, `pc` and `reason` may still say what crashed. `data` (base64): only when a piece was asked for. */
export const coredumpResultSchema = z.object({
  size: z.number().int().nonnegative(),
  version: z.string().max(40).nullish(),
  elfSha: z.string().max(64).nullish(),
  task: z.string().max(40).nullish(),
  pc: z.union([z.number(), z.string().max(20)]).nullish(),
  reason: z.string().max(400).nullish(),
  data: z.string().nullish(),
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
