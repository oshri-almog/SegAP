/*
 * How the server makes admin calls to a unit, or why it cannot (NodeSummary.manage), and the unit's signed
 * management as the API shows it (NodeSummary.mgmt). Pure functions of a node row (services/nodes.ts NODE_SELECT).
 *
 * Paths (HaLowRouter docs/MGMT.md):
 * - signed: firmware 1.9+ with a key the server holds, through a phone (or router) that relays signed calls (its hello
 *   has the capability `node.sign`). Admitted by the unit from any address.
 * - basic: the unit's admin login, as before 1.9: the RC32 on a phone's USB (admitted as the USB host), a 1.9 unit not
 *   paired yet over USB, or a unit with remote admin on (bench units).
 * A unit whose firmware has signed management is never managed with Basic from its uplink side once paired.
 */
import type { ManageReason, MgmtCaps, NodeFwup, NodeManage, NodeMgmt, NodePending, PendingState } from "@segap/shared";
import { iso } from "../db.js";
import { MGMT_FW, versionCmp, type ConfigPending, type MgmtAnswer, type BoardStatus } from "../halow.js";

/** What the server last read about a unit's signed management (nodes.mgmt, merged as it comes). */
export interface MgmtState {
  /** GET /api/mgmt: api version, firmware, board, factory MAC (12 hex), its boot id and parent-pairing window. */
  api?: number | null;
  fw?: string | null;
  board?: string | null;
  fm?: string | null;
  boot?: string | null;
  parentPair?: { enabled: boolean; open: boolean; remainingS: number } | null;
  mgmtAt?: string;
  /** What the unit says about its pairing, from GET /api/mgmt or its status (sys.mgmt), whichever came last. */
  unit?: { paired: boolean; kid: string | null; at: string } | null;
  /** From its status: sys.mgmt counters, sys.config_pending, sys.default_pass. */
  authFail?: number | null;
  lastOkS?: number | null;
  configPending?: ConfigPending | null;
  defaultPass?: boolean | null;
  statusAt?: string;
  /** GET /api/fwup as last read. */
  fwup?: NodeFwup | null;
}

/** The node row columns this module reads (a subset of services/nodes.ts NodeRow). */
export interface ManageRow {
  via_device_id: string | null;
  via_device_online: boolean | null;
  via_serial: string | null;
  via_caps: string[] | null;
  manageable: boolean;
  fw: string | null;
  caps: unknown;
  mgmt: unknown;
  mgmt_hint: number | null;
  mgmt_key_enc: string | null;
  mgmt_kid: string | null;
  mgmt_paired_at: Date | null;
  restart_pending: boolean;
  pending: unknown;
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

export function mgmtState(r: Pick<ManageRow, "mgmt">): MgmtState {
  return (obj(r.mgmt) ?? {}) as MgmtState;
}

/** sys.caps.mgmt as stored (nodes.caps holds sys.caps), or null. */
export function mgmtCapsOf(r: Pick<ManageRow, "caps">): MgmtCaps | null {
  const m = obj(obj(r.caps)?.["mgmt"]);
  if (!m || typeof m["api"] !== "number") return null;
  const b = (k: string) => m[k] === true;
  return { api: m["api"] as number, sign: b("sign"), enc: b("enc"), confirm: b("confirm"), check: b("check"), rev: b("rev"), mask: b("mask"),
    fwVerify: b("fw_verify"), tunnel: b("tunnel"), ota: b("ota") };
}

/**
 * Whether the unit's firmware has signed management: its status says so (sys.caps.mgmt.sign), its GET /api/mgmt
 * answered with an api version, or (a hint) the clients sharing says capable or paired, or its firmware version is
 * 1.9 or later.
 */
export function mgmtCapable(r: Pick<ManageRow, "caps" | "mgmt" | "mgmt_hint" | "fw">): boolean {
  const caps = mgmtCapsOf(r);
  if (caps) return caps.sign;
  if ((mgmtState(r).api ?? 0) >= 1) return true;
  if ((r.mgmt_hint ?? 0) >= 1) return true;
  return !!r.fw && versionCmp(r.fw, MGMT_FW) >= 0;
}

/** Whether the phone (or router) the unit is reached through relays signed calls (hello caps `node.sign`). */
export const agentSigns = (r: Pick<ManageRow, "via_caps">): boolean => (r.via_caps ?? []).includes("node.sign");

/**
 * The unit itself says it holds no key, or another one, after the server paired it: the server's key is useless (a
 * factory reset, or paired by another server). Only what was read after the pairing counts.
 */
export function keyMismatch(r: Pick<ManageRow, "mgmt" | "mgmt_kid" | "mgmt_paired_at" | "mgmt_key_enc">): boolean {
  if (!r.mgmt_key_enc) return false;
  const u = mgmtState(r).unit;
  if (!u || !r.mgmt_paired_at || Date.parse(u.at) < r.mgmt_paired_at.getTime()) return false;
  return !u.paired || (!!u.kid && u.kid !== r.mgmt_kid);
}

const MESSAGES: Record<ManageReason, string> = {
  no_phone: "No phone reaches this unit, so the server can't make admin calls to it.",
  phone_offline: "The phone this unit is reached through is not connected.",
  unpaired: "This unit has signed management (HaLowRouter 1.9) but is not paired with this server yet: an admin pairs it on its page " +
    "(through a phone an admin approved for it).",
  key_mismatch: "This unit no longer holds the key this server paired it with (a factory reset, or it was paired again elsewhere): " +
    "an admin pairs it again.",
  agent_unsigned: "This unit is paired, but the phone or router it is reached through can't relay signed calls yet (no node.sign): " +
    "update SegAP (or segapd) there.",
  fw_unsupported: "This unit runs firmware before HaLowRouter 1.9, which accepts admin calls from its uplink side only with remote admin " +
    "on (meant for bench units). Update it to 1.9 (signed management) to manage it from here.",
  no_admin: "This unit refuses admin calls from its uplink side (remote admin off). HaLowRouter 1.9 adds signed management.",
};

export const manageMessage = (reason: ManageReason): string => MESSAGES[reason];

/** How admin calls to the unit go now ([NodeManage]); `manageable` is `path !== null`. */
export function manageOf(r: ManageRow): NodeManage {
  const out = (path: NodeManage["path"], reason: ManageReason | null): NodeManage => ({ path, reason, message: reason ? MESSAGES[reason] : null });
  if (!r.via_device_id) return out(null, "no_phone");
  if (!r.via_device_online) return out(null, "phone_offline");
  const usb = !!r.via_serial;
  const capable = mgmtCapable(r);
  if (capable && r.mgmt_key_enc) {
    if (keyMismatch(r)) return out(usb ? "basic" : null, "key_mismatch");
    if (agentSigns(r)) return out("signed", null);
    return out(usb ? "basic" : null, "agent_unsigned");
  }
  if (capable) return out(usb || r.manageable ? "basic" : null, "unpaired");
  if (usb || r.manageable) return out("basic", null);
  return out(null, r.fw && versionCmp(r.fw, MGMT_FW) < 0 ? "fw_unsupported" : "no_admin");
}

/* ---------------------------------------------------------------- pending changes */

export interface PendingRow {
  id: number | string;
  node_id: string;
  kind: "config" | "firmware";
  state: PendingState;
  auto_confirm: boolean;
  user_id: string | null;
  username?: string | null;
  confirm_s: number;
  reboot: boolean;
  unit_rev: string | null;
  prev_unit_rev: string | null;
  revision_id: number | string | null;
  prev_revision_id: number | string | null;
  fw_version: string | null;
  fw_before: string | null;
  boot_before: string | null;
  boot_seen: string | null;
  reboots: number;
  paths: string[];
  deadline: string | Date;
  verified_at: string | Date | null;
  message: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  finished_at: string | Date | null;
  /** A job's change (services/jobs.ts), and whether the job decides its confirm. */
  job_id?: number | string | null;
  job_hold?: boolean;
}

const isoOf = (v: string | Date | null | undefined): string | null => (v == null ? null : iso(typeof v === "string" ? new Date(v) : v));

export function toPending(p: PendingRow, st: MgmtState = {}): NodePending {
  const open = p.finished_at == null;
  const remainingS = !open ? null
    : p.kind === "config" ? st.configPending?.remainingS ?? null
    : st.fwup?.pendingVerify ? st.fwup.remainingS ?? null : null;
  return {
    id: String(p.id),
    kind: p.kind,
    state: p.state,
    autoConfirm: p.auto_confirm,
    confirmS: p.confirm_s,
    deadline: isoOf(p.deadline)!,
    remainingS,
    reboot: p.reboot,
    paths: p.paths ?? [],
    fwVersion: p.fw_version,
    fwBefore: p.fw_before,
    verified: p.verified_at != null,
    reboots: p.reboots,
    message: p.message,
    createdAt: isoOf(p.created_at)!,
    finishedAt: isoOf(p.finished_at),
    user: p.user_id ? { id: p.user_id, username: p.username ?? "?" } : null,
  };
}

/** The unit's signed management as the API shows it ([NodeMgmt]). */
export function mgmtSummary(r: ManageRow): NodeMgmt {
  const st = mgmtState(r);
  const p = obj(r.pending) as PendingRow | null;
  return {
    capable: mgmtCapable(r),
    caps: mgmtCapsOf(r),
    paired: !!r.mgmt_key_enc,
    kid: r.mgmt_key_enc ? r.mgmt_kid : null,
    pairedAt: r.mgmt_key_enc ? iso(r.mgmt_paired_at) : null,
    unit: st.unit ?? null,
    parentPair: st.parentPair ?? null,
    authFail: st.authFail ?? null,
    defaultPass: st.defaultPass ?? null,
    restartPending: r.restart_pending,
    pending: p ? toPending(p, st) : null,
    fwup: st.fwup ?? null,
  };
}

/* ---------------------------------------------------------------- state patches (merged into nodes.mgmt) */

/** What a unit's own status says about its management (merged into nodes.mgmt), or null when nothing. */
export function statusMgmtPatch(st: BoardStatus, at: Date): MgmtState | null {
  const patch: MgmtState = {};
  if (st.mgmt) {
    if (st.mgmt.paired !== null) patch.unit = { paired: st.mgmt.paired, kid: st.mgmt.kid, at: at.toISOString() };
    patch.authFail = st.mgmt.authFail;
    patch.lastOkS = st.mgmt.lastOkS;
  }
  if (st.configPending !== undefined) patch.configPending = st.configPending;
  if (st.defaultPass !== null) patch.defaultPass = st.defaultPass;
  if (!Object.keys(patch).length) return null;
  patch.statusAt = at.toISOString();
  return patch;
}

/** What the open GET /api/mgmt answer says (merged into nodes.mgmt). */
export function answerMgmtPatch(a: MgmtAnswer, at: Date): MgmtState {
  return {
    api: a.api, fw: a.fw, board: a.board, fm: a.fm, boot: a.boot, parentPair: a.parentPair, mgmtAt: at.toISOString(),
    ...(a.paired !== null ? { unit: { paired: a.paired, kid: a.kid, at: at.toISOString() } } : {}),
  };
}

/**
 * SET items of an UPDATE of nodes for what a unit's own status says about its management ([st], read at $[at]):
 * sys.caps (parameter $[caps]), the management state merged into nodes.mgmt ($[patch]), and a pending restart
 * cleared once its uptime ($[up]) shows it restarted since.
 */
export const statusMgmtSet = (caps: number, patch: number, up: number) =>
  `caps = coalesce($${caps}::jsonb, caps), mgmt = coalesce(mgmt, '{}'::jsonb) || coalesce($${patch}::jsonb, '{}'::jsonb),
   restart_pending = CASE WHEN restart_pending AND $${up}::float8 IS NOT NULL AND restart_pending_at < now() - make_interval(secs => $${up}::float8)
                          THEN false ELSE restart_pending END`;

/** The parameters of [statusMgmtSet] for status [st]: caps, patch, uptime. */
export function statusMgmtParams(st: BoardStatus | null, at = new Date()): [string | null, string | null, number | null] {
  if (!st) return [null, null, null];
  const patch = statusMgmtPatch(st, at);
  return [st.caps ? JSON.stringify(st.caps) : null, patch ? JSON.stringify(patch) : null, st.uptimeS];
}
