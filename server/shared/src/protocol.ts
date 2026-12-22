/*
 * SegAP agent protocol, version 1 (see server/PROTOCOL.md). These schemas validate what the agent sends;
 * unknown keys are dropped (the format grows on both sides).
 */
import { z } from "zod";

export const PROTO_VERSION = 1;

const epochMs = z.number().int().nonnegative();

export const engineStateSchema = z.enum(["STOPPED", "STARTING", "RUNNING", "FAILED", "UNKNOWN"]);
export type EngineState = z.infer<typeof engineStateSchema>;

export const errorCodeSchema = z.enum([
  "unknown_op", "invalid", "conflict", "busy", "unavailable", "timeout", "failed", "forbidden",
]);

/* ---------------------------------------------------------------- enrollment */

export const enrollRequestSchema = z.object({
  code: z.string().min(4).max(64),
  device: z.object({
    name: z.string().max(80).optional(),
    model: z.string().max(80).optional(),
    android: z.string().max(20).optional(),
    appVersion: z.string().max(20).optional(),
    appCode: z.number().int().optional(),
    root: z.boolean().optional(),
  }),
});
export type EnrollRequest = z.infer<typeof enrollRequestSchema>;

export interface EnrollResponse {
  deviceId: string;
  token: string;
  serverName: string;
}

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
  statusAt: epochMs.nullish(),
  status: rawJson.nullish(),
  clientsAt: epochMs.nullish(),
  clients: rawJson.nullish(),
});
export type Rc32Telemetry = z.infer<typeof rc32TelemetrySchema>;

const telemetryBody = {
  time: epochMs,
  watch: z.boolean().optional(),
  phone: phoneTelemetrySchema,
  rc32: z.array(rc32TelemetrySchema).max(8).default([]),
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
}

export type AgentOp =
  | "config.get" | "config.put" | "profile.select" | "hotspot.start" | "hotspot.stop" | "network.enable"
  | "status.get" | "watch.set" | "logs.get" | "diag.ping" | "node.http" | "rc32.login.set";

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

export interface NodeHttpArgs {
  target: { serial: string } | { ip: string; port?: number };
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
  body?: string;
  contentType?: string;
  auth?: { user: string; pass: string };
  timeoutMs?: number;
}
export const nodeHttpResultSchema = z.object({
  status: z.number().int(),
  contentType: z.string().nullish(),
  body: z.string().nullish(),
  bodyB64: z.string().nullish(),
});
export type NodeHttpResult = z.infer<typeof nodeHttpResultSchema>;
