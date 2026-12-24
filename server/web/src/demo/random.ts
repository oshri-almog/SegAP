/* Deterministic helpers for the demo's fictional data: a seeded generator, hashes and smooth noise. */

/** A 32-bit FNV-1a hash of [s], starting from [seed]. */
export function hash32(s: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** A number in [0, 1) fixed by [key]. */
export function unit(key: string): number {
  // a second round spreads keys that differ only in their last characters
  return hash32(String(hash32(key)), 0x9e3779b9) / 0x1_0000_0000;
}

/** A seeded generator (mulberry32): the same seed, the same sequence. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

/** A 24-hex-digit id of a JSON value (key order does not matter): a configuration's `rev`. */
export function revOf(value: unknown): string {
  const text = canonical(value);
  return [0x811c9dc5, 0x01234567, 0x89abcdef].map((s) => hash32(text, s).toString(16).padStart(8, "0")).join("");
}

/** JSON with sorted keys. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

/**
 * Smooth noise in about [-1, 1] at time [t] (ms) for [key]: a daily swing plus slower and faster waves whose
 * phases depend on the key, so each series has its own shape and the same key always gives the same curve.
 */
export function wave(key: string, t: number): number {
  const p1 = unit(`${key}:p1`) * 2 * Math.PI;
  const p2 = unit(`${key}:p2`) * 2 * Math.PI;
  const p3 = unit(`${key}:p3`) * 2 * Math.PI;
  const day = Math.sin((t / 86_400_000) * 2 * Math.PI + p1);
  const slow = Math.sin((t / 10_800_000) * 2 * Math.PI + p2);
  const fast = Math.sin((t / 2_220_000) * 2 * Math.PI + p3);
  return 0.55 * day + 0.3 * slow + 0.15 * fast;
}

/** Like wave(), without the fast part: a curve that changes over hours. */
export function slowWave(key: string, t: number): number {
  const p1 = unit(`${key}:p1`) * 2 * Math.PI;
  const p2 = unit(`${key}:p2`) * 2 * Math.PI;
  return 0.65 * Math.sin((t / 86_400_000) * 2 * Math.PI + p1) + 0.35 * Math.sin((t / 10_800_000) * 2 * Math.PI + p2);
}

/** Noise in [-1, 1] that is constant within each [stepMs] slot of time. */
export function jitter(key: string, t: number, stepMs: number): number {
  return unit(`${key}:${Math.floor(t / stepMs)}`) * 2 - 1;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** Metres between two points (equirectangular: fine for a few kilometres). */
export function metres(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const x = (((b.lon - a.lon) * Math.PI) / 180) * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  const y = ((b.lat - a.lat) * Math.PI) / 180;
  return Math.sqrt(x * x + y * y) * 6_371_000;
}

/** The point [dx] metres east and [dy] metres north of [p]. */
export function offset(p: { lat: number; lon: number }, dx: number, dy: number): { lat: number; lon: number } {
  return { lat: p.lat + dy / 111_320, lon: p.lon + dx / (111_320 * Math.cos((p.lat * Math.PI) / 180)) };
}

/** A plausible HaLow signal at [m] metres: about -60 dBm at 30 m, -80 dBm at 300 m, -86 dBm at 650 m. */
export function rssiAtDistance(m: number): number {
  return -30 - 20 * Math.log10(Math.max(1, m));
}

/** A hotspot client's MAC fixed by [key]: the demo's fictional 0E:5E:A1 prefix and three bytes from the key. */
export function clientMacOf(key: string): string {
  return `0E:5E:A1:${macOf(key).slice(9)}`;
}

/** A MAC address fixed by [key] (locally administered, upper case). */
export function macOf(key: string): string {
  const h1 = hash32(key);
  const h2 = hash32(key, 0x2545f491);
  const bytes = [0x02 | ((h1 >>> 24) & 0xfc), (h1 >>> 16) & 0xff, (h1 >>> 8) & 0xff, h1 & 0xff, (h2 >>> 8) & 0xff, h2 & 0xff];
  return bytes.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
}
