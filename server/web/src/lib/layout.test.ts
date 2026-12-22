import { describe, expect, it } from "vitest";
import { sortRows } from "./sort";
import { bucketFor, resolveRange } from "./timeRange";
import { treeLayout } from "./treeLayout";

describe("tree layout", () => {
  it("puts internet on top and centres parents over their children", () => {
    const nodes = [
      { id: "d1", kind: "device" },
      { id: "u1", kind: "unit" },
      { id: "p1", kind: "phone" },
      { id: "inet", kind: "internet" },
      { id: "u2", kind: "unit" },
    ];
    const edges = [
      { from: "inet", to: "p1" },
      { from: "p1", to: "u1" },
      { from: "u1", to: "u2" },
      { from: "u1", to: "d1" },
    ];
    const pos = treeLayout(nodes, edges, { xGap: 100, yGap: 50 });
    expect(pos.get("inet")).toEqual({ x: 50, y: 0 });
    expect(pos.get("p1")).toEqual({ x: 50, y: 50 });
    expect(pos.get("u1")).toEqual({ x: 50, y: 100 });
    // Children ordered by kind: the unit before the device.
    expect(pos.get("u2")).toEqual({ x: 0, y: 150 });
    expect(pos.get("d1")).toEqual({ x: 100, y: 150 });
  });

  it("survives loops, unknown ends and isolated nodes", () => {
    const pos = treeLayout(
      [{ id: "a" }, { id: "b" }, { id: "c" }],
      [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
        { from: "a", to: "zz" },
      ],
    );
    expect(pos.size).toBe(3);
    expect(pos.get("a")!.y).toBe(0);
    expect(pos.get("b")!.y).toBeGreaterThan(0);
    expect(pos.get("c")!.y).toBe(0);
  });
});

describe("sorting", () => {
  it("sorts naturally with empty values last", () => {
    const rows = [{ v: "unit 10" }, { v: null }, { v: "unit 2" }, { v: "Unit 1" }];
    expect(sortRows(rows, (r) => r.v).map((r) => r.v)).toEqual(["Unit 1", "unit 2", "unit 10", null]);
    expect(sortRows(rows, (r) => r.v, "desc").map((r) => r.v)).toEqual(["unit 10", "unit 2", "Unit 1", null]);
    expect(sortRows([{ n: 3 }, { n: -70 }, { n: undefined }], (r) => r.n).map((r) => r.n)).toEqual([-70, 3, undefined]);
  });
});

describe("time ranges", () => {
  it("picks buckets that keep charts readable", () => {
    expect(bucketFor(3600_000)).toBe("1m");
    expect(bucketFor(86_400_000)).toBe("5m");
    expect(bucketFor(7 * 86_400_000)).toBe("1h");
    expect(bucketFor(30 * 86_400_000)).toBe("3h");
    expect(bucketFor(5 * 365 * 86_400_000)).toBe("1d");
  });

  it("resolves presets and custom ranges", () => {
    const now = 1_800_000_000_000;
    expect(resolveRange({ preset: "1h" }, now)).toEqual({ from: now - 3600_000, to: now, bucket: "1m" });
    expect(resolveRange({ preset: "custom", from: now - 7200_000, to: now - 3600_000 }, now).from).toBe(now - 7200_000);
    // An incomplete custom range falls back to 24 h.
    expect(resolveRange({ preset: "custom" }, now).from).toBe(now - 86_400_000);
  });
});
