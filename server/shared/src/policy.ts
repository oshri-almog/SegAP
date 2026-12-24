/*
 * The fleet-wide access policy (ACCESS-POLICY.md): the policy document an admin edits, the share of it each SegAP
 * device gets in its configuration (`acl`), what a device reports about it, and the API's request bodies.
 */
import { z } from "zod";

/** The capability (hello `caps`) of a SegAP device that enforces its share (`acl` in its configuration). */
export const CAP_ACL = "acl";

export const POLICY_MAX_RULES = 500;
export const POLICY_MAX_SETS = 100;
export const POLICY_MAX_TARGETS = 64;
export const POLICY_MAX_PORTS = 32;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const IPV4 = "(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)";
const CIDR = `${IPV4}(?:/(?:3[0-2]|[12]?\\d))?`;
/** A network's id on its device (g1, u1...: the app's ID_RE). */
const LOCAL_ID = "[a-z0-9]{1,16}";

/**
 * The targets a rule can name. `network:<name>` (every network with that name), `network:<device>/<id>` (one
 * network on one device), `client:<mac>`, `segap:<device>`, `board:<serial>`, `internet`, `tailnet`, the
 * tailnet's `user:`, `group:`, `tag:`, `autogroup:`, `host:<ip or cidr>` and `set:<name>`.
 */
export const TARGET_PATTERNS = {
  networkOn: new RegExp(`^network:(${UUID})/(${LOCAL_ID})$`),
  network: /^network:([^\x00-\x1f\x7f]{1,32})$/,
  client: /^client:([0-9a-f]{2}(?::[0-9a-f]{2}){5})$/,
  segap: new RegExp(`^segap:(${UUID})$`),
  board: /^board:([A-Za-z0-9]{4,32})$/,
  user: /^user:([^\s,@]+@[^\s,]+)$/,
  group: /^group:([a-z0-9][a-z0-9._-]{0,62})$/i,
  tag: /^tag:([a-z0-9][a-z0-9-]{0,62})$/i,
  autogroup: /^autogroup:(member|tagged|admin|owner|it-admin|network-admin|billing-admin|auditor|self|shared|nonroot|internet|danger-all)$/,
  host: new RegExp(`^host:(${CIDR})$`),
  set: /^set:([a-z0-9][a-z0-9-]{0,31})$/,
} as const;

export type TargetKind = "network" | "client" | "segap" | "board" | "internet" | "tailnet" | "user" | "group" | "tag" | "autogroup" | "host" | "set";

/** A target's kind, or null when it isn't one. */
export function targetKind(t: string): TargetKind | null {
  if (t === "internet") return "internet";
  if (t === "tailnet") return "tailnet";
  if (TARGET_PATTERNS.networkOn.test(t) || TARGET_PATTERNS.network.test(t)) return "network";
  for (const k of ["client", "segap", "board", "user", "group", "tag", "autogroup", "host", "set"] as const) {
    if (TARGET_PATTERNS[k].test(t)) return k;
  }
  return null;
}

/** `*`, `icmp`, or `tcp|udp|tcp+udp:` and a port, a range (`8000-8100`) or `*`. */
export const PORT_RE = /^(?:\*|icmp|(?:tcp|udp|tcp\+udp):(?:\*|(\d{1,5})(?:-(\d{1,5}))?))$/;

export function portProblem(p: string): string | null {
  const m = PORT_RE.exec(p);
  if (!m) return `"${p}" isn't a port: use *, icmp, or tcp:, udp: or tcp+udp: with a port, a range (8000-8100) or *`;
  const a = m[1] === undefined ? null : Number(m[1]);
  const b = m[2] === undefined ? null : Number(m[2]);
  if (a !== null && (a < 1 || a > 65535)) return `"${p}": ports are 1-65535`;
  if (b !== null && (b < 1 || b > 65535 || a === null || b < a)) return `"${p}": a range goes from a lower to a higher port, 1-65535`;
  return null;
}

const target = z.string().min(1).max(80);

export const policyRuleSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "a rule id is lowercase letters, digits and dashes"),
  name: z.string().max(80).default(""),
  enabled: z.boolean().default(true),
  action: z.enum(["allow", "deny"]),
  src: z.array(target).min(1).max(POLICY_MAX_TARGETS),
  dst: z.array(target).min(1).max(POLICY_MAX_TARGETS),
  ports: z.array(z.string().max(24)).min(1).max(POLICY_MAX_PORTS).default(["*"]),
  comment: z.string().max(500).default(""),
});
export type PolicyRule = z.infer<typeof policyRuleSchema>;

export const policySchema = z.object({
  rules: z.array(policyRuleSchema).max(POLICY_MAX_RULES).default([]),
  sets: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/), z.array(target).max(POLICY_MAX_TARGETS)).default({}),
  tailnet: z.object({ manage: z.boolean().default(false) }).default({ manage: false }),
});
export type Policy = z.infer<typeof policySchema>;

export const EMPTY_POLICY: Policy = { rules: [], sets: {}, tailnet: { manage: false } };

/* ---------------------------------------------------------------- a device's share (`acl`) */

/** A selector in a device's share: exactly one kind (ACCESS-POLICY.md "The share's rules in full"). */
export interface AclSelector {
  group?: string;
  mac?: string;
  link?: string;
  cidr?: string;
  self?: true;
  internet?: true;
  tailnet?: string;
}

export type AclProto = "any" | "tcp" | "udp" | "tcp udp" | "icmp";

export interface AclRule {
  id: string;
  action: "allow" | "deny";
  src: AclSelector[];
  dst: AclSelector[];
  proto: AclProto;
  ports: string[];
}

export interface AclShare {
  rev: string;
  rules: AclRule[];
}

/** What a device reports about its share (telemetry `acl`). */
export const aclStatusSchema = z.object({
  rev: z.string().max(64).default(""),
  rules: z.number().int().nonnegative().default(0),
  applied: z.boolean().default(false),
  skipped: z.array(z.string().max(300)).max(100).default([]),
  error: z.string().max(400).nullish(),
});
export type AclStatus = z.infer<typeof aclStatusSchema>;

/* ---------------------------------------------------------------- API bodies */

export const policyPutSchema = z.object({
  policy: policySchema,
  baseRev: z.number().int().positive().nullable(),
  comment: z.string().max(500).optional(),
}).strict();

/** `rev`: the saved revision this policy is (the tailnet block's marker names it); default the next one. */
export const policyCheckSchema = z.object({ policy: policySchema, rev: z.number().int().positive().optional() }).strict();

export const policyApplySchema = z.object({
  rev: z.number().int().positive(),
  /** Write the tailnet block too (when the policy manages it and the credential allows it). Default true. */
  tailnet: z.boolean().default(true),
}).strict();

export const policyRollbackSchema = z.object({ rev: z.number().int().positive(), comment: z.string().max(500).optional() }).strict();

export const policyTestSchema = z.object({
  src: target,
  dst: target,
  /** `*` (every port), `icmp`, or one protocol and port (`tcp:22`, `udp:53`). */
  port: z.string().regex(/^(?:\*|icmp|(?:tcp|udp):\d{1,5})$/, "a port like *, icmp, tcp:22 or udp:53").default("*"),
  policy: policySchema.optional(),
}).strict();

/* ---------------------------------------------------------------- API answers */

export interface PolicyProblem {
  path: string;
  message: string;
}

export interface PolicyWarning {
  rule: string | null;
  message: string;
}

export type ShareEnforcement = "yes" | "no-cap" | "no-firewall" | "nothing";

export interface PolicyDeviceShare {
  deviceId: string;
  name: string;
  platform: string;
  online: boolean;
  enforcement: ShareEnforcement;
  share: AclShare | null;
  /** The share differs from the one the device has now. */
  changed: boolean;
  /** What the device reported last. */
  status: AclStatus | null;
}

export interface PolicyGrant {
  src: string[];
  dst: string[];
  ip: string[];
}

export interface PolicyTailnetPreview {
  managed: boolean;
  canRead: boolean;
  canWrite: boolean;
  grants: PolicyGrant[];
  /** The managed block as it would be written (HuJSON lines, without indentation). */
  block: string;
  /** The block written now, without indentation (null if none or unknown). */
  current: string | null;
  error: string | null;
}

export interface PolicyCheckResult {
  problems: PolicyProblem[];
  warnings: PolicyWarning[];
  devices: PolicyDeviceShare[];
  tailnet: PolicyTailnetPreview;
}

export interface PolicyView {
  rev: number | null;
  policy: Policy;
  savedAt: string | null;
  savedBy: string | null;
  comment: string | null;
  appliedRev: number | null;
  appliedAt: string | null;
  tailnet: {
    canRead: boolean;
    canWrite: boolean;
    writtenAt: string | null;
    writtenRev: number | null;
    lastError: string | null;
    canRollback: boolean;
  };
}

export interface PolicyRevisionSummary {
  rev: number;
  savedAt: string;
  savedBy: string | null;
  comment: string | null;
  rules: number;
  applied: boolean;
}

export interface PolicyApplyResult {
  rev: number;
  devices: { deviceId: string; name: string; result: "pushed" | "unchanged" | "pending" | "skipped" | "failed"; message: string | null }[];
  tailnet: { result: "written" | "unchanged" | "skipped" | "failed"; message: string | null };
}

export interface PolicyTestResult {
  decision: "allow" | "deny" | "settings";
  rule: { id: string; name: string } | null;
  /** Why, in words (which rule, or which network setting decides). */
  explanation: string;
  enforcedBy: string[];
}

export interface PolicyTargetOption {
  value: string;
  label: string;
  group: string;
  detail?: string;
}

/** GET /devices/:id/acl */
export interface DeviceAclView {
  share: AclShare | null;
  pushedRev: string | null;
  pushedAt: string | null;
  pushError: string | null;
  status: AclStatus | null;
  /** When the device sent the report `status` comes from. */
  statusAt: string | null;
  capable: boolean;
}

/** GET /policy/revisions/:rev */
export interface PolicyRevisionDetail {
  rev: number;
  policy: Policy;
  savedAt: string;
  savedBy: string | null;
  comment: string | null;
}
