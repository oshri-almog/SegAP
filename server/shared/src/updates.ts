/*
 * Firmware updates from releases (the device page's Software card, `esp32.update`): how versions compare, the window in which
 * an automatic install may start, and what the server's automatic update (api services/autoupdate.ts) does with one device
 * now. Pure; the answers of the API are here too.
 */
import { HHMM_RE, type UpdateAuto, type UpdateWindow } from "./esp32Config.js";

/** a newer than b: the numbers compared part by part (0.6.0-1 > 0.5.0-12), as the Software card always did. */
export function newerVersion(a: string, b: string): boolean {
  const pa = a.split(/[.-]/).map(Number), pb = b.split(/[.-]/).map(Number);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) if (pa[i] !== pb[i]) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return pa.length > pb.length;
}

/** "02:30" → 150; null: not a time of day. */
export function minutesOfDay(hhmm: string): number | null {
  if (!HHMM_RE.test(hhmm)) return null;
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/**
 * Whether an automatic install may start at [at]: inside [w] (from included, to not; `to` before `from` runs past midnight)
 * in the device's local time, [offsetMin] minutes east of UTC. null, or the same time twice: any time.
 */
export function inUpdateWindow(w: UpdateWindow | null | undefined, at: Date | number, offsetMin = 0): boolean {
  if (!w) return true;
  const from = minutesOfDay(w.from);
  const to = minutesOfDay(w.to);
  if (from === null || to === null || from === to) return true;
  const t = ((Math.floor(new Date(at).getTime() / 60_000) + offsetMin) % 1440 + 1440) % 1440;
  return from < to ? t >= from && t < to : t >= from || t < to;
}

/** "02:00-05:00". */
export const windowText = (w: UpdateWindow | null | undefined): string => (w ? `${w.from}-${w.to}` : "any time");

export interface ReleaseEntry {
  version: string;
  prerelease?: boolean;
}

export interface AutoUpgradeInput {
  /** The device's `esp32.update` with the defaults (readEsp32). */
  update: { auto: UpdateAuto; window: UpdateWindow | null; pre: boolean };
  /** The version it runs; null: not known. */
  current: string | null;
  /** `segapd.upgrade.status.running`: an update runs, or its firmware is on trial. */
  running: boolean;
  /** It runs in safe mode (telemetry `router.safeMode`). */
  safeMode?: boolean;
  /** `segapd.releases`' list. */
  releases: readonly ReleaseEntry[];
  /** The versions that went back on it after an automatic upgrade: never installed by itself again. */
  rolledBack: readonly string[];
  now: Date | number;
  /** Its local time, minutes east of UTC (unknown: 0, UTC). */
  offsetMin?: number;
}

/** `upgrade`: the version to install now; else `skip` says why not (`version`: the one it would be). */
export type AutoUpgradeDecision = { upgrade: string } | { skip: string; version?: string };

/**
 * What the server's automatic update does with one connected device now (services/autoupdate.ts): the newest release newer
 * than the one it runs (pre-releases only with `pre`) that never went back there after an automatic upgrade, inside its window,
 * and only while no update or trial runs on it.
 */
export function autoUpgradeDecision(i: AutoUpgradeInput): AutoUpgradeDecision {
  if (i.update.auto !== "server") return { skip: "automatic updates from this server are off" };
  if (!i.current) return { skip: "the version it runs isn't known" };
  if (i.running) return { skip: "an update runs, or its firmware is still on trial" };
  if (i.safeMode) return { skip: "it runs in safe mode" };
  const current = i.current;
  const newer = i.releases
    .filter((r) => (i.update.pre || !r.prerelease) && newerVersion(r.version, current))
    .sort((a, b) => (newerVersion(a.version, b.version) ? -1 : newerVersion(b.version, a.version) ? 1 : 0));
  const pick = newer.find((r) => !i.rolledBack.includes(r.version));
  if (!pick) {
    return newer.length
      ? { skip: `${newer.map((r) => r.version).join(", ")} went back after an automatic upgrade: not installed by itself again` }
      : { skip: `${current} is the newest release${i.update.pre ? "" : " (pre-releases don't count)"}` };
  }
  if (!inUpdateWindow(i.update.window, i.now, i.offsetMin ?? 0)) {
    return { skip: `${pick.version} waits for the window ${windowText(i.update.window)}${i.offsetMin ? "" : " (UTC)"}`, version: pick.version };
  }
  return { upgrade: pick.version };
}

/* ---------------------------------------------------------------- the API's answer (GET /devices/:id/software) */

export type AutoUpgradeOutcome = "started" | "ok" | "rolled-back" | "failed" | "refused" | "unknown";

/** `auto` of GET /devices/:id/software, for ESP32 devices: their `esp32.update` and what the server did by itself. */
export interface SoftwareAuto {
  source: UpdateAuto;
  checkH: number;
  window: UpdateWindow | null;
  pre: boolean;
  /** The time zone of `window` as this server counts it: it doesn't know the device's, so UTC. */
  timeZone: "UTC";
  /** The server's last look at it (auto "server"), and what it found. */
  checkedAt: string | null;
  note: string | null;
  /** The server's last automatic upgrade of it. */
  lastTry: { at: string; version: string; from: string | null; outcome: AutoUpgradeOutcome; message: string | null } | null;
  /** Versions that went back after an automatic upgrade: the server doesn't install them by itself again. */
  rolledBack: string[];
}
