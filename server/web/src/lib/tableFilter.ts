/*
 * Excel-like column filters for tables. A filterable column gives the text(s) a row shows in it; a filter is a
 * checked list of those values. Rows are kept when one of their values is checked. A filter is stored as the
 * smaller of the two lists, the values checked ("include") or the values unchecked ("exclude"), so in a live
 * table a new value shows when you only hid a few ("exclude") and stays hidden when you picked a few ("include").
 */
import { compareValues } from "./sort";

/** A row's value(s) in a filterable column; null, "" or [] is "(Blank)". */
export type FilterValue = string | readonly string[] | null | undefined;
export interface ColumnFilter {
  mode: "include" | "exclude";
  values: readonly string[];
}
/** Column key → its filter. A column without an entry is not filtered. */
export type Filters = Readonly<Record<string, ColumnFilter>>;
export type FilterGetters<T> = Readonly<Record<string, (row: T) => FilterValue>>;

/** The key of an empty value (never a real cell text). */
export const BLANK = "\u0000blank";
export const BLANK_LABEL = "(Blank)";

/** A row's filter keys in a column: its trimmed, distinct texts, or [BLANK]. */
export function valueKeys(v: FilterValue): string[] {
  const list = v == null ? [] : typeof v === "string" ? [v] : v;
  const keys = [...new Set(list.map((s) => s.trim()).filter((s) => s !== ""))];
  return keys.length > 0 ? keys : [BLANK];
}

/** Whether [value] is checked in [filter] (no filter: everything is). */
export function isChecked(filter: ColumnFilter | undefined, value: string): boolean {
  if (!filter) return true;
  const listed = filter.values.includes(value);
  return filter.mode === "include" ? listed : !listed;
}

/** The filter for [checked] out of [all] offered values: null when all are checked (no filter). */
export function makeFilter(all: readonly string[], checked: ReadonlySet<string>): ColumnFilter | null {
  const on = all.filter((v) => checked.has(v));
  const off = all.filter((v) => !checked.has(v));
  if (off.length === 0) return null;
  return on.length < off.length ? { mode: "include", values: on } : { mode: "exclude", values: off };
}

function passes(keys: readonly string[], f: ColumnFilter, set: ReadonlySet<string>): boolean {
  return f.mode === "include" ? keys.some((k) => set.has(k)) : keys.some((k) => !set.has(k));
}

/** The filters that apply: those of columns that have a getter. */
export function activeFilters<T>(filters: Filters, getters: FilterGetters<T>): [string, ColumnFilter][] {
  return Object.entries(filters).filter(([k]) => typeof getters[k] === "function");
}

/** The rows that pass every filter, except column [skip]'s (in their order). */
export function applyFilters<T>(rows: readonly T[], filters: Filters, getters: FilterGetters<T>, skip?: string): T[] {
  const list = activeFilters(filters, getters)
    .filter(([k]) => k !== skip)
    .map(([k, f]) => ({ get: getters[k]!, f, set: new Set(f.values) }));
  if (list.length === 0) return [...rows];
  return rows.filter((row) => list.every(({ get, f, set }) => passes(valueKeys(get(row)), f, set)));
}

export interface FilterOption {
  value: string;
  label: string;
  /** Rows (passing the other columns' filters) that show it. */
  count: number;
}

/**
 * The values column [key] offers, as in Excel: from the rows that pass every other column's filter, with how
 * many rows show each. Values in [order] come first in that order, the rest in natural order, "(Blank)" last.
 */
export function filterOptions<T>(rows: readonly T[], key: string, filters: Filters, getters: FilterGetters<T>, order?: readonly string[]): FilterOption[] {
  const get = getters[key];
  if (!get) return [];
  const counts = new Map<string, number>();
  for (const row of applyFilters(rows, filters, getters, key)) {
    for (const k of valueKeys(get(row))) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const rank = (v: string) => {
    if (v === BLANK) return Number.MAX_SAFE_INTEGER;
    const i = order?.indexOf(v) ?? -1;
    return i >= 0 ? i : (order?.length ?? 0);
  };
  return [...counts.entries()]
    .map(([value, count]) => ({ value, label: value === BLANK ? BLANK_LABEL : value, count }))
    .sort((a, b) => rank(a.value) - rank(b.value) || compareValues(a.value, b.value));
}
