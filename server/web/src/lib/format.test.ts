import { describe, expect, it } from "vitest";
import {
  DASH,
  formatBytes,
  formatDbm,
  formatDuration,
  formatKbps,
  formatMs,
  formatPct,
  formatRate,
  formatRelative,
  toMs,
} from "./format";

describe("format", () => {
  it("formats bytes in binary steps", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.50 KB");
    expect(formatBytes(15 * 1024 * 1024)).toBe("15.0 MB");
    expect(formatBytes(300 * 1024 ** 3)).toBe("300 GB");
    expect(formatBytes(null)).toBe(DASH);
    expect(formatRate(2048)).toBe("2.00 KB/s");
  });

  it("formats rates, dBm, ms and percent", () => {
    expect(formatKbps(72200)).toBe("72.2 Mbit/s");
    expect(formatKbps(866700)).toBe("867 Mbit/s");
    expect(formatKbps(500)).toBe("500 kbit/s");
    expect(formatDbm(-61.4)).toBe("-61 dBm");
    expect(formatDbm(undefined)).toBe(DASH);
    expect(formatMs(3.14)).toBe("3.1 ms");
    expect(formatMs(120.6)).toBe("121 ms");
    expect(formatPct(87)).toBe("87 %");
    expect(formatPct(Number.NaN)).toBe(DASH);
  });

  it("formats durations", () => {
    expect(formatDuration(12)).toBe("12s");
    expect(formatDuration(243)).toBe("4m 3s");
    expect(formatDuration(5 * 3600 + 12 * 60)).toBe("5h 12m");
    expect(formatDuration(3 * 86400 + 4 * 3600 + 59)).toBe("3d 4h");
  });

  it("formats relative times", () => {
    const now = Date.parse("2026-12-21T10:00:00.000Z");
    expect(formatRelative("2026-12-21T09:59:55.000Z", now)).toBe("just now");
    expect(formatRelative("2026-12-21T09:59:30.000Z", now)).toBe("30 s ago");
    expect(formatRelative("2026-12-21T09:58:00.000Z", now)).toBe("2 min ago");
    expect(formatRelative("2026-12-21T07:00:00.000Z", now)).toBe("3 h ago");
    expect(formatRelative("2026-12-20T10:00:00.000Z", now)).toBe("1 day ago");
    expect(formatRelative("2026-12-21T13:00:00.000Z", now)).toBe("in 3 h");
    expect(formatRelative(null, now)).toBe(DASH);
  });

  it("accepts ISO strings and epoch ms", () => {
    expect(toMs("2026-12-21T10:00:00.000Z")).toBe(Date.parse("2026-12-21T10:00:00.000Z"));
    expect(toMs(1765300000000)).toBe(1765300000000);
    expect(toMs("not a date")).toBeNull();
  });
});
