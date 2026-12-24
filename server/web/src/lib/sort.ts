/* Sorting for tables: empty values always last, numbers by value, text in natural order ("unit 2" < "unit 10"). */

export type SortValue = string | number | boolean | null | undefined;
export type SortDir = "asc" | "desc";

function empty(v: SortValue): boolean {
  return v === null || v === undefined || v === "" || (typeof v === "number" && Number.isNaN(v));
}

export function compareValues(a: SortValue, b: SortValue): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

/** A sorted copy; ties keep their original order. */
export function sortRows<T>(rows: readonly T[], value: (row: T) => SortValue, dir: SortDir = "asc"): T[] {
  const sign = dir === "asc" ? 1 : -1;
  return rows
    .map((row, i) => ({ row, i, v: value(row) }))
    .sort((x, y) => {
      const ex = empty(x.v);
      const ey = empty(y.v);
      if (ex || ey) return ex === ey ? x.i - y.i : ex ? 1 : -1;
      return sign * compareValues(x.v, y.v) || x.i - y.i;
    })
    .map((x) => x.row);
}

/** Case-insensitive match of `query` against any of the given texts. */
export function matchesQuery(query: string, ...texts: (string | null | undefined)[]): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  return texts.some((t) => typeof t === "string" && t.toLowerCase().includes(q));
}
