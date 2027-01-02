/*
 * What the server's automatic update does with one device (shared updates.ts, autoUpgradeDecision), and the parts it is made
 * of: how versions compare, the window (past midnight, in the device's local time), pre-releases, versions that went back.
 */
import { describe, expect, it } from "vitest";
import {
  autoUpgradeDecision, CAP_ESP32, CAP_UPGRADE, ESP32_DEFAULTS, ESP32_TEXTS, esp32BoardOf, esp32Schema, esp32UpdateProblems, inUpdateWindow, minutesOfDay,
  newerVersion, readEsp32, windowText, type AutoUpgradeInput,
} from "@segap/shared";
import { readStatus } from "../src/services/autoupdate.js";

const at = (hhmm: string) => new Date(`2027-01-02T${hhmm}:00Z`);
const input = (over: Partial<AutoUpgradeInput> = {}): AutoUpgradeInput => ({
  update: { auto: "server", window: null, pre: false },
  current: "0.3.0-1",
  running: false,
  releases: [{ version: "0.3.2-1", prerelease: true }, { version: "0.3.1-1" }, { version: "0.3.0-1" }, { version: "0.2.9-4" }],
  rolledBack: [],
  now: at("12:00"),
  ...over,
});

describe("versions and windows", () => {
  it("compares versions part by part, as the Software card does", () => {
    expect(newerVersion("0.6.0-1", "0.5.0-12")).toBe(true);
    expect(newerVersion("0.3.10-1", "0.3.9-1")).toBe(true);
    expect(newerVersion("0.3.0-2", "0.3.0-1")).toBe(true);
    expect(newerVersion("0.3.0-1", "0.3.0-1")).toBe(false);
    expect(newerVersion("0.2.9-9", "0.3.0-1")).toBe(false);
    expect(newerVersion("0.3.0-1", "0.3.0-sim")).toBe(false);
  });

  it("opens the window from its start up to its end, also past midnight, in the device's local time", () => {
    expect(minutesOfDay("02:30")).toBe(150);
    expect(minutesOfDay("2:30")).toBeNull();
    const w = { from: "02:00", to: "05:00" };
    expect([at("01:59"), at("02:00"), at("04:59"), at("05:00")].map((t) => inUpdateWindow(w, t))).toEqual([false, true, true, false]);
    const night = { from: "22:00", to: "04:00" };
    expect([at("21:59"), at("22:00"), at("23:59"), at("00:00"), at("03:59"), at("04:00"), at("12:00")].map((t) => inUpdateWindow(night, t)))
      .toEqual([false, true, true, true, true, false, false]);
    // local time two hours east of UTC: 02:00 there is 00:00 UTC
    expect(inUpdateWindow(w, at("00:30"), 120)).toBe(true);
    expect(inUpdateWindow(w, at("03:30"), 120)).toBe(false);
    expect(inUpdateWindow(w, at("06:30"), -180)).toBe(true);
    for (const any of [null, undefined, { from: "03:00", to: "03:00" }]) expect(inUpdateWindow(any, at("12:00"))).toBe(true);
    expect([windowText(w), windowText(null)]).toEqual(["02:00-05:00", "any time"]);
  });
});

describe("the decision for one device", () => {
  it("installs the newest release newer than the one it runs, without pre-releases unless asked", () => {
    expect(autoUpgradeDecision(input())).toEqual({ upgrade: "0.3.1-1" });
    expect(autoUpgradeDecision(input({ update: { auto: "server", window: null, pre: true } }))).toEqual({ upgrade: "0.3.2-1" });
    // the order of the list doesn't matter
    expect(autoUpgradeDecision(input({ releases: [{ version: "0.3.0-1" }, { version: "0.3.3-1" }, { version: "0.3.1-1" }] }))).toEqual({ upgrade: "0.3.3-1" });
  });

  it("does nothing when there is nothing newer", () => {
    expect(autoUpgradeDecision(input({ current: "0.3.1-1" }))).toEqual({ skip: "0.3.1-1 is the newest release (pre-releases don't count)" });
    expect(autoUpgradeDecision(input({ current: "0.3.2-1", update: { auto: "server", window: null, pre: true } }))).toEqual({ skip: "0.3.2-1 is the newest release" });
    expect(autoUpgradeDecision(input({ releases: [] }))).toMatchObject({ skip: expect.stringContaining("newest") });
  });

  it("never installs a version again that went back there after an automatic upgrade, but one between", () => {
    expect(autoUpgradeDecision(input({ rolledBack: ["0.3.1-1"] }))).toEqual({ skip: "0.3.1-1 went back after an automatic upgrade: not installed by itself again" });
    const pre = { auto: "server" as const, window: null, pre: true };
    expect(autoUpgradeDecision(input({ update: pre, rolledBack: ["0.3.2-1"] }))).toEqual({ upgrade: "0.3.1-1" });
    expect(autoUpgradeDecision(input({ update: pre, rolledBack: ["0.3.2-1", "0.3.1-1"] }))).toMatchObject({ skip: expect.stringMatching(/^0\.3\.2-1, 0\.3\.1-1 went back/) });
  });

  it("starts only inside the window", () => {
    const night = { auto: "server" as const, window: { from: "02:00", to: "05:00" }, pre: false };
    expect(autoUpgradeDecision(input({ update: night }))).toEqual({ skip: "0.3.1-1 waits for the window 02:00-05:00 (UTC)", version: "0.3.1-1" });
    expect(autoUpgradeDecision(input({ update: night, now: at("03:10") }))).toEqual({ upgrade: "0.3.1-1" });
    expect(autoUpgradeDecision(input({ update: night, now: at("01:10"), offsetMin: 120 }))).toEqual({ upgrade: "0.3.1-1" });
  });

  it("leaves a device alone that doesn't want it, is on trial, in safe mode, or doesn't say its version", () => {
    for (const auto of ["off", "github"] as const) {
      expect(autoUpgradeDecision(input({ update: { auto, window: null, pre: false } }))).toEqual({ skip: "automatic updates from this server are off" });
    }
    expect(autoUpgradeDecision(input({ running: true }))).toEqual({ skip: "an update runs, or its firmware is still on trial" });
    expect(autoUpgradeDecision(input({ safeMode: true }))).toEqual({ skip: "it runs in safe mode" });
    expect(autoUpgradeDecision(input({ current: null }))).toEqual({ skip: "the version it runs isn't known" });
  });

  it("reads the device's update state as release.c writes it", () => {
    expect(readStatus({ running: false, current: "0.3.0-1", edition: "esp32", result: { ok: false, from: "0.3.0-1", to: "0.3.1-1", rolledBack: true, message: "m" } }))
      .toEqual({ running: false, current: "0.3.0-1", result: { ok: false, from: "0.3.0-1", to: "0.3.1-1", rolledBack: true, message: "m" } });
    expect(readStatus(null)).toEqual({ running: false, current: null, result: null });
    expect(readStatus({ running: true, current: 7 })).toEqual({ running: true, current: null, result: null });
  });
});

describe("esp32.update", () => {
  const T = ESP32_TEXTS;
  const withEsp = (esp32: Record<string, unknown>) => ({ esp32 });

  it("parses, has the device's defaults, and is known by the cap", () => {
    const u = { update: { auto: "server", checkH: 12, window: { from: "22:00", to: "04:00" }, pre: true } };
    expect(esp32Schema.parse(u)).toEqual(u);
    expect(esp32Schema.parse({ update: { window: null } })).toEqual({ update: { window: null } });
    for (const bad of [{ update: { auto: "always" } }, { update: { checkH: 0 } }, { update: { window: { from: "2:00", to: "05:00" } } }, { update: { window: { from: "24:00", to: "05:00" } } }]) {
      expect(esp32Schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(readEsp32({}).update).toEqual({ auto: "off", checkH: 24, window: null, pre: false });
    const f = readEsp32(withEsp({ update: { auto: "github", window: { from: "01:00", to: "02:00" } } }));
    expect([f.update.auto, f.update.window]).toEqual(["github", { from: "01:00", to: "02:00" }]);
    expect(ESP32_DEFAULTS.update.window).toBeNull();
    expect([esp32BoardOf([CAP_ESP32])!.upgrade, esp32BoardOf([CAP_ESP32, CAP_UPGRADE])!.upgrade]).toEqual([false, true]);
  });

  it("is refused in the device's words", () => {
    expect(esp32UpdateProblems({})).toEqual([]);
    expect(esp32UpdateProblems(withEsp({ update: { auto: "nightly", checkH: 200, window: { from: "2:00", to: "05:00" } } }))).toEqual([
      T.updateAuto(), T.updateCheckH(), T.updateWindow(),
    ]);
    expect(esp32UpdateProblems(withEsp({ update: { window: { from: "22:00", to: "04:00" } } }))).toEqual([]);
    expect(esp32UpdateProblems(withEsp({ update: { window: { from: "03:00", to: "03:00" } } }))).toEqual([T.updateWindowSame()]);
    expect(esp32UpdateProblems(withEsp({ update: { window: null } }))).toEqual([]);
    expect(esp32UpdateProblems(withEsp({ update: { window: { from: "24:00" } } }))).toEqual([T.updateWindow()]);
    expect(T.updateCheckH()).toBe("Updates: checkH must be 1-168 hours");
  });
});
