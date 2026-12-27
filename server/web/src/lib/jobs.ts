/*
 * Pure helpers for the job pages: colours and words for job and unit states, and the network change a unit's
 * configuration edit makes (its HaLow network keys, which only a network job changes on an AP and its stations).
 */
import type { MantineColor } from "@mantine/core";
import {
  JOB_KIND_LABELS, JOB_UNIT_FINAL, SECRET_MASK, getPath, type JobCounts, type JobPhase, type JobState, type JobUnit, type JobUnitState, type NetworkChange,
} from "@segap/shared";

type J = Record<string, unknown>;

export const JOB_STATE_COLOR: Record<JobState, MantineColor> = { running: "blue", done: "teal", failed: "red", cancelled: "gray" };

export const JOB_PHASE_LABEL: Record<JobPhase, string> = {
  checking: "checking",
  applying: "applying",
  verifying: "verifying",
  confirming: "confirming",
  waves: "waves",
  rolling: "rolling out",
  reverting: "units going back",
  done: "done",
};

export const UNIT_STATE_COLOR: Record<JobUnitState, MantineColor> = {
  waiting: "gray",
  checking: "blue",
  applying: "blue",
  applied: "indigo",
  installing: "indigo",
  verifying: "violet",
  verified: "violet",
  confirming: "cyan",
  confirmed: "teal",
  unchanged: "teal",
  skipped: "gray",
  failed: "red",
  reverted: "orange",
  cancelled: "gray",
};

/** What each unit state means, for a tooltip. */
export const UNIT_STATE_HELP: Record<JobUnitState, string> = {
  waiting: "Not started yet.",
  checking: "The server checks it can take the change.",
  applying: "The change (or the install) is being sent.",
  applied: "The unit took the change and restarts into it.",
  installing: "Downloading, flashing and restarting into the new firmware.",
  verifying: "The server reads the unit back.",
  verified: "The unit shows the change; the server confirms it next.",
  confirming: "The server confirms the change on the unit.",
  confirmed: "Kept.",
  unchanged: "It needed no change; the server checked it came back.",
  skipped: "Nothing to do on this unit.",
  failed: "It failed: see the message.",
  reverted: "The unit went back by itself (its revert timer ran out, or its firmware rolled back).",
  cancelled: "Never started: the job stopped before it.",
};

export const unitFinal = (s: JobUnitState) => JOB_UNIT_FINAL.includes(s);

/** A job kind in words (JOB_KIND_LABELS; a kind it doesn't list yet, such as a HaLow mesh's, still reads). */
export function jobKindLabel(kind: string): string {
  return (JOB_KIND_LABELS as Record<string, string>)[kind] ?? (kind === "mesh" ? "HaLow mesh" : kind);
}

/** A config set's job on its HaLow units: kind template without a template, `params` { setId, setRev, setName, system, manual }. */
export interface SetJobInfo {
  setId: string | null;
  setName: string;
  setRev: number | null;
  /** Started by the server (a set saved, its round every 5 minutes), not by someone's Sync now. */
  system: boolean;
  manual: boolean;
}

export function setJobOf(job: { kind: string; templateId: string | null; params?: Record<string, unknown> | null }): SetJobInfo | null {
  const p = job.params ?? {};
  if (job.kind !== "template" || job.templateId !== null || typeof p["setName"] !== "string") return null;
  return {
    setId: typeof p["setId"] === "string" ? p["setId"] : null,
    setName: p["setName"],
    setRev: typeof p["setRev"] === "number" ? p["setRev"] : null,
    system: p["system"] === true,
    manual: p["manual"] === true,
  };
}

/** "Config set Park crew rev 3". */
export function setJobText(s: SetJobInfo): string {
  return `Config set ${s.setName}${s.setRev !== null ? ` rev ${s.setRev}` : ""}`;
}

/** A mesh job unit's role in the mesh (`data.meshRole`; the unit's role is "ap" for gateways, "station" for points), or null. */
export function meshRoleOf(u: JobUnit): "gateway" | "point" | null {
  const data = (u as JobUnit & { data?: unknown }).data;
  const r = data && typeof data === "object" ? (data as { meshRole?: unknown }).meshRole : undefined;
  return r === "gateway" || r === "point" ? r : null;
}

/** Percentages for a progress bar: ok, failed, active (of all units). */
export function progressParts(c: JobCounts): { ok: number; failed: number; active: number } {
  const t = Math.max(1, c.total);
  return { ok: (100 * c.ok) / t, failed: (100 * (c.failed + c.cancelled)) / t, active: (100 * c.active) / t };
}

/** The HaLow network key paths: an AP's change of one of them goes to every station with it (a network job). */
export function isNetworkPath(path: string): boolean {
  return /^halow\.(region|channel|bw|ssid|pass|open)$/.test(path) || /^halow\.lan\.[a-z_]+$/.test(path);
}

const LAN_KEYS = ["ip", "mask", "nat", "dhcp", "dhcp_start", "dhcp_end", "lease_min"] as const;

/**
 * The network change an edit of an AP's configuration makes ([before] as loaded, [after] edited; secrets masked as
 * the server sends them: a password left masked or blank is unchanged), or null when it changes none of the HaLow
 * network's keys. Values the network change can't carry (a channel that is not a number) are left out.
 */
export function networkChangeFromEdit(before: J, after: J): NetworkChange | null {
  const out: NetworkChange = {};
  const changed = (p: string) => JSON.stringify(getPath(before, p)) !== JSON.stringify(getPath(after, p)) && getPath(after, p) !== undefined;
  const v = (p: string) => getPath(after, p);
  if (changed("halow.region") && typeof v("halow.region") === "string") out.region = v("halow.region") as string;
  if (changed("halow.channel") && typeof v("halow.channel") === "number") out.channel = v("halow.channel") as number;
  const bw = v("halow.bw");
  if (changed("halow.bw") && (bw === 1 || bw === 2 || bw === 4 || bw === 8)) out.bw = bw;
  if (changed("halow.ssid") && typeof v("halow.ssid") === "string" && v("halow.ssid") !== "") out.ssid = v("halow.ssid") as string;
  const pass = v("halow.pass");
  if (typeof pass === "string" && pass !== "" && pass !== SECRET_MASK && changed("halow.pass")) out.pass = pass;
  if (changed("halow.open") && typeof v("halow.open") === "boolean") out.open = v("halow.open") as boolean;
  const lan: NonNullable<NetworkChange["lan"]> = {};
  for (const k of LAN_KEYS) {
    const p = `halow.lan.${k}`;
    if (!changed(p)) continue;
    const x = v(p);
    if ((k === "nat" || k === "dhcp") && typeof x === "boolean") lan[k] = x;
    else if (k === "lease_min" && typeof x === "number") lan[k] = x;
    else if (k !== "nat" && k !== "dhcp" && k !== "lease_min" && typeof x === "string") lan[k] = x;
  }
  if (Object.keys(lan).length) out.lan = lan;
  return Object.keys(out).length ? out : null;
}

/** A short description of [change] for people: "channel 44 · 8 MHz, new password". */
export function describeNetworkChange(change: NetworkChange): string {
  const parts: string[] = [];
  if (change.region) parts.push(`region ${change.region}`);
  if (change.channel !== undefined) parts.push(`channel ${change.channel}`);
  if (change.bw !== undefined) parts.push(`${change.bw} MHz`);
  if (change.ssid) parts.push(`SSID ${change.ssid}`);
  if (change.pass !== undefined) parts.push(typeof change.pass === "string" ? "new password" : "new random password");
  if (change.open !== undefined) parts.push(change.open ? "open network" : "closed network");
  if (change.lan) parts.push(`HaLow LAN (${Object.keys(change.lan).join(", ")})`);
  return parts.join(", ") || "nothing";
}

/** Seconds until [iso], or null. */
export function secondsUntil(iso: string | null, now = Date.now()): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.max(0, Math.round((t - now) / 1000));
}

/** Compares dotted versions ("1.9.0" > "1.8.12"); text after a dash is ignored. */
export function versionCmp(a: string, b: string): number {
  const parts = (v: string) => v.split("-")[0]!.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The newest of [versions] (nulls skipped), or null. */
export function versionLatest(versions: (string | null | undefined)[]): string | null {
  let best: string | null = null;
  for (const v of versions) if (v && (best === null || versionCmp(v, best) > 0)) best = v;
  return best;
}
