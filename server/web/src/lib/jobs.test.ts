import { SECRET_MASK } from "@segap/shared";
import { describe, expect, it } from "vitest";
import { describeNetworkChange, isNetworkPath, jobKindLabel, meshRoleOf, networkChangeFromEdit, progressParts, secondsUntil, setJobOf, setJobText, versionCmp, versionLatest } from "./jobs";
import type { JobUnit } from "@segap/shared";

const ap = {
  sys: { hostname: "base", admin_pass: SECRET_MASK },
  halow: { mode: "ap", region: "US", channel: 44, bw: 8, ssid: "PARK", pass: SECRET_MASK, pass_set: true, open: false,
    lan: { ip: "192.168.150.1", mask: "255.255.255.0", nat: false, dhcp: true } },
};

describe("network changes from a configuration edit", () => {
  it("takes only the HaLow network's keys that changed", () => {
    const after = structuredClone(ap);
    after.halow.channel = 28;
    after.halow.ssid = "PARK-2";
    after.sys.hostname = "base-2";
    expect(networkChangeFromEdit(ap, after)).toEqual({ channel: 28, ssid: "PARK-2" });
  });

  it("a masked or blank password is unchanged; a typed one is the change", () => {
    const after = structuredClone(ap);
    expect(networkChangeFromEdit(ap, after)).toBeNull();
    after.halow.pass = "";
    expect(networkChangeFromEdit(ap, after)).toBeNull();
    after.halow.pass = "new-secret-123";
    expect(networkChangeFromEdit(ap, after)).toEqual({ pass: "new-secret-123" });
  });

  it("the HaLow LAN, the open flag, the region", () => {
    const after = structuredClone(ap);
    after.halow.lan.ip = "192.168.152.1";
    after.halow.lan.nat = true;
    after.halow.open = true;
    after.halow.region = "EU";
    expect(networkChangeFromEdit(ap, after)).toEqual({ region: "EU", open: true, lan: { ip: "192.168.152.1", nat: true } });
    expect(describeNetworkChange({ region: "EU", open: true, lan: { ip: "192.168.152.1" } })).toBe("region EU, open network, HaLow LAN (ip)");
    expect(describeNetworkChange({ pass: { generate: true } })).toBe("new random password");
  });

  it("knows the network paths", () => {
    expect(["halow.channel", "halow.pass", "halow.lan.ip", "halow.open"].every(isNetworkPath)).toBe(true);
    expect(["halow.tx_power_dbm", "halow.bases", "sys.ntp", "halow.lan"].some(isNetworkPath)).toBe(false);
  });
});

describe("small helpers", () => {
  it("versions", () => {
    expect(versionCmp("1.9.0", "1.8.12")).toBe(1);
    expect(versionCmp("1.9.1-rc1", "1.9.1")).toBe(0);
    expect(versionLatest(["1.9.0", null, "1.10.0", "1.9.2"])).toBe("1.10.0");
    expect(versionLatest([null, undefined])).toBeNull();
  });

  it("progress and time left", () => {
    expect(progressParts({ total: 4, ok: 2, failed: 1, active: 1, waiting: 0, cancelled: 0 })).toEqual({ ok: 50, failed: 25, active: 25 });
    expect(progressParts({ total: 0, ok: 0, failed: 0, active: 0, waiting: 0, cancelled: 0 }).ok).toBe(0);
    expect(secondsUntil(new Date(10_000).toISOString(), 4_000)).toBe(6);
    expect(secondsUntil(null)).toBeNull();
  });
});

describe("mesh jobs and config set jobs", () => {
  it("names every job kind, a mesh's too", () => {
    expect(jobKindLabel("network")).toBe("Network change");
    expect(jobKindLabel("mesh")).toMatch(/mesh/i);
    expect(jobKindLabel("whatever")).toBe("whatever");
  });

  it("tells a config set's job from a template's, by its params", () => {
    const params = { setId: "s1", setRev: 3, setName: "Park crew", system: true, manual: false };
    expect(setJobOf({ kind: "template", templateId: null, params })).toEqual({ setId: "s1", setName: "Park crew", setRev: 3, system: true, manual: false });
    expect(setJobText(setJobOf({ kind: "template", templateId: null, params })!)).toBe("Config set Park crew rev 3");
    expect(setJobOf({ kind: "template", templateId: "t1", params: { confirmS: 180 } })).toBeNull();
    expect(setJobOf({ kind: "network", templateId: null, params })).toBeNull();
  });

  it("reads a mesh job unit's role from data.meshRole", () => {
    const unit = (data?: unknown) => ({ nodeId: "n1", role: "ap", ...(data !== undefined ? { data } : {}) }) as unknown as JobUnit;
    expect(meshRoleOf(unit({ meshRole: "gateway" }))).toBe("gateway");
    expect(meshRoleOf(unit({ meshRole: "point" }))).toBe("point");
    expect(meshRoleOf(unit())).toBeNull();
    expect(meshRoleOf(unit({ meshRole: "other" }))).toBeNull();
  });
});
