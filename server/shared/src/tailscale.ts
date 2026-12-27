/*
 * Admin -> Tailscale: the REST types, request schemas and small pure helpers shared by the server and the web UI
 * (routes under /api/v1/tailscale, see server/API.md). Request bodies have zod schemas (the server validates
 * them); responses are plain interfaces. Secrets are never returned: credential views carry SECRET_MASK.
 */
import { z } from "zod";
import type { SECRET_MASK } from "./api.js";

/** tailscaled's BackendState, plus not_configured (no helper set up) and unavailable (helper or tailscaled down). */
export const TS_STATES = ["not_configured", "unavailable", "NoState", "NeedsLogin", "NeedsMachineAuth", "Stopped", "Starting",
  "Running", "InUseOtherUser"] as const;
export type TsState = (typeof TS_STATES)[number];

/* Tailscale admin console pages the UI links to. */
export const TS_MACHINES_URL = "https://login.tailscale.com/admin/machines";
export const TS_KEYS_URL = "https://login.tailscale.com/admin/settings/keys";
export const TS_TRUST_URL = "https://login.tailscale.com/admin/settings/trust-credentials";
export const TS_ACL_URL = "https://login.tailscale.com/admin/acls";
/** The tag suggested for this server and for the OAuth client (README, Tailscale API access). */
export const TS_DEFAULT_TAG = "tag:segap-mgmt";
/** Sent by the page on the local console (login and setup need it). */
export const CONSOLE_CODE_HEADER = "x-segap-console-code";
/** Publishes the local console on the Docker host (it is off by default). */
export const CONSOLE_START = "docker compose --profile console up -d console";
/** Prints the local console link with the current console code (and the Tailscale checks). */
export const CONSOLE_LINK_COMMAND = "docker compose exec server node api/dist/tools/tscheck.js";

/** One DNS label: what Tailscale uses as the machine name. */
export const machineNameSchema = z.string().trim().toLowerCase()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, "use 1-63 lowercase letters, digits and dashes, not starting or ending with a dash");
/** A tailnet device ID in /device/{id} calls: the stable node ID (LocalAPI Self.ID, API nodeId, e.g. n1234CNTRL). */
export const tailnetNodeIdSchema = z.string().regex(/^[A-Za-z0-9]{1,64}$/);
export const tsTagSchema = z.string().regex(/^tag:[A-Za-z][A-Za-z0-9-]{0,62}$/, "a tag such as tag:segap-mgmt");
const authKey = z.string().trim().regex(/^tskey-auth-[A-Za-z0-9]+-[A-Za-z0-9]+$/, "an auth key starts with tskey-auth-");

/** The machine name from a MagicDNS name: "segap-mgmt.tail1234.ts.net." -> "segap-mgmt"; "" when there is none. */
export function machineLabel(fqdn: string | null | undefined): string {
  return (fqdn ?? "").replace(/\.$/, "").split(".")[0] ?? "";
}
/** The kind and ID embedded in a Tailscale key or secret. */
export function parseTsKey(s: string): { kind: "auth" | "client" | "api"; id: string } | null {
  const m = /^tskey-(auth|client|api)-([A-Za-z0-9]+)-[A-Za-z0-9]+$/.exec(s.trim());
  return m ? { kind: m[1] as "auth" | "client" | "api", id: m[2]! } : null;
}
export type ExpiryLevel = "none" | "ok" | "soon" | "urgent" | "expired";
/** soon: under 14 days; urgent: under 3 days. none: no expiry, expiry off, or a date that does not parse. */
export function expiryLevel(at: string | null, disabled: boolean | null, now = Date.now()): ExpiryLevel {
  if (disabled || !at) return "none";
  const t = Date.parse(at);
  if (Number.isNaN(t)) return "none";
  const ms = t - now;
  return ms <= 0 ? "expired" : ms < 3 * 86_400_000 ? "urgent" : ms < 14 * 86_400_000 ? "soon" : "ok";
}

/* ---------------------------------------------------------------- responses */

export interface TsSelf {
  nodeId: string | null; machineName: string | null; dnsName: string | null; hostName: string; httpsUrl: string | null;
  ips: string[]; keyExpiry: string | null; keyExpiryDisabled: boolean | null; online: boolean; tags: string[]; createdAt: string | null;
}
export type TsLogoutCause = "first-login" | "new-volume" | "key-expired" | "expired-early" | "removed" | "unknown" | "checking";
export interface TsRelogin {
  enabled: boolean;
  paused: { reason: string; at: string } | null;
  method: "oauth" | "authkey" | null;        // what an automatic re-login would use now
  cause: TsLogoutCause | null;                // why it is logged out (NeedsLogin only)
  lastAttemptAt: string | null; lastResult: string | null; nextAttemptAt: string | null;
  blocked: string | null;                     // why no automatic attempt will happen now
  holdUntil: string | null;                   // waiting while someone has the login link open
}
export interface TsStatus {
  state: TsState; checkedAt: string; version: string | null;
  unavailable: { reason: "helper" | "tailscaled"; detail: string } | null;
  loginUrl: string | null; self: TsSelf | null; tailnet: string | null; health: string[];
  restartLoop: boolean; publicUrl: string; publicUrlMatches: boolean | null;
  api: { configured: boolean; canRead: boolean; canAct: boolean; canMint: boolean; tags: string[] };
  selfTagged: boolean | null;
  deauthorized: boolean;
  reclaim: { previousName: string; result: string | null } | null;
  relogin: TsRelogin;
}
export interface TsDevicePhone {
  deviceId: string; name: string; online: boolean; deleted: boolean; match: "node" | "ip" | "network"; network: string | null;
}
export interface TsDevice {
  nodeId: string; name: string; fqdn: string | null; hostname: string; os: string | null; ips: string[];
  online: boolean; lastSeen: string | null; createdAt: string | null; authorized: boolean | null;
  keyExpiry: string | null; keyExpiryOriginal: string | null; keyExpiryDisabled: boolean | null; expired: boolean;
  tags: string[]; owner: string | null; external: boolean; ephemeral: boolean;
  clientVersion: string | null; updateAvailable: boolean | null;
  isSelf: boolean; isYou: boolean;
  path: { kind: "direct" | "peer-relay" | "derp"; via: string | null } | null;
  phone: TsDevicePhone | null;
  phoneCandidates: { deviceId: string; name: string; network: string }[];   // non-empty only for an ambiguous match
}
export interface TsDevicesResponse {
  source: "api" | "local" | "none"; fetchedAt: string; devices: TsDevice[];
  apiError: { message: string; status: number | null } | null;
  selfKnown: boolean;                         // false: removing machines is refused until it is
  unmatchedPhones: { deviceId: string; name: string; online: boolean; tailnetIp: string | null }[];
}
export interface TsCheck { name: string; ok: boolean | null; message: string }   // ok null: skipped or warning
export interface TsApiCredentialView {
  kind: "oauth" | "token"; id: string; secret: typeof SECRET_MASK; scopes: string[]; tags: string[];
  expiresAt: string | null; savedAt: string; savedBy: string | null; lastOkAt: string | null; lastError: string | null;
  canRead: boolean; canAct: boolean; canMint: boolean;
  /** Reads auth keys (a stored key's expiry and settings): Keys → Auth Keys, or an access token. */
  canReadKeys: boolean;
  /** Reads / writes the tailnet policy file (the access policy's SegAP block): Policy File, or an access token. */
  canReadPolicy?: boolean;
  canWritePolicy?: boolean;
}
export interface TsAuthKeyView {
  keyId: string; key: typeof SECRET_MASK; expiresAt: string | null;
  reusable: boolean | null; ephemeral: boolean | null; preauthorized: boolean | null; tags: string[] | null;
  savedAt: string; savedBy: string | null; lastUsedAt: string | null; lastResult: string | null; failed: boolean; warnings: string[];
}

/* ---------------------------------------------------------------- settings and credentials */

export const tsSettingsSchema = z.object({ autoRelogin: z.boolean(), reclaimName: z.boolean() });
/**
 * nodeTag: the tag of the login keys the server creates for SegAP network nodes (a router's per-network Tailscale,
 * and one-off keys); null: the default (TsNodeKeys.tag).
 */
export type TsSettings = z.infer<typeof tsSettingsSchema> & { nodeTag: string | null };
/** `unpause: true` clears a paused automatic re-login; `nodeTag: null` goes back to the default tag. */
export const tsSettingsPatchSchema = tsSettingsSchema.partial().extend({
  unpause: z.literal(true).optional(),
  nodeTag: tsTagSchema.nullable().optional(),
});
export type TsSettingsPatch = z.infer<typeof tsSettingsPatchSchema>;
export interface TsCredentials { api: TsApiCredentialView | null; authKey: TsAuthKeyView | null; settings: TsSettings; nodeKeys: TsNodeKeys }

/** The tag preferred for SegAP network nodes when the OAuth client carries it. */
export const TS_NODE_TAG = "tag:segap-node";
/**
 * Login keys for SegAP network nodes (a router's per-network Tailscale nodes) and one-off keys: whether the server
 * can create them, and the tag they get. Keys are single-use, pre-approved and expire after 1 h.
 */
export interface TsNodeKeys {
  /**
   * The tag the keys carry: the setting (`settings.nodeTag`), else tag:segap-node when the OAuth client carries
   * it, else the client's first tag; null without an OAuth client with tags.
   */
  tag: string | null;
  /** "setting": an admin chose it; "default": worked out as above. */
  source: "setting" | "default" | null;
  /** The stored API access can create auth keys: an OAuth client with Keys → Auth Keys (write) and tags. */
  canMint: boolean;
  /** What is missing when it cannot, or a warning (a chosen tag the client does not carry); null: nothing to say. */
  reason: string | null;
}

/** POST /tailscale/keys/one-off: a single-use, pre-approved 1 h login key, shown once (never stored). */
export const tsOneOffKeySchema = z.object({
  /** Default: [TsNodeKeys.tag]. */
  tags: z.array(tsTagSchema).min(1).max(10).optional(),
  /** Letters, digits, dashes and spaces are kept (the API's rule); default "segap one-off key". */
  description: z.string().trim().max(50).optional(),
});
export type TsOneOffKeyBody = z.infer<typeof tsOneOffKeySchema>;
export interface TsOneOffKey { key: string; id: string; expiresAt: string; tags: string[] }
export interface TsCredentialSaveResult { credentials: TsCredentials; checks: TsCheck[]; warnings: string[] }

/** Tailscale API access: an OAuth client (preferred) or an API access token. The secret is always sent in full. */
export const tsApiCredentialSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("oauth"),
    clientId: z.string().trim().regex(/^[A-Za-z0-9]{1,64}$/).optional(),
    secret: z.string().trim().regex(/^tskey-client-[A-Za-z0-9]+-[A-Za-z0-9]+$/, "an OAuth client secret starts with tskey-client-"),
    tags: z.array(tsTagSchema).min(1).max(10),
  }),
  z.object({ kind: z.literal("token"), token: z.string().trim().regex(/^tskey-api-[A-Za-z0-9]+-[A-Za-z0-9]+$/, "an API access token starts with tskey-api-") }),
]);
export type TsApiCredentialBody = z.infer<typeof tsApiCredentialSchema>;
/** A stored auth key for re-login. expiresAt is used when the API cannot read the key's own expiry. */
export const tsAuthKeySchema = z.object({
  key: authKey,
  expiresAt: z.string().refine((s) => !Number.isNaN(Date.parse(s)), "a date").optional(),
});
export type TsAuthKeyBody = z.infer<typeof tsAuthKeySchema>;

/* ---------------------------------------------------------------- public enrollment (Tailscale Funnel) */

/**
 * Admin → Tailscale, "Public enrollment (Tailscale Funnel)": publishes only `POST /api/v1/agent/enroll` on port 8443
 * to the internet, so a router without Tailscale can enroll (and get a key to join the tailnet).
 *
 * `mode`: "off" never; "on" always; "auto" (the default) only while an open router enrollment code exists (not used,
 * not expired): creating one opens it at once, and it closes when the last one is used, expires or is deleted.
 *
 * `state`: "on" published (`publicUrl`); "off" nothing published (and nothing should be); "error" the setting and what
 * Tailscale has differ, or the tailnet does not allow it (`error` says why and what to do); "unavailable" no Tailscale
 * control, Tailscale not answering or not logged in.
 */
export const TS_FUNNEL_MODES = ["off", "on", "auto"] as const;
export type TsFunnelMode = (typeof TS_FUNNEL_MODES)[number];
export type TsFunnelState = "on" | "off" | "error" | "unavailable";
export interface TsFunnelStats {
  /** Counted since the server started. */
  since: string;
  requests: number;
  enrolled: number;
  /** Refused codes and invalid requests. */
  failed: number;
  rateLimited: number;
  lastFailureAt: string | null;
}
/** Automatic mode: whether an open router code keeps it open now, until when, and which code (the last to expire). */
export interface TsFunnelAuto {
  open: boolean;
  until: string | null;
  code: { id: string; name: string | null; expiresAt: string } | null;
}
export interface TsFunnelStatus {
  mode: TsFunnelMode;
  /** Whether it should be published now: "on", or "auto" with an open router code. */
  enabled: boolean;
  /** Mode "auto" only (else null). */
  auto: TsFunnelAuto | null;
  state: TsFunnelState;
  publicUrl: string | null;
  error: string | null;
  checkedAt: string | null;
  changedAt: string | null;
  changedBy: string | null;
  port: number;
  path: string;
  stats: TsFunnelStats;
}
export const tsFunnelSchema = z.object({ mode: z.enum(TS_FUNNEL_MODES) });
export type TsFunnelBody = z.infer<typeof tsFunnelSchema>;

/* ---------------------------------------------------------------- actions */

export const tsLoginSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("link"), fresh: z.boolean().optional() }),
  z.object({ method: z.literal("oauth") }),
  z.object({ method: z.literal("stored-key") }),
  z.object({ method: z.literal("key"), key: authKey }),
]);
export type TsLoginBody = z.infer<typeof tsLoginSchema>;
export interface TsLoginResult { status: TsStatus; loginUrl: string | null; message: string }
/** confirm: the machine name, typed. autoRelogin: let the server log itself back in afterwards. */
export const tsLogoutSchema = z.object({ confirm: z.string().min(1).max(63), autoRelogin: z.boolean().default(false) });
export type TsLogoutBody = z.infer<typeof tsLogoutSchema>;
/** confirmSelf: required when the machine is (or may be) this server: its HTTPS address changes. */
export const tsRenameSchema = z.object({ name: machineNameSchema, confirmSelf: z.boolean().optional() });
export type TsRenameBody = z.infer<typeof tsRenameSchema>;
/** Turning key expiry back on (disabled: false) needs confirm: true. */
export const tsKeyExpirySchema = z.object({ disabled: z.boolean(), confirm: z.boolean().optional() });
export type TsKeyExpiryBody = z.infer<typeof tsKeyExpirySchema>;
/** Tags this server and turns its key expiry off. tags: the OAuth client's tags when absent; needed with an access token. */
export const tsTagSelfSchema = z.object({ tags: z.array(tsTagSchema).min(1).max(10).optional(), confirm: z.literal(true) });
export type TsTagSelfBody = z.infer<typeof tsTagSelfSchema>;

/* ---------------------------------------------------------------- SegAP's machines (NODE-NAMING.md) */

/** A name part: lowercase, runs of other characters as one "-", trimmed, at most [max] characters. */
export function nameSlug(s: string, max = 20): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/g, "");
}

/** The last four hex digits of a MAC, else of the device's id. */
export function machineSuffix(mac: string | null | undefined, deviceId: string): string {
  const hex = (mac ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");
  if (hex.length === 12) return hex.slice(-4);
  return deviceId.toLowerCase().replace(/[^0-9a-f]/g, "").slice(-4) || "0000";
}

/**
 * The name of a SegAP machine: a device's own node `segap-<device>-<mac4>`, a network's `segap-<device>-<mac4>-<network>`
 * (each part cut to 20 characters, the whole within 63).
 */
export function segapMachineName(deviceName: string, suffix: string, network?: string | null): string {
  const dev = nameSlug(deviceName) || "device";
  const parts = ["segap", dev, suffix];
  const net = network ? nameSlug(network) : "";
  if (net) parts.push(net);
  return parts.join("-").slice(0, 63).replace(/-+$/g, "");
}

/*
 * GET /tailscale/segap-machines and POST /tailscale/segap-machines/tidy (admins). These mirror the API's own
 * interfaces (api/src/tailscale/machines.ts MachineRow, api/src/services/machines.ts MachinesView and TidyResult).
 */

/** ok: named right; rename: gets its expected name at the next tidy; waiting: no device claims it (removed after a
 * day offline); stale: removed at the next tidy; legacy: an old SegAP machine of a person's account (shown only). */
export type MachineStatus = "ok" | "rename" | "stale" | "waiting" | "legacy";

export interface MachineRow {
  nodeId: string;
  name: string;
  expectedName: string | null;
  deviceId: string | null;
  deviceName: string | null;
  network: string | null;
  kind: "device" | "network" | null;
  online: boolean;
  lastSeen: string | null;
  owner: string | null;
  tagged: boolean;
  status: MachineStatus;
  /** Routes it advertises inside the pool that aren't approved yet. */
  unapproved: string[];
}

export interface MachinesView {
  available: boolean;
  canAct: boolean;
  canWritePolicy: boolean;
  rows: MachineRow[];
  /** The address plan's pool, and the pool the tailnet policy file's auto-approver names now. */
  pool: string | null;
  autoApprover: string | null;
  error: string | null;
}

export interface TidyResult {
  renamed: { name: string; to: string }[];
  /** Personal network nodes logged out to come back with SegAP's key. */
  migrated: string[];
  approved: { name: string; routes: string[] }[];
  removed: string[];
  autoApprover: "written" | "unchanged" | "skipped" | "failed";
  errors: string[];
}
