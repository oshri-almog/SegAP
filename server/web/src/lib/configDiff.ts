/*
 * Config comparison: a structural diff by JSON path (what changed, in words) and a line diff of the pretty JSON
 * (unified or side by side, with context folding). Keys are sorted before the line diff, so a server or firmware
 * that writes keys in another order doesn't show up as a change.
 */
import { diffLines } from "diff";
import { isObj, jsonEqual } from "./json";

/** JSON with object keys sorted (arrays keep their order). */
export function stableStringify(value: unknown, indent = 2): string {
  return JSON.stringify(sortKeys(value), null, indent) ?? "null";
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (isObj(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out[k] = sortKeys(v[k]);
    return out;
  }
  return v;
}

/* ---------------------------------------------------------------- structural diff */

export type ChangeKind = "added" | "removed" | "changed";

export interface PathChange {
  path: string;
  kind: ChangeKind;
  before?: unknown;
  after?: unknown;
}

/** Keys that identify the entries of a list, so entries are matched even when the list is reordered. */
const IDENTITY_KEYS = ["id", "mac", "serial", "bssid", "name"];

function identityKey(items: unknown[]): string | null {
  if (items.length === 0 || !items.every(isObj)) return null;
  for (const k of IDENTITY_KEYS) {
    const values = items.map((i) => (i as Record<string, unknown>)[k]);
    if (values.every((v) => typeof v === "string" && v !== "") && new Set(values).size === values.length) return k;
  }
  return null;
}

function walk(a: unknown, b: unknown, path: string, out: PathChange[]): void {
  if (jsonEqual(a, b)) return;
  if (isObj(a) && isObj(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) {
      const p = path ? `${path}.${k}` : k;
      const inA = a[k] !== undefined;
      const inB = b[k] !== undefined;
      if (inA && !inB) out.push({ path: p, kind: "removed", before: a[k] });
      else if (!inA && inB) out.push({ path: p, kind: "added", after: b[k] });
      else walk(a[k], b[k], p, out);
    }
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const ka = identityKey(a);
    const kb = identityKey(b);
    const key = a.length === 0 ? kb : b.length === 0 ? ka : ka !== null && ka === kb ? ka : null;
    // Lists of objects with a shared identity: match entries by it ("groups[g1].password").
    if (key) {
      const ida = new Map(a.map((x) => [String((x as Record<string, unknown>)[key]), x]));
      const idb = new Map(b.map((x) => [String((x as Record<string, unknown>)[key]), x]));
      const ids = [...new Set([...ida.keys(), ...idb.keys()])];
      for (const id of ids) {
        const p = `${path}[${id}]`;
        if (!idb.has(id)) out.push({ path: p, kind: "removed", before: ida.get(id) });
        else if (!ida.has(id)) out.push({ path: p, kind: "added", after: idb.get(id) });
        else walk(ida.get(id), idb.get(id), p, out);
      }
      const orderA = a.map((x) => String((x as Record<string, unknown>)[key])).filter((id) => idb.has(id));
      const orderB = b.map((x) => String((x as Record<string, unknown>)[key])).filter((id) => ida.has(id));
      if (!jsonEqual(orderA, orderB)) out.push({ path: `${path} (order)`, kind: "changed", before: orderA, after: orderB });
      return;
    }
    // Lists of plain values (canReach, blockedMacs...): one change for the whole list.
    if (a.every((x) => !isObj(x) && !Array.isArray(x)) && b.every((x) => !isObj(x) && !Array.isArray(x))) {
      out.push({ path, kind: "changed", before: a, after: b });
      return;
    }
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const p = `${path}[${i}]`;
      if (i >= a.length) out.push({ path: p, kind: "added", after: b[i] });
      else if (i >= b.length) out.push({ path: p, kind: "removed", before: a[i] });
      else walk(a[i], b[i], p, out);
    }
    return;
  }
  out.push({ path: path || "(root)", kind: "changed", before: a, after: b });
}

/** What changed from `before` to `after`, one entry per changed leaf, list entry or key. */
export function diffPaths(before: unknown, after: unknown): PathChange[] {
  const out: PathChange[] = [];
  walk(before, after, "", out);
  return out;
}

/** Short human summary: "3 changes: groups[g1].password, ssid and 1 more". */
export function summarizeChanges(changes: PathChange[], max = 3): string {
  if (changes.length === 0) return "no changes";
  const names = changes.slice(0, max).map((c) => c.path);
  const more = changes.length - names.length;
  return `${changes.length} change${changes.length === 1 ? "" : "s"}: ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/* ---------------------------------------------------------------- line diff */

export interface DiffLine {
  type: "add" | "del" | "ctx";
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

/** A fold marker standing for `count` unchanged lines that are not shown. */
export interface DiffFold {
  type: "fold";
  count: number;
}

export type DiffRow = DiffLine | DiffFold;

function splitLines(value: string): string[] {
  const lines = value.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Line diff of two texts (unified order: deletions before additions within a change). */
export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const out: DiffLine[] = [];
  let o = 1;
  let n = 1;
  for (const part of diffLines(oldText, newText)) {
    for (const text of splitLines(part.value)) {
      if (part.added) out.push({ type: "add", text, oldNo: null, newNo: n++ });
      else if (part.removed) out.push({ type: "del", text, oldNo: o++, newNo: null });
      else out.push({ type: "ctx", text, oldNo: o++, newNo: n++ });
    }
  }
  return out;
}

/** Keeps `context` unchanged lines around each change and folds the rest. */
export function foldContext(lines: DiffLine[], context = 3): DiffRow[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((l, i) => {
    if (l.type === "ctx") return;
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) keep[j] = true;
  });
  const out: DiffRow[] = [];
  let folded = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (folded > 0) out.push({ type: "fold", count: folded });
      folded = 0;
      out.push(l);
    } else folded++;
  });
  if (folded > 0) out.push({ type: "fold", count: folded });
  return out;
}

export interface SideBySideRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** Pairs deletions with the additions that replace them, for a two-column view. */
export function sideBySide(rows: DiffRow[]): (SideBySideRow | DiffFold)[] {
  const out: (SideBySideRow | DiffFold)[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  const flush = () => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) out.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = [];
    adds = [];
  };
  for (const r of rows) {
    if (r.type === "del") {
      if (adds.length > 0) flush();
      dels.push(r);
    } else if (r.type === "add") adds.push(r);
    else {
      flush();
      if (r.type === "fold") out.push(r);
      else out.push({ left: r, right: r });
    }
  }
  flush();
  return out;
}

export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.type === "add") added++;
    else if (l.type === "del") removed++;
  }
  return { added, removed };
}

/** Line diff of two configs as sorted, pretty JSON. */
export function configLineDiff(before: unknown, after: unknown): DiffLine[] {
  return lineDiff(stableStringify(before), stableStringify(after));
}
