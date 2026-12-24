/* Time ranges for the statistics charts: presets, custom ranges and a bucket that keeps a chart readable. */

export type RangePreset = "1h" | "24h" | "7d" | "30d" | "custom";

export interface TimeRange {
  preset: RangePreset;
  /** Only for "custom" (epoch ms). */
  from?: number;
  to?: number;
}

export const PRESET_MS: Record<Exclude<RangePreset, "custom">, number> = {
  "1h": 3600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

const BUCKETS: [string, number][] = [
  ["1m", 60],
  ["5m", 300],
  ["15m", 900],
  ["1h", 3600],
  ["3h", 10_800],
  ["6h", 21_600],
  ["1d", 86_400],
];

/** The smallest bucket that keeps a range to at most `maxPoints` points ("1m", "5m", … "1d"). */
export function bucketFor(rangeMs: number, maxPoints = 300): string {
  const needed = rangeMs / 1000 / maxPoints;
  for (const [name, s] of BUCKETS) if (s >= needed) return name;
  return BUCKETS[BUCKETS.length - 1]![0];
}

/** Concrete bounds of a range at `now`. */
export function resolveRange(r: TimeRange, now: number = Date.now()): { from: number; to: number; bucket: string } {
  let from: number;
  let to: number;
  if (r.preset === "custom" && r.from !== undefined && r.to !== undefined && r.to > r.from) {
    from = r.from;
    to = r.to;
  } else {
    const span = r.preset === "custom" ? PRESET_MS["24h"] : PRESET_MS[r.preset];
    to = now;
    from = now - span;
  }
  return { from, to, bucket: bucketFor(to - from) };
}

/** Axis label of a time: hours and minutes within two days, else day and month. */
export function axisTimeFormatter(rangeMs: number): (t: number) => string {
  if (rangeMs <= 2 * 86_400_000) {
    return (t) => new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }
  return (t) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" }) +
    (rangeMs <= 8 * 86_400_000 ? " " + new Date(t).toLocaleTimeString(undefined, { hour: "2-digit" }) : "");
}
