import { describe, expect, it } from "vitest";
import { configLineDiff, diffPaths, diffStats, foldContext, sideBySide, stableStringify, summarizeChanges } from "./configDiff";

const base = {
  ssid: "WH",
  channel: 6,
  groups: [
    { id: "g1", name: "Home", password: "aaaaaaaa", canReach: [] as string[] },
    { id: "g2", name: "Guest", password: "bbbbbbbb", canReach: [] as string[] },
  ],
  blockedMacs: ["aa:bb:cc:dd:ee:ff"],
};

describe("config diff", () => {
  it("sorts keys in stable JSON", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } }, 0)).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it("finds no changes between equal configs, whatever the key order", () => {
    const reordered = { blockedMacs: base.blockedMacs, groups: base.groups, channel: 6, ssid: "WH" };
    expect(diffPaths(base, reordered)).toEqual([]);
    expect(diffStats(configLineDiff(base, reordered))).toEqual({ added: 0, removed: 0 });
  });

  it("names changes by path, matching list entries by id", () => {
    const after = structuredClone(base);
    after.channel = 11;
    after.groups[1]!.password = "cccccccc";
    after.groups.push({ id: "g3", name: "IoT", password: "dddddddd", canReach: [] });
    after.blockedMacs = [];
    const changes = diffPaths(base, after);
    expect(changes.map((c) => `${c.kind} ${c.path}`).sort()).toEqual(
      ["added groups[g3]", "changed blockedMacs", "changed channel", "changed groups[g2].password"].sort(),
    );
    expect(summarizeChanges(changes, 2)).toMatch(/^4 changes: .+ and 2 more$/);
  });

  it("reports a reordered list once", () => {
    const after = structuredClone(base);
    after.groups.reverse();
    const changes = diffPaths(base, after);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.path).toBe("groups (order)");
  });

  it("builds line diffs with folding and side-by-side pairs", () => {
    const after = structuredClone(base);
    after.ssid = "WH2";
    const lines = configLineDiff(base, after);
    expect(diffStats(lines)).toEqual({ added: 1, removed: 1 });
    const del = lines.find((l) => l.type === "del")!;
    const add = lines.find((l) => l.type === "add")!;
    expect(del.text).toContain('"ssid": "WH"');
    expect(add.text).toContain('"ssid": "WH2"');

    const folded = foldContext(lines, 1);
    expect(folded.some((r) => r.type === "fold")).toBe(true);
    expect(folded.filter((r) => r.type !== "fold").length).toBe(4);

    const pairs = sideBySide(folded);
    const changed = pairs.find((p) => "left" in p && p.left?.type === "del");
    expect(changed && "right" in changed ? changed.right?.type : null).toBe("add");
  });
});
