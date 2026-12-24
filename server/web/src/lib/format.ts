/*
 * Display formatting: units (dBm, ms, %, bytes), durations, dates in the browser's locale and relative times.
 * Every function takes null/undefined and answers DASH, so callers can pass optional fields straight through.
 */

export const DASH = "—";

type Num = number | null | undefined;

function isNum(v: Num): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Byte counts, binary steps ("1.5 MB"). */
export function formatBytes(n: Num): string {
  if (!isNum(n)) return DASH;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = Math.abs(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const digits = i === 0 || v >= 100 ? 0 : v >= 10 ? 1 : 2;
  return `${n < 0 ? "-" : ""}${v.toFixed(digits)} ${units[i]}`;
}

/** Throughput in bytes per second ("1.2 MB/s"). */
export function formatRate(bytesPerSec: Num): string {
  if (!isNum(bytesPerSec)) return DASH;
  return `${formatBytes(bytesPerSec)}/s`;
}

/** A PHY rate in kbit/s ("72.2 Mbit/s"). */
export function formatKbps(kbps: Num): string {
  if (!isNum(kbps)) return DASH;
  if (kbps >= 1_000_000) return `${(kbps / 1_000_000).toFixed(2)} Gbit/s`;
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(kbps >= 100_000 ? 0 : 1)} Mbit/s`;
  return `${Math.round(kbps)} kbit/s`;
}

export function formatDbm(v: Num): string {
  return isNum(v) ? `${Math.round(v)} dBm` : DASH;
}

export function formatMs(v: Num): string {
  if (!isNum(v)) return DASH;
  return `${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)} ms`;
}

export function formatPct(v: Num, digits = 0): string {
  return isNum(v) ? `${v.toFixed(digits)} %` : DASH;
}

export function formatTemp(c: Num): string {
  return isNum(c) ? `${c.toFixed(1)} °C` : DASH;
}

export function formatVolts(v: Num): string {
  return isNum(v) ? `${v.toFixed(2)} V` : DASH;
}

export function formatNumber(v: Num, digits = 0): string {
  return isNum(v) ? v.toLocaleString(undefined, { maximumFractionDigits: digits }) : DASH;
}

/** Seconds as "3d 4h", "5h 12m", "4m 3s" or "12s". */
export function formatDuration(seconds: Num): string {
  if (!isNum(seconds)) return DASH;
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

/** ISO string, epoch ms or Date → epoch ms (null when missing or not a date). */
export function toMs(t: string | number | Date | null | undefined): number | null {
  if (t === null || t === undefined || t === "") return null;
  if (t instanceof Date) return Number.isNaN(t.getTime()) ? null : t.getTime();
  if (typeof t === "number") return Number.isFinite(t) ? t : null;
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? null : ms;
}

/** A date and time in the browser's locale. */
export function formatDateTime(t: string | number | Date | null | undefined): string {
  const ms = toMs(t);
  return ms === null ? DASH : new Date(ms).toLocaleString();
}

export function formatDate(t: string | number | Date | null | undefined): string {
  const ms = toMs(t);
  return ms === null ? DASH : new Date(ms).toLocaleDateString();
}

/** "just now", "2 min ago", "3 h ago", "5 days ago"; "in 3 h" for future times. */
export function formatRelative(t: string | number | Date | null | undefined, now: number = Date.now()): string {
  const ms = toMs(t);
  if (ms === null) return DASH;
  const diff = Math.round((now - ms) / 1000);
  const future = diff < 0;
  const s = Math.abs(diff);
  let text: string;
  if (s < 10) return "just now";
  if (s < 60) text = `${s} s`;
  else if (s < 3600) text = `${Math.floor(s / 60)} min`;
  else if (s < 86400) text = `${Math.floor(s / 3600)} h`;
  else if (s < 86400 * 60) {
    const d = Math.floor(s / 86400);
    text = `${d} day${d === 1 ? "" : "s"}`;
  } else {
    const mo = Math.floor(s / (86400 * 30));
    text = `${mo} month${mo === 1 ? "" : "s"}`;
  }
  return future ? `in ${text}` : `${text} ago`;
}

/** Latitude/longitude with 5 decimals (about 1 m). */
export function formatLatLon(lat: Num, lon: Num): string {
  if (!isNum(lat) || !isNum(lon)) return DASH;
  return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

export function osmLink(lat: number, lon: number): string {
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`;
}

/** First non-empty string, else DASH. */
export function orDash(...values: (string | null | undefined)[]): string {
  for (const v of values) if (v !== null && v !== undefined && v.trim() !== "") return v;
  return DASH;
}
