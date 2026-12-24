/* The pure rules of jobs (shared/src/jobs.ts): what a network change sends to whom, its checks, templates, waves. */
import { describe, expect, it } from "vitest";
import {
  applyNetworkChange, inSubnet, networkChangeProblems, networkChangeSchema, networkPaths, networkTimers, stationsFirst, subnetOf,
  templatePathProblem, wavesApart, wavesOf,
} from "@segap/shared";
import { reachedThrough } from "../src/services/jobs.js";

const ap = { halow: { mode: "ap", region: "US", channel: 28, bw: 8, ssid: "lab", pass: "old-pass-1", open: false,
  lan: { ip: "192.168.150.1", mask: "255.255.255.0", dhcp_start: "192.168.150.100", dhcp_end: "192.168.150.199" } } };

describe("network changes", () => {
  it("the network's keys go to every unit, the radio's and the LAN's to the AP only", () => {
    expect(networkPaths({ channel: 44, ssid: "x", pass: "12345678", lan: { ip: "10.1.1.1" } })).toEqual({
      ap: ["halow.channel", "halow.lan.ip", "halow.pass", "halow.ssid"], station: ["halow.pass", "halow.ssid"],
    });
    expect(networkPaths({ bw: 4 }).station).toEqual([]);
  });

  it("applies a generated password, closes an open network, opens one without a password", () => {
    const sta = { halow: { mode: "sta", ssid: "lab", pass: "", open: true } };
    expect(applyNetworkChange(sta, { pass: { generate: true } }, "station", "made-by-server").halow).toMatchObject({ pass: "made-by-server", open: false });
    expect(applyNetworkChange(ap, { open: true }, "ap", null).halow).toMatchObject({ open: true, pass: "" });
    expect(applyNetworkChange(ap, { channel: 44 }, "station", null).halow).not.toHaveProperty("channel", 44);
    expect((applyNetworkChange(ap, { channel: 44, lan: { ip: "10.0.0.1" } }, "ap", null).halow as { lan: { ip: string } }).lan.ip).toBe("10.0.0.1");
  });

  it("checks the channel against the region's table, the pool against the LAN, and an empty or no-op change", () => {
    expect(networkChangeProblems({ channel: 3 }, ap)).toEqual(["channel 3 at 8 MHz is not in region US's table"]);
    expect(networkChangeProblems({ region: "EU", channel: 1, bw: 1 }, ap)).toEqual([]);
    expect(networkChangeProblems({ lan: { ip: "10.9.9.1" } }, ap).join(" ")).toMatch(/dhcp_start 192\.168\.150\.100 is outside the HaLow LAN 10\.9\.9\.0\/24/);
    expect(networkChangeProblems({ channel: 28 }, ap)).toEqual(["nothing differs from the AP's configuration"]);
    expect(networkChangeProblems({}, ap)).toContain("the change is empty");
    expect(networkChangeProblems({ open: true, pass: "12345678" }, ap)[0]).toMatch(/either/);
    // a new password always counts as a change (the stored one may be masked)
    expect(networkChangeProblems({ pass: "old-pass-1" }, ap)).toEqual([]);
  });

  it("validates the request shape", () => {
    expect(networkChangeSchema.safeParse({ pass: "short" }).success).toBe(false);
    expect(networkChangeSchema.safeParse({ pass: { generate: true } }).success).toBe(true);
    expect(networkChangeSchema.safeParse({ bw: 3 }).success).toBe(false);
    expect(networkChangeSchema.safeParse({ mode: "sta" }).success).toBe(false);
  });

  it("gives the stations a longer timer than the AP", () => {
    expect(networkTimers(3)).toEqual({ ap: 240, station: 480 });
    expect(networkTimers(12)).toEqual({ ap: 240, station: 780 });
    expect(networkTimers(30)).toEqual({ ap: 240, station: 900 });
    expect(networkTimers(2, 120, 300)).toEqual({ ap: 120, station: 300 });
  });

  it("subnets", () => {
    expect(subnetOf("192.168.150.7", "255.255.255.0")).toBe("192.168.150.0/24");
    expect(subnetOf("10.2.3.4", "255.255.0.0")).toBe("10.2.0.0/16");
    expect(subnetOf("10.2.3.4", "255.0.255.0")).toBeNull();
    expect(inSubnet("192.168.150.99", "192.168.150.0/24")).toBe(true);
    expect(inSubnet("192.168.151.99", "192.168.150.0/24")).toBe(false);
  });
});

describe("templates and waves", () => {
  it("refuses the network's keys, per-unit keys and what units only report", () => {
    for (const p of ["halow.ssid", "halow.pass", "halow.channel", "halow.lan.ip", "halow.mode"]) expect(templatePathProblem(p)).toMatch(/network job/);
    expect(templatePathProblem("sys.hostname")).toMatch(/own hostname/);
    expect(templatePathProblem("sys.admin_pass")).toMatch(/rotation/);
    expect(templatePathProblem("wifi.ap_pass")).toMatch(/rotation/);
    expect(templatePathProblem("halow.pass_set")).toMatch(/reports/);
    expect(templatePathProblem("wan.gw")).toMatch(/legacy/);
    expect(templatePathProblem("sys.ntp")).toBeNull();
    expect(templatePathProblem("halow.tx_power_dbm")).toBeNull();
  });

  it("orders stations before their AP and splits into waves", () => {
    const units = [{ id: "ap", parentId: null }, { id: "s1", parentId: "ap" }, { id: "x", parentId: null }, { id: "s2", parentId: "ap" }];
    expect(stationsFirst(units).map((u) => u.id)).toEqual(["s1", "s2", "ap", "x"]);
    expect(wavesOf([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it("keeps a unit out of the wave of a unit it is reached through, either way round", () => {
    // 3 is reached through 4 (on the phone's USB), 5 through nothing
    const through = (a: number, b: number) => a === 3 && b === 4;
    expect(wavesApart([1, 2, 3, 4, 5], 2, through)).toEqual([[1, 2], [3], [4, 5]]);
    expect(wavesApart([4, 3, 5], 3, through)).toEqual([[4], [3, 5]]);
    expect(wavesApart([1, 2, 3, 4, 5], 2, () => false)).toEqual(wavesOf([1, 2, 3, 4, 5], 2));
    expect(wavesApart([], 2, through)).toEqual([]);
  });

  it("tells which unit another is reached through: a tunnel's relay, or the board on the USB of the phone that reaches it by address", () => {
    const n = (id: string, o: { relay?: string; dev?: string; serial?: string } = {}) =>
      ({ id, relay_node_id: o.relay ?? null, via_device_id: o.dev ?? null, via_serial: o.serial ?? null });
    const ap = n("ap", { dev: "phone", serial: "0E5EA100DD60" });
    const sta = n("sta", { dev: "phone" });
    expect(reachedThrough(sta, ap)).toBe(true);
    expect(reachedThrough(ap, sta)).toBe(false);
    expect(reachedThrough(n("far", { relay: "sta", dev: "phone" }), sta)).toBe(true);
    expect(reachedThrough(n("other", { dev: "router" }), ap)).toBe(false);
    expect(reachedThrough(ap, ap)).toBe(false);
  });
});
