/*
 * HaLowRouter configurations by key path: what changed between two configs, and the partial document a signed
 * POST /api/config sends (HaLowRouter 1.9 merges a posted document onto its saved config, MGMT.md §8). Pure, shared by
 * the server (which sends it) and the web UI (which shows the diff by key path before saving).
 *
 * A key path is dotted ("halow.lan.nat"). Objects are walked; arrays and scalars are leaves: an array is always
 * sent whole, and some arrays only together with another (ARRAY_GROUPS: a BASE's name goes with its BSSID).
 */

type J = Record<string, unknown>;
const isObj = (v: unknown): v is J => !!v && typeof v === "object" && !Array.isArray(v);

/** JSON with sorted keys: equal values give equal text. */
export function canonText(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonText).join(",")}]`;
  return `{${Object.keys(v as J).sort().map((k) => `${JSON.stringify(k)}:${canonText((v as J)[k])}`).join(",")}}`;
}

/** Arrays a unit takes only together (config.cpp parses them as one list): when one changes, both are sent. */
export const ARRAY_GROUPS: readonly (readonly string[])[] = [["halow.bases", "halow.base_names"]];

/**
 * Keys never sent to a unit: its own read-only ones (`rev`, the `*_set` flags of masked secrets, MGMT.md §7) and the
 * legacy top-level `wan.*` address keys (they address the primary uplink, whichever it is; `wan.ifs.*` says which).
 */
export function sendablePath(path: string): boolean {
  if (path === "rev") return false;
  if (/(^|\.)[A-Za-z0-9_]+_set$/.test(path)) return false;
  if (/^wan\.(dhcp|ip|mask|gw|dns1|dns2)$/.test(path)) return false;
  return true;
}

/** Every leaf of [v] by key path (arrays and scalars are leaves; an empty object is a leaf too). */
export function leafPaths(v: unknown, prefix = "", out = new Map<string, unknown>()): Map<string, unknown> {
  if (isObj(v) && Object.keys(v).length) {
    for (const [k, x] of Object.entries(v)) leafPaths(x, prefix ? `${prefix}.${k}` : k, out);
  } else if (prefix) {
    out.set(prefix, v);
  }
  return out;
}

/** The value at dotted [path] in [v], undefined when absent. */
export function getPath(v: unknown, path: string): unknown {
  let cur: unknown = v;
  for (const s of path.split(".")) {
    if (Array.isArray(cur) && /^\d+$/.test(s)) cur = cur[Number(s)];
    else if (isObj(cur)) cur = cur[s];
    else return undefined;
  }
  return cur;
}

/** Sets dotted [path] in [target] to [value], creating objects on the way. */
export function setPath(target: J, path: string, value: unknown): void {
  const steps = path.split(".");
  let cur: J = target;
  for (const s of steps.slice(0, -1)) {
    if (!isObj(cur[s])) cur[s] = {};
    cur = cur[s] as J;
  }
  cur[steps[steps.length - 1]!] = value;
}

export interface ConfigDiff {
  /** Leaves whose value differs, or that [after] adds. */
  changed: string[];
  /** Leaves [after] no longer has: a partial document cannot remove a key (the unit keeps it). */
  removed: string[];
}

/** What changed from [before] to [after], by key path, sorted. */
export function diffConfig(before: unknown, after: unknown): ConfigDiff {
  const a = leafPaths(before);
  const b = leafPaths(after);
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [p, v] of b) if (!a.has(p) || canonText(a.get(p)) !== canonText(v)) changed.push(p);
  for (const p of a.keys()) {
    // a leaf that became an object (or the reverse) shows as its new leaves; only what vanished entirely is removed
    if (!b.has(p) && ![...b.keys()].some((q) => q.startsWith(`${p}.`)) && getPath(after, p) === undefined) removed.push(p);
  }
  return { changed: changed.sort(), removed: removed.sort() };
}

/**
 * The partial document that carries the leaves [paths] of [after]: arrays whole, ARRAY_GROUPS together, never a key
 * [sendablePath] refuses. Returns the document and the paths it holds.
 */
export function partialDocument(after: unknown, paths: readonly string[]): { doc: J; paths: string[] } {
  const want = new Set(paths.filter(sendablePath));
  for (const group of ARRAY_GROUPS) {
    if (group.some((g) => want.has(g))) for (const g of group) if (getPath(after, g) !== undefined) want.add(g);
  }
  const doc: J = {};
  const sorted = [...want].sort();
  for (const p of sorted) setPath(doc, p, structuredClone(getPath(after, p)));
  return { doc, paths: sorted };
}
