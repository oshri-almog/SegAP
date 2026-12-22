import { describe, expect, it } from "vitest";
import {
  NETMAP_COLORS,
  batteryBucket,
  batteryLevel,
  chipLabel,
  chipStruck,
  chipText,
  chipsShort,
  chipsTitle,
  edgeText,
  formatUptime,
  gpsGroup,
  gpsLevel,
  gpsText,
  gpsTitle,
  halowModeText,
  ifaceColor,
  levelColor,
  linkColor,
  linkType,
  linkTypeLabel,
  parentEdges,
  pingBucket,
  seenBucket,
  signalBucket,
  statusText,
  uptimeBucket,
  uptimeNow,
  weakerSignal,
} from "./netmap";

const i = (iface: string, role: string, up = true) => ({ iface, role, up });

describe("netmap: interface chips", () => {
  it("labels chips by role, with the firmware's short forms", () => {
    expect(chipLabel(i("halow", "ap"))).toBe("AP");
    expect(chipLabel(i("halow", "sta"))).toBe("STA");
    expect(chipLabel(i("halow", "gate"))).toBe("GATE");
    expect(chipLabel(i("halow", "gate"), true)).toBe("GW");
    expect(chipLabel(i("halow", "mesh"))).toBe("MESH");
    expect(chipLabel(i("halow", "mesh"), true)).toBe("MP");
    expect(chipLabel(i("wifi", "apsta"))).toBe("AP+STA");
    expect(chipLabel(i("wifi", "apsta"), true)).toBe("A+S");
    expect(chipLabel(i("eth", "lan"))).toBe("LAN");
    expect(chipLabel(i("usb", "wan"), true)).toBe("WAN");
    // no role sent: the chip is just its icon (an interface without one shows its name)
    expect(chipLabel(i("usb", ""))).toBe("");
    expect(chipLabel(i("lte", ""))).toBe("LTE");
    expect(chipText(i("usb", ""))).toBe("USB");
    expect(chipsTitle([i("usb", "", false)])).toBe("Interfaces: USB (down)");
  });

  it("strikes through an interface that is on but down", () => {
    expect(chipStruck(i("eth", "lan", false))).toBe(true);
    expect(chipStruck(i("eth", "lan", true))).toBe(false);
  });

  it("uses the short forms only when the row would not fit", () => {
    const four = [i("halow", "ap"), i("wifi", "ap"), i("eth", "lan"), i("usb", "wan")];
    expect(chipsShort(four)).toBe(false);
    expect(chipsShort([i("halow", "gate"), i("wifi", "apsta"), i("eth", "lan"), i("usb", "wan")])).toBe(true);
    expect(chipsShort([i("halow", "gate"), i("wifi", "apsta")])).toBe(false);
    expect(chipsShort(four, 100)).toBe(true);
  });

  it("writes the tooltip in the firmware's words", () => {
    expect(chipsTitle([i("halow", "ap"), i("wifi", "ap"), i("eth", "lan", false), i("usb", "wan")])).toBe(
      "Interfaces: HaLow access point, Wi-Fi access point, Ethernet LAN (down), USB uplink",
    );
    expect(chipsTitle([i("halow", "gate"), i("wifi", "apsta"), i("halow", "mesh"), i("wifi", "sta")])).toBe(
      "Interfaces: HaLow mesh gate, Wi-Fi access point and client, HaLow mesh point, Wi-Fi client",
    );
    expect(chipsTitle([])).toBe("no interface on");
    expect(chipText(i("eth", "lan", false))).toBe("Ethernet LAN (down)");
    expect(chipText(i("halow", "ap"))).toBe("HaLow AP");
  });

  it("colours chips by interface, in light and dark", () => {
    expect(ifaceColor("halow", "light")).toBe("#0b6bcb");
    expect(ifaceColor("wifi", "dark")).toBe("#3fb950");
    expect(ifaceColor("eth", "light")).toBe("#b26b00");
    expect(ifaceColor("usb", "dark")).toBe("#db61a2");
    expect(ifaceColor("lte", "light")).toBe(NETMAP_COLORS.light.muted);
  });
});

describe("netmap: hardware row", () => {
  it("formats uptime like the firmware", () => {
    expect(formatUptime(0)).toBe("0m");
    expect(formatUptime(48 * 60 + 30)).toBe("48m");
    expect(formatUptime(22 * 3600 + 2 * 60)).toBe("22h 2m");
    expect(formatUptime(2 * 86_400 + 5 * 3600 + 59 * 60)).toBe("2d 5h");
  });

  it("counts uptime on from the report, only while the unit is online", () => {
    const now = Date.parse("2026-12-22T12:00:00Z");
    const d = { uptimeS: 2880, at: "2026-12-22T11:58:00Z" };
    expect(uptimeNow(d, true, now)).toBe(3000);
    expect(uptimeNow(d, false, now)).toBeNull();
    expect(uptimeNow({ uptimeS: null, at: d.at }, true, now)).toBeNull();
    expect(uptimeNow(null, true, now)).toBeNull();
  });

  it("colours battery red under 10 % and amber under 25 %", () => {
    expect(batteryLevel(8)).toBe("bad");
    expect(batteryLevel(10)).toBe("warn");
    expect(batteryLevel(24)).toBe("warn");
    expect(batteryLevel(25)).toBe("ok");
    expect(levelColor("bad", "light")).toBe("#c0362c");
    expect(levelColor("warn", "dark")).toBe("#e0a443");
    expect(levelColor("ok", "light")).toBeUndefined();
  });

  it("writes GPS as fix N, no fix or no GPS, amber without a fix, hidden when off", () => {
    expect(gpsText({ state: "fix", sats: 9 })).toBe("fix 9");
    expect(gpsText({ state: "fix", sats: null })).toBe("fix");
    expect(gpsText({ state: "no fix", sats: null })).toBe("no fix");
    expect(gpsText({ state: "no receiver", sats: null })).toBe("no GPS");
    expect(gpsText(null)).toBeNull();
    expect(gpsLevel({ state: "fix", sats: 9 })).toBe("ok");
    expect(gpsLevel({ state: "no fix", sats: null })).toBe("warn");
    expect(gpsLevel({ state: "no receiver", sats: null })).toBe("warn");
    expect(gpsTitle({ state: "fix", sats: 9 })).toBe("GPS: fix, 9 satellites");
    expect(gpsTitle({ state: "no receiver", sats: null })).toBe("GPS: no receiver");
  });
});

describe("netmap: links", () => {
  it("knows the link types and their colours", () => {
    expect(linkType("halow")).toBe("halow");
    expect(linkType("MESH")).toBe("mesh");
    expect(linkType("wifi")).toBe("wifi");
    expect(linkType("eth")).toBe("eth");
    expect(linkType("usb")).toBe("usb");
    expect(linkType("uplink")).toBe("uplink");
    expect(linkType("unknown")).toBe("unknown");
    expect(linkType(null)).toBe("unknown");
    expect(linkColor("halow", "light")).toBe("#0b6bcb");
    expect(linkColor("mesh", "dark")).toBe("#a371f7");
    expect(linkColor("wifi", "light")).toBe("#1a7f37");
    expect(linkColor("eth", "dark")).toBe("#e0a443");
    expect(linkColor("usb", "light")).toBe("#bf3989");
    expect(linkColor("uplink", "light")).toBe("#667085");
    expect(linkColor("unknown", "dark")).toBe("#8b95a5");
  });

  it("names the link types", () => {
    expect(linkTypeLabel("halow")).toBe("HaLow");
    expect(linkTypeLabel("mesh")).toBe("HaLow mesh");
    expect(linkTypeLabel("wifi")).toBe("Wi-Fi 2.4 GHz");
    expect(linkTypeLabel("wifi", true)).toBe("Wi-Fi");
    expect(linkTypeLabel("eth")).toBe("Ethernet");
    expect(linkTypeLabel("usb")).toBe("USB");
    expect(linkTypeLabel("unknown")).toBe("router");
    // a device on an interface not known ("?", null) is not behind a router
    expect(linkTypeLabel("?", false, true)).toBe("unknown");
    expect(edgeText({ kind: "?", upRssi: null, apRssi: -60, rttMs: 5, loss: 0 }, { device: true }).line1).toBe("unknown · -60 dBm");
  });

  it("labels an edge: type and both signals, then ping", () => {
    const t = edgeText({ kind: "halow", upRssi: -49, apRssi: -40, rttMs: 8, loss: 0 });
    expect(t.line1).toBe("HaLow · -49/-40 dBm");
    expect(t.line2).toBe("8 ms");
    expect(t.signalLevel).toBe("ok");
    expect(t.pingLevel).toBe("ok");
    expect(t.noReply).toBe(false);
    expect(edgeText({ kind: "mesh", upRssi: null, apRssi: -70, rttMs: null, loss: null }).line1).toBe("HaLow mesh · —/-70 dBm");
    expect(edgeText({ kind: "usb", upRssi: null, apRssi: null, rttMs: 1, loss: 0 })).toMatchObject({ line1: "USB", line2: "1 ms" });
  });

  it("marks weak, slow, lossy and silent links", () => {
    const weak = edgeText({ kind: "halow", upRssi: -82, apRssi: -79, rttMs: 240, loss: 20 });
    expect(weak.line2).toBe("240 ms · 20% loss");
    expect(weak.signalLevel).toBe("warn");
    expect(weak.pingLevel).toBe("warn");
    expect(edgeText({ kind: "halow", upRssi: -60, apRssi: -60, rttMs: 200, loss: 0 }).pingLevel).toBe("warn");
    const silent = edgeText({ kind: "wifi", upRssi: null, apRssi: -80, rttMs: null, loss: 100 }, { device: true });
    expect(silent).toMatchObject({ line1: "Wi-Fi 2.4 GHz · -80 dBm", line2: "no reply", pingLevel: "bad", noReply: true, signalLevel: "ok" });
  });

  it("gives a device one value (its router's reading) and leaves the internet's edges unlabelled", () => {
    expect(edgeText({ kind: "wifi", upRssi: null, apRssi: -52, rttMs: 4, loss: 0 }, { device: true, fromPhone: true }).line1).toBe("Wi-Fi · -52 dBm");
    expect(edgeText({ kind: "eth", upRssi: null, apRssi: null, rttMs: null, loss: null }, { device: true }).line1).toBe("Ethernet");
    expect(edgeText({ kind: "uplink", upRssi: null, apRssi: null, rttMs: 30, loss: 0 })).toMatchObject({ line1: "", line2: "" });
  });
});

describe("netmap: the table's groups", () => {
  it("groups battery, signal, ping and uptime", () => {
    expect([5, 10, 30, 50, 100, null].map(batteryBucket)).toEqual(["< 10%", "10–25%", "25–50%", "≥ 50%", "≥ 50%", null]);
    expect([-60, -65, -70, -76, null].map(signalBucket)).toEqual(["≥ -65 dBm", "≥ -65 dBm", "-65 to -75 dBm", "< -75 dBm", null]);
    expect(pingBucket({ rttMs: 8, loss: 0 })).toBe("< 20 ms");
    expect(pingBucket({ rttMs: 20, loss: 0 })).toBe("20–100 ms");
    expect(pingBucket({ rttMs: 240, loss: 20 })).toBe("≥ 100 ms");
    expect(pingBucket({ rttMs: null, loss: 100 })).toBe("no reply");
    expect(pingBucket({ rttMs: null, loss: null })).toBeNull();
    expect([60, 3600, 86_400, 7 * 86_400, null].map(uptimeBucket)).toEqual(["< 1 hour", "1–24 hours", "1–7 days", "≥ 7 days", null]);
    expect(gpsGroup({ state: "fix", sats: 9 })).toBe("fix");
    expect(gpsGroup({ state: "no receiver", sats: null })).toBe("no GPS");
    expect(gpsGroup(null)).toBeNull();
  });

  it("groups last seen times", () => {
    const now = Date.parse("2026-12-22T12:00:00Z");
    const ago = (ms: number) => new Date(now - ms).toISOString();
    expect(seenBucket(ago(60_000), now)).toBe("Last 5 minutes");
    expect(seenBucket(ago(30 * 60_000), now)).toBe("Last hour");
    expect(seenBucket(ago(5 * 3_600_000), now)).toBe("Last 24 hours");
    expect(seenBucket(ago(3 * 86_400_000), now)).toBe("Last 7 days");
    expect(seenBucket(ago(30 * 86_400_000), now)).toBe("Older");
    expect(seenBucket(null, now)).toBeNull();
  });

  it("writes status, HaLow mode and the weaker signal", () => {
    expect(statusText({ kind: "unit", online: true })).toBe("Online");
    expect(statusText({ kind: "phone", online: false })).toBe("Offline");
    expect(statusText({ kind: "device", online: false })).toBe("Inactive");
    expect(statusText({ kind: "internet", online: null })).toBeNull();
    expect(["ap", "sta", "gate", "mesh_gw", "mesh", "mesh_point", "off", "weird", null].map(halowModeText)).toEqual([
      "AP",
      "Station",
      "Mesh gate",
      "Mesh gate",
      "Mesh point",
      "Mesh point",
      "Off",
      "weird",
      null,
    ]);
    expect(weakerSignal({ upRssi: -61, apRssi: -70 })).toBe(-70);
    expect(weakerSignal({ upRssi: null, apRssi: null })).toBeNull();
  });

  it("finds each node's edge in and where it comes from", () => {
    const n = (id: string, kind: "phone" | "unit") => ({ id, kind, label: id }) as never;
    const e = (from: string, to: string) => ({ from, to, kind: "halow", upRssi: null, apRssi: null, rttMs: null, loss: null, at: null });
    const p = parentEdges({ nodes: [n("a", "phone"), n("b", "unit")], edges: [e("a", "b"), e("x", "b")] });
    expect(p.get("b")!.edge.from).toBe("a");
    expect(p.get("b")!.from).toMatchObject({ id: "a" });
    expect(p.has("a")).toBe(false);
  });
});
