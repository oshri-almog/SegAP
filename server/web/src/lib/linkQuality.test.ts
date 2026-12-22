import { describe, expect, it } from "vitest";
import { linkLabel, linkQuality, pingLabel, rssiQuality, rttQuality, signalLabel } from "./linkQuality";

describe("link quality", () => {
  it("grades RSSI", () => {
    expect(rssiQuality(-50)).toBe("good");
    expect(rssiQuality(-65)).toBe("good");
    expect(rssiQuality(-66)).toBe("fair");
    expect(rssiQuality(-75)).toBe("fair");
    expect(rssiQuality(-76)).toBe("poor");
    expect(rssiQuality(null)).toBe("unknown");
  });

  it("grades RTT", () => {
    expect(rttQuality(19.9)).toBe("good");
    expect(rttQuality(20)).toBe("fair");
    expect(rttQuality(99)).toBe("fair");
    expect(rttQuality(100)).toBe("poor");
  });

  it("takes the worst component and treats any loss as poor", () => {
    expect(linkQuality({ upRssi: -61, apRssi: -58, rttMs: 12, loss: 0 })).toBe("good");
    expect(linkQuality({ upRssi: -61, apRssi: -70, rttMs: 12, loss: 0 })).toBe("fair");
    expect(linkQuality({ upRssi: -61, apRssi: -58, rttMs: 150, loss: 0 })).toBe("poor");
    expect(linkQuality({ upRssi: -61, apRssi: -58, rttMs: 12, loss: 12.5 })).toBe("poor");
    expect(linkQuality({ loss: 100 })).toBe("poor");
    expect(linkQuality({})).toBe("unknown");
    expect(linkQuality({ rttMs: 5 })).toBe("good");
  });

  it("labels links like HaLowRouter's map", () => {
    expect(linkLabel({ upRssi: -61, apRssi: -58, rttMs: 12, loss: 0 })).toBe("-61/-58 dBm · 12 ms");
    expect(linkLabel({ upRssi: -61, apRssi: null, rttMs: 3.24 })).toBe("-61/— dBm · 3.2 ms");
    expect(linkLabel({ upRssi: -70, apRssi: -72, rttMs: 40, loss: 25 })).toBe("-70/-72 dBm · 40 ms · 25% loss");
    expect(linkLabel({ upRssi: -80, apRssi: -82, rttMs: 40, loss: 100 })).toBe("-80/-82 dBm · no reply");
    expect(linkLabel({})).toBe("");
    expect(signalLabel({ apRssi: -55 })).toBe("—/-55 dBm");
    expect(pingLabel({ loss: 0 })).toBe("");
  });
});
