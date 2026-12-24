import { describe, expect, it } from "vitest";
import { allocateBlock, blockSlots, fleetIssues, needsRenumber, nextFreeSubnet, renumber } from "../src/addressing/plan.js";

const group = (id: string, name: string, gw: string, extra: Record<string, unknown> = {}) => ({
  id, name, password: "pass-1234", gateway: gw, prefix: 24, dhcpStart: gw.replace(/\.1$/, ".100"), dhcpEnd: gw.replace(/\.1$/, ".200"),
  dns1: "1.1.1.1", dns2: "8.8.8.8", canReach: [], enabled: true, ...extra,
});

describe("blocks", () => {
  it("are the lowest free /21 of the pool", () => {
    expect(allocateBlock("10.192.0.0/12", 21, [])).toBe("10.192.0.0/21");
    expect(allocateBlock("10.192.0.0/12", 21, ["10.192.0.0/21", "10.192.16.0/21"])).toBe("10.192.8.0/21");
    // a network someone put in the pool by hand keeps its block out
    expect(allocateBlock("10.192.0.0/12", 21, ["10.192.3.0/24"])).toBe("10.192.8.0/21");
    expect(allocateBlock("10.192.0.0/20", 21, ["10.192.0.0/21", "10.192.8.0/21"])).toBeNull();
    expect(allocateBlock("nonsense", 21, [])).toBeNull();
  });
  it("hold eight /24 subnets", () => {
    expect(blockSlots("10.192.8.0/21")).toEqual(["10.192.8.0/24", "10.192.9.0/24", "10.192.10.0/24", "10.192.11.0/24",
      "10.192.12.0/24", "10.192.13.0/24", "10.192.14.0/24", "10.192.15.0/24"]);
  });
});

describe("renumbering", () => {
  it("moves networks into the block, keeping host numbers, fixed IPs and ids", () => {
    const cfg = {
      ssid: "X",
      groups: [
        group("g1", "Home", "192.168.10.1", { dns1: "192.168.10.1" }),
        group("g2", "Guests", "10.192.9.1", { canReach: ["g1"] }),
        group("g3", "IoT", "192.168.30.1", { dhcpStart: "192.168.30.20", dhcpEnd: "192.168.30.60" }),
      ],
      staticLeases: [
        { mac: "0e:5e:a1:00:00:10", groupId: "g1", ip: "192.168.10.50", label: "printer" },
        { mac: "0e:5e:a1:00:00:11", groupId: "g3", ip: "192.168.99.7", label: "odd" },
      ],
    };
    const r = renumber(cfg, "10.192.8.0/21");
    expect(r.moves).toEqual([
      { groupId: "g1", name: "Home", from: "192.168.10.0/24", to: "10.192.8.0/24" },
      { groupId: "g3", name: "IoT", from: "192.168.30.0/24", to: "10.192.10.0/24" },
    ]);
    const g = r.config["groups"] as any[];
    expect(g[0]).toMatchObject({ gateway: "10.192.8.1", prefix: 24, dhcpStart: "10.192.8.100", dhcpEnd: "10.192.8.200", dns1: "10.192.8.1", dns2: "8.8.8.8" });
    expect(g[1]).toMatchObject({ gateway: "10.192.9.1", canReach: ["g1"] });
    expect(g[2]).toMatchObject({ gateway: "10.192.10.1", dhcpStart: "10.192.10.20", dhcpEnd: "10.192.10.60" });
    const l = r.config["staticLeases"] as any[];
    expect(l[0].ip).toBe("10.192.8.50");
    // a fixed IP that wasn't in its network's subnet gets the first free number outside the DHCP range
    expect(l[1].ip).toBe("10.192.10.2");
    expect(r.config["addressing"]).toEqual({ managed: true, block: "10.192.8.0/21", prefix: 24 });
    expect(r.config["ssid"]).toBe("X");
    // the input is left alone
    expect(cfg.groups[0]!.gateway).toBe("192.168.10.1");
  });

  it("splits two networks sharing a subnet, and reports a full block", () => {
    const cfg = { groups: [group("g1", "A", "10.192.8.1"), group("g2", "B", "10.192.8.1")] };
    const r = renumber(cfg, "10.192.8.0/21");
    expect(r.moves).toEqual([{ groupId: "g2", name: "B", from: "10.192.8.0/24", to: "10.192.9.0/24" }]);
    const nine = { groups: Array.from({ length: 9 }, (_, i) => group(`g${i + 1}`, `N${i}`, `192.168.${i + 1}.1`)) };
    expect(renumber(nine, "10.192.8.0/21").full).toEqual(["g9"]);
  });

  it("leaves the USB links' subnets and the networks behind their boards alone", () => {
    const cfg = {
      groups: [group("g1", "Home", "192.168.10.1")],
      usbLinks: [{ id: "u1", gateway: "10.192.8.1", prefix: 24, remoteSubnets: ["10.192.9.0/24"] }],
    };
    expect(renumber(cfg, "10.192.8.0/21").moves[0]!.to).toBe("10.192.10.0/24");
    expect(nextFreeSubnet(renumber(cfg, "10.192.8.0/21").config, "10.192.8.0/21")).toBe("10.192.11.0/24");
  });

  it("knows when nothing is left to do", () => {
    const done = renumber({ groups: [group("g1", "Home", "192.168.10.1")] }, "10.192.8.0/21").config;
    expect(needsRenumber(done, "10.192.8.0/21")).toBe(false);
    expect(needsRenumber(done, "10.192.16.0/21")).toBe(true);
    expect(needsRenumber({ groups: [] }, "10.192.8.0/21")).toBe(true);
    expect(nextFreeSubnet(done, "10.192.8.0/21")).toBe("10.192.9.0/24");
  });
});

describe("fleet issues", () => {
  it("names networks outside their block and overlaps between devices", () => {
    const issues = fleetIssues([
      { deviceId: "a", name: "s10", block: "10.192.0.0/21", networks: [{ id: "g1", name: "Home", cidr: "192.168.10.0/24", enabled: true }] },
      { deviceId: "b", name: "router", block: null, networks: [{ id: "g1", name: "Home", cidr: "192.168.10.0/24", enabled: true }, { id: "g2", name: "Bad", cidr: null, enabled: true }] },
    ]);
    expect(issues.map((i) => `${i.deviceId}/${i.groupId}:${i.kind}`)).toEqual(["a/g1:outside-block", "a/g1:overlap", "b/g1:overlap", "b/g2:no-subnet"]);
    expect(issues[1]!.message).toContain("overlaps Home on router");
  });
});
