/* What joining a HaLow network changes in a unit's configuration (services/join.ts); end to end in mgmt.test.ts. */
import { describe, expect, it } from "vitest";
import { SECRET_MASK } from "@segap/shared";
import { joinedConfig } from "../src/services/join.js";

const ap = { halow: { mode: "ap", ssid: "Field", pass: "a-field-pass", region: "EU", channel: 3, bw: 1, open: false } };
const unit = {
  sys: { hostname: "u" },
  halow: { mode: "ap", ssid: "Old", pass: "old-pass-123", region: "US", channel: 44, bw: 8, open: false, bases: ["0E:5E:A1:00:00:01", "", "", ""], base_names: ["x", "", "", ""], bases_only: true },
  wan: { dhcp: false, ip: "10.48.8.2", order: ["eth", "halow"], ifs: { halow: { dhcp: false, ip: "10.48.8.2" }, usb: { dhcp: false, ip: "10.48.8.2" } } },
};

describe("joinedConfig", () => {
  it("copies the network, clears the old BASEs, takes the HaLow address by DHCP, and leaves the rest", () => {
    const c = joinedConfig(unit, ap) as any;
    expect(c.halow).toEqual({ mode: "sta", ssid: "Field", pass: "a-field-pass", region: "EU", channel: 44, bw: 8, open: false,
      bases: ["", "", "", ""], base_names: ["", "", "", ""], bases_only: false });
    expect(c.wan).toEqual({ ...unit.wan, ifs: { halow: { dhcp: true, ip: "10.48.8.2" }, usb: { dhcp: false, ip: "10.48.8.2" } } });
    expect(c.sys).toEqual(unit.sys);
    expect(unit.halow.ssid).toBe("Old");
  });
  it("adds no key the unit's firmware doesn't have", () => {
    const c = joinedConfig({ halow: { mode: "ap", ssid: "Old", pass: "old-pass-123" } }, { halow: { mode: "ap", ssid: "Field", pass: "a-field-pass", open: false } });
    expect(c).toEqual({ halow: { mode: "sta", ssid: "Field", pass: "a-field-pass" } });
  });
  it("an open network", () => {
    expect((joinedConfig(unit, { halow: { mode: "ap", ssid: "Open", pass: "", open: true } }) as any).halow).toMatchObject({ open: true, pass: "", ssid: "Open" });
  });
  it("refuses what is no access point, and a password the server doesn't know", () => {
    for (const mode of ["sta", "mesh_gw", "off", undefined]) expect(() => joinedConfig(unit, { halow: { ...ap.halow, mode } })).toThrow(/not a HaLow access point/);
    for (const x of [{}, { halow: null }, { halow: { mode: "ap" } }]) expect(() => joinedConfig(unit, x)).toThrow();
    for (const pass of ["", undefined, "short", SECRET_MASK]) expect(() => joinedConfig(unit, { halow: { ...ap.halow, pass } })).toThrow(/doesn't know the password/);
  });
});
