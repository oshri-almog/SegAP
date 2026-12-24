/*
 * Defensive readers for JSON whose shape we don't control (raw HaLowRouter answers, telemetry). Each returns null
 * (or an empty array) instead of throwing when a value is missing or of another type.
 */

export type Json = Record<string, unknown>;

export function isObj(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function obj(o: unknown, key: string): Json | null {
  if (!isObj(o)) return null;
  const v = o[key];
  return isObj(v) ? v : null;
}

export function arr(o: unknown, key: string): unknown[] {
  if (!isObj(o)) return [];
  const v = o[key];
  return Array.isArray(v) ? v : [];
}

export function str(o: unknown, key: string): string | null {
  if (!isObj(o)) return null;
  const v = o[key];
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

export function num(o: unknown, key: string): number | null {
  if (!isObj(o)) return null;
  const v = o[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

export function bool(o: unknown, key: string): boolean | null {
  if (!isObj(o)) return null;
  const v = o[key];
  return typeof v === "boolean" ? v : null;
}

/** First non-null value among several keys (firmware versions renamed a few fields). */
export function numOf(o: unknown, ...keys: string[]): number | null {
  for (const k of keys) {
    const v = num(o, k);
    if (v !== null) return v;
  }
  return null;
}

export function strOf(o: unknown, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = str(o, k);
    if (v !== null && v !== "") return v;
  }
  return null;
}

export function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** Deep equality for JSON values (key order ignored). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && jsonEqual(a[k], b[k]));
  }
  return false;
}
