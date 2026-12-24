/* Excel-like column filters (tableFilter.ts). */
import { describe, expect, it } from "vitest";
import { applyFilters, BLANK, BLANK_LABEL, filterOptions, isChecked, makeFilter, valueKeys, type FilterGetters, type Filters } from "./tableFilter";

interface Row {
  name: string;
  status: string;
  tags: string[];
  owner: string | null;
}
const rows: Row[] = [
  { name: "unit 10", status: "Online", tags: ["tag:a"], owner: "ada" },
  { name: "unit 2", status: "Offline", tags: ["tag:a", "tag:b"], owner: null },
  { name: "laptop", status: "Online", tags: [], owner: "olga" },
  { name: "car", status: "Waiting", tags: ["tag:b"], owner: "" },
];
const getters: FilterGetters<Row> = { name: (r) => r.name, status: (r) => r.status, tags: (r) => r.tags, owner: (r) => r.owner };
const names = (list: Row[]) => list.map((r) => r.name);

describe("valueKeys", () => {
  it("trims, drops empty texts and repeats; an empty value is BLANK", () => {
    expect(valueKeys(" a ")).toEqual(["a"]);
    expect(valueKeys(["a", "a ", "b", ""])).toEqual(["a", "b"]);
    for (const v of [null, undefined, "", "  ", []]) expect(valueKeys(v)).toEqual([BLANK]);
  });
});

describe("makeFilter and isChecked", () => {
  const all = ["a", "b", "c", "d"];
  it("is no filter when everything is checked", () => {
    expect(makeFilter(all, new Set(all))).toBeNull();
    expect(isChecked(undefined, "x")).toBe(true);
  });
  it("keeps the shorter list: a few hidden is exclude, a few picked is include", () => {
    const hid = makeFilter(all, new Set(["a", "b", "c"]))!;
    expect(hid).toEqual({ mode: "exclude", values: ["d"] });
    expect(isChecked(hid, "a")).toBe(true);
    expect(isChecked(hid, "d")).toBe(false);
    // a value that appears later shows: only "d" was hidden
    expect(isChecked(hid, "new")).toBe(true);
    const picked = makeFilter(all, new Set(["b"]))!;
    expect(picked).toEqual({ mode: "include", values: ["b"] });
    expect(isChecked(picked, "b")).toBe(true);
    // a value that appears later stays hidden: only "b" was picked
    expect(isChecked(picked, "new")).toBe(false);
    // nothing checked: nothing shows, also values that appear later
    const none = makeFilter(all, new Set())!;
    expect(none).toEqual({ mode: "include", values: [] });
    expect(isChecked(none, "a") || isChecked(none, "new")).toBe(false);
  });
});

describe("applyFilters", () => {
  it("keeps every row without filters, and ignores filters of columns it has no getter for", () => {
    expect(names(applyFilters(rows, {}, getters))).toEqual(["unit 10", "unit 2", "laptop", "car"]);
    expect(applyFilters(rows, { gone: { mode: "include", values: ["x"] } }, getters)).toHaveLength(4);
  });
  it("keeps a row when one of its values is checked; filters on several columns all apply", () => {
    const f: Filters = { status: { mode: "exclude", values: ["Offline"] } };
    expect(names(applyFilters(rows, f, getters))).toEqual(["unit 10", "laptop", "car"]);
    const tags: Filters = { tags: { mode: "include", values: ["tag:b"] } };
    expect(names(applyFilters(rows, tags, getters))).toEqual(["unit 2", "car"]);
    expect(names(applyFilters(rows, { ...f, ...tags }, getters))).toEqual(["car"]);
    // "(Blank)": no tags, no owner (null and "" alike)
    expect(names(applyFilters(rows, { tags: { mode: "include", values: [BLANK] } }, getters))).toEqual(["laptop"]);
    expect(names(applyFilters(rows, { owner: { mode: "exclude", values: [BLANK] } }, getters))).toEqual(["unit 10", "laptop"]);
  });
});

describe("filterOptions", () => {
  it("lists each value once with its count, naturally sorted, (Blank) last", () => {
    expect(filterOptions(rows, "name", {}, getters)).toEqual([
      { value: "car", label: "car", count: 1 },
      { value: "laptop", label: "laptop", count: 1 },
      { value: "unit 2", label: "unit 2", count: 1 },
      { value: "unit 10", label: "unit 10", count: 1 },
    ]);
    expect(filterOptions(rows, "tags", {}, getters)).toEqual([
      { value: "tag:a", label: "tag:a", count: 2 },
      { value: "tag:b", label: "tag:b", count: 2 },
      { value: BLANK, label: BLANK_LABEL, count: 1 },
    ]);
  });
  it("puts the given order first", () => {
    expect(filterOptions(rows, "status", {}, getters, ["Waiting", "Online"]).map((o) => o.value)).toEqual(["Waiting", "Online", "Offline"]);
  });
  it("offers only what the other columns' filters leave, but not filtered by its own", () => {
    const f: Filters = { status: { mode: "include", values: ["Online"] }, name: { mode: "include", values: ["laptop"] } };
    // name's own filter does not narrow its list; status's does
    expect(filterOptions(rows, "name", f, getters).map((o) => o.value)).toEqual(["laptop", "unit 10"]);
    expect(filterOptions(rows, "status", f, getters).map((o) => o.value)).toEqual(["Online"]);
    expect(filterOptions(rows, "nope", f, getters)).toEqual([]);
  });
});
