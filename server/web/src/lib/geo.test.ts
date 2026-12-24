import type { GeoMap, Topology, TopologyNode, TrackPoint } from "@segap/shared";
import { describe, expect, it } from "vitest";
import {
  AP_PALETTE,
  NO_SIGNAL_COLOR,
  QUALITY_HEX,
  apColors,
  bestApFeatures,
  boundsOf,
  coverageFeatures,
  DEVICE_RING_M,
  esc,
  halowRole,
  isMeshGate,
  linkFeatures,
  popupHtml,
  ringPosition,
  rssiColor,
  topologyFeatures,
  trackMaxGapMs,
  trackSegments,
  trackSignal,
  unitColor,
} from "./geo";

const square = (lon: number, lat: number) => ({
  type: "Polygon" as const,
  coordinates: [[[lon, lat], [lon + 0.001, lat], [lon + 0.001, lat + 0.001], [lon, lat]]],
});

const geo: GeoMap = {
  nodes: [
    { id: "a", name: "BASE", lat: 32.1, lon: 34.8, source: "fixed", parentId: null, link: null, halowMode: "ap", online: true, fixed: true },
    { id: "b", name: "remote-1", lat: 32.11, lon: 34.81, source: "gps", parentId: "a", link: { kind: "halow", upRssi: -61, apRssi: -58, rttMs: 12, loss: 0, at: "" }, halowMode: "sta", online: true, fixed: false },
    { id: "c", name: "remote-2", lat: 32.12, lon: 34.79, source: "gps", parentId: "a", link: { kind: "halow", upRssi: -80, apRssi: -82, rttMs: null, loss: 100, at: "" }, halowMode: "sta", online: false, fixed: false },
    // Its AP has no position: no line.
    { id: "d", name: "remote-3", lat: 32.13, lon: 34.78, source: "gps", parentId: "zz", link: null, halowMode: "sta", online: true, fixed: false },
  ],
  phones: [],
};

describe("geo", () => {
  it("colours signal on the scale and units by role", () => {
    expect(rssiColor(-50)).toBe("#2b8a3e");
    // Bins include their lower bound: -65 is still "good", like the link-quality threshold.
    expect(rssiColor(-65)).toBe("#51cf66");
    expect(rssiColor(-65.1)).toBe("#c0eb75");
    expect(rssiColor(-90)).toBe("#a61e4d");
    expect(rssiColor(null)).toBe(NO_SIGNAL_COLOR);
    expect(unitColor("ap", true)).not.toBe(unitColor("sta", true));
    expect(unitColor("ap", false)).toBe(unitColor("sta", false));
  });

  it("draws parent → child links coloured by quality, dashed for no reply", () => {
    const f = linkFeatures(geo).features;
    expect(f).toHaveLength(2);
    const good = f.find((x) => x.properties.child === "remote-1")!;
    expect(good.geometry.coordinates).toEqual([[34.8, 32.1], [34.81, 32.11]]);
    expect(good.properties.color).toBe(QUALITY_HEX.good);
    expect(good.properties.label).toBe("-61/-58 dBm · 12 ms");
    const dead = f.find((x) => x.properties.child === "remote-2")!;
    expect(dead.properties.noReply).toBe(true);
    expect(dead.properties.color).toBe(QUALITY_HEX.poor);
  });

  it("builds coverage and best-AP features", () => {
    const cov = coverageFeatures([{ geometry: square(34.8, 32.1), ap: "a", apName: "BASE", n: 12, rssiMed: -63, rssiP10: -70, rssiP90: -58, rttMed: 9, lossAvg: 0 }]);
    expect(cov.features[0]!.properties).toMatchObject({ apName: "BASE", n: 12, color: rssiColor(-63) });
    const colors = apColors(["b", "a", "a"]);
    expect([...colors.keys()]).toEqual(["a", "b"]);
    expect(colors.get("a")).toBe(AP_PALETTE[0]);
    const best = bestApFeatures(
      [{ geometry: square(34.8, 32.1), ap: "b", apName: "BASE 2", rssiMed: -60, n: 8, runnerUp: { ap: "a", apName: "BASE", rssiMed: -71.4, n: 5 } }],
      colors,
    );
    expect(best.features[0]!.properties.color).toBe(AP_PALETTE[1]);
    expect(best.features[0]!.properties.runnerUp).toBe("BASE (-71 dBm, n=5)");
  });

  it("splits a track at long gaps and colours segments by signal", () => {
    const t0 = Date.parse("2026-12-21T10:00:00Z");
    const pt = (min: number, up: number | null, ap: number | null): TrackPoint => ({
      t: new Date(t0 + min * 60_000).toISOString(),
      lat: 32.1 + min / 1000,
      lon: 34.8,
      upRssi: up,
      apRssi: ap,
      rttMs: 10,
      loss: 0,
      apId: "a",
    });
    const pts = [pt(0, -60, null), pt(1, null, -72), pt(2, -80, -70), pt(40, -60, null), pt(41, null, null)];
    const segs = trackSegments(pts).features;
    // 0→1, 1→2, (gap of 38 min), 40→41
    expect(segs.map((s) => s.properties.i)).toEqual([1, 2, 4]);
    expect(segs[0]!.properties.color).toBe(rssiColor(-72));
    expect(segs[1]!.properties.signal).toBe(-80);
    expect(segs[2]!.properties.color).toBe(NO_SIGNAL_COLOR);
    expect(trackSignal({ upRssi: null, apRssi: -66 })).toBe(-66);
  });

  it("breaks a track only at a gap longer than 3 telemetry intervals, at least 15 minutes", () => {
    expect(trackMaxGapMs(undefined)).toBe(15 * 60_000);
    expect(trackMaxGapMs(60)).toBe(15 * 60_000);
    expect(trackMaxGapMs(1800)).toBe(90 * 60_000);
    const t0 = Date.parse("2026-12-21T10:00:00Z");
    const pt = (min: number): TrackPoint => ({
      t: new Date(t0 + min * 60_000).toISOString(), lat: 32.1 + min / 1000, lon: 34.8, upRssi: -60, apRssi: null, rttMs: 10, loss: 0, apId: "a",
    });
    // reported every 30 minutes (telemetry interval 1800 s), then off for 2 hours
    const pts = [pt(0), pt(30), pt(60), pt(90), pt(210), pt(240)];
    expect(trackSegments(pts, trackMaxGapMs(1800)).features.map((s) => s.properties.i)).toEqual([1, 2, 3, 5]);
    // at the default 15 minutes every step would be a gap: dots only
    expect(trackSegments(pts).features).toEqual([]);
  });

  it("computes bounds, padding a single point", () => {
    expect(boundsOf([])).toBeNull();
    const one = boundsOf([{ lat: 32.1, lon: 34.8 }])!;
    expect(one[0][0]).toBeLessThan(34.8);
    expect(one[1][1]).toBeGreaterThan(32.1);
    const many = boundsOf(geo.nodes)!;
    expect(many).toEqual([[34.78, 32.1], [34.81, 32.13]]);
    expect(boundsOf([], [square(1, 2).coordinates])).not.toBeNull();
    expect(boundsOf([{ lat: 999, lon: 0 }])).toBeNull();
  });

  it("escapes popup text", () => {
    expect(esc(`<img src=x onerror="a">&'`)).toBe("&lt;img src=x onerror=&quot;a&quot;&gt;&amp;&#39;");
    const html = popupHtml("<b>unit</b>", [["Signal", "-61 dBm"], ["Empty", null]]);
    expect(html).toContain("&lt;b&gt;unit&lt;/b&gt;");
    expect(html).toContain("-61 dBm");
    expect(html).not.toContain("Empty");
  });
});

describe("geo: HaLow roles", () => {
  it("knows every mode the server reports, mesh gates included", () => {
    expect(["ap", "sta", "gate", "mesh", "mesh_gw", "mesh_point", "off", null, "AP"].map(halowRole)).toEqual([
      "ap",
      "station",
      "mesh",
      "mesh",
      "mesh",
      "mesh",
      "other",
      "other",
      "ap",
    ]);
    expect(isMeshGate("gate")).toBe(true);
    expect(isMeshGate("mesh_gw")).toBe(true);
    expect(isMeshGate("mesh")).toBe(false);
    expect(unitColor("gate", true)).toBe(unitColor("mesh_point", true));
  });
});

describe("geo: the Topology layer", () => {
  const node = (over: Partial<TopologyNode> & Pick<TopologyNode, "id" | "kind" | "label">): TopologyNode => ({
    sub: null,
    refId: null,
    online: true,
    ip: null,
    mac: null,
    siteId: null,
    lastSeenAt: null,
    viaPhone: null,
    unit: null,
    phone: null,
    device: null,
    ...over,
  });
  const edge = (from: string, to: string, kind: string, over: Partial<Topology["edges"][number]> = {}) => ({
    from,
    to,
    kind,
    upRssi: null,
    apRssi: null,
    rttMs: null,
    loss: null,
    at: null,
    ...over,
  });
  const map: GeoMap = { ...geo, phones: [{ id: "p1", name: "S10", lat: 32.1005, lon: 34.8005, online: true, at: null, platform: "android" }] };
  const topo: Topology = {
    nodes: [
      node({ id: "internet", kind: "internet", label: "Internet", online: null }),
      node({ id: "phone:p1", kind: "phone", label: "S10", refId: "p1" }),
      node({ id: "node:a", kind: "unit", label: "BASE", refId: "a" }),
      node({ id: "node:b", kind: "unit", label: "remote-1", refId: "b" }),
      node({ id: "node:x", kind: "unit", label: "no-position", refId: "x" }),
      node({ id: "dev:1", kind: "device", label: "laptop", ip: "192.168.150.101" }),
      node({ id: "dev:2", kind: "device", label: "camera", online: false }),
      node({ id: "dev:3", kind: "device", label: "sensor" }),
      node({ id: "dev:4", kind: "device", label: "far" }),
    ],
    edges: [
      edge("internet", "phone:p1", "uplink"),
      edge("phone:p1", "node:a", "usb"),
      edge("node:a", "node:b", "mesh", { upRssi: -61, apRssi: -58, rttMs: 12, loss: 0 }),
      edge("node:a", "node:x", "halow"),
      edge("node:a", "dev:1", "halow", { apRssi: -58, rttMs: 4, loss: 0 }),
      edge("node:a", "dev:2", "eth"),
      edge("node:a", "dev:3", "wifi", { apRssi: -70, loss: 100 }),
      edge("node:x", "dev:4", "wifi"),
    ],
  };

  it("draws the links between ends that have positions, coloured by type", () => {
    const { links } = topologyFeatures(topo, map, "light");
    const main = links.features.filter((f) => !f.properties.spoke);
    // phone → BASE (USB) and BASE → remote-1 (mesh); not the internet's, not the unit without a position
    expect(main.map((f) => [f.properties.from, f.properties.to, f.properties.type])).toEqual([
      ["S10", "BASE", "USB"],
      ["BASE", "remote-1", "HaLow mesh"],
    ]);
    expect(main[1]!.properties.color).toBe("#8250df");
    expect(main[1]!.properties.signal).toBe("-61/-58 dBm");
    expect(main[1]!.properties.ping).toBe("12 ms");
    expect(main[1]!.properties.quality).toBe("good");
    expect(main[1]!.geometry.coordinates).toEqual([[34.8, 32.1], [34.81, 32.11]]);
    expect(topologyFeatures(topo, map, "dark").links.features.find((f) => f.properties.type === "HaLow mesh")!.properties.color).toBe("#a371f7");
  });

  it("puts each unit's devices on a ring around it, with a spoke to it", () => {
    const { links, devices } = topologyFeatures(topo, map, "light");
    // the device of the unit without a position is left out
    expect(devices.features.map((f) => f.properties.name)).toEqual(["laptop", "camera", "sensor"]);
    const laptop = devices.features[0]!.properties;
    expect(laptop).toMatchObject({ ip: "192.168.150.101", type: "HaLow", on: "BASE", active: true, signal: "-58 dBm", ping: "4 ms", color: "#0b6bcb" });
    expect(devices.features[1]!.properties.active).toBe(false);
    expect(devices.features[2]!.properties.ping).toBe("no reply");
    for (const f of devices.features) {
      const [lon, lat] = f.geometry.coordinates;
      const dy = (lat - 32.1) * 111_320;
      const dx = (lon - 34.8) * 111_320 * Math.cos((32.1 * Math.PI) / 180);
      expect(Math.hypot(dx, dy)).toBeCloseTo(DEVICE_RING_M, 0);
    }
    // three different places on the ring
    expect(new Set(devices.features.map((f) => f.geometry.coordinates.join(","))).size).toBe(3);
    const spokes = links.features.filter((f) => f.properties.spoke);
    expect(spokes).toHaveLength(3);
    expect(spokes[0]!.geometry.coordinates[0]).toEqual([34.8, 32.1]);
    expect(spokes[2]!.properties.noReply).toBe(true);
  });

  it("starts the ring north of the unit", () => {
    const [lon, lat] = ringPosition(32.1, 34.8, 0, 4);
    expect(lon).toBeCloseTo(34.8, 9);
    expect(lat).toBeGreaterThan(32.1);
  });

  it("leaves out a line of no length (a phone and its USB unit at one place)", () => {
    const same: GeoMap = { ...map, phones: [{ ...map.phones[0]!, lat: 32.1, lon: 34.8 }] };
    const { links } = topologyFeatures(topo, same, "light");
    expect(links.features.some((f) => f.properties.type === "USB")).toBe(false);
  });
});
