import { describe, expect, it } from "vitest";
import { addressingBlock, allocateBlock, blockSlots, cidrContains, cidrOverlaps, fleetIssues, moveText, nextFreeSubnet, renumber } from "./addressPlan";

const config = (over: Record<string, unknown> = {}) => ({
  groups: [
    { id: "g1", name: "Home", gateway: "10.192.8.1", prefix: 24, dhcpStart: "10.192.8.100", dhcpEnd: "10.192.8.200" },
    { id: "g2", name: "Guest", gateway: "192.168.20.1", prefix: 24, dhcpStart: "192.168.20.120", dhcpEnd: "192.168.20.180", dns1: "192.168.20.1" },
  ],
  staticLeases: [{ mac: "0e:5e:a1:00:00:10", groupId: "g2", ip: "192.168.20.50", label: "printer" }],
  usbLinks: [{ id: "u1", gateway: "10.192.9.1", prefix: 24, remoteSubnets: ["10.192.10.0/24"] }],
  addressing: { managed: true, block: "10.192.8.0/21", prefix: 24 },
  ...over,
});

describe("address plan logic (as the server's addressing/plan.ts)", () => {
  it("reads the block, and gives out blocks and subnets in order", () => {
    expect(addressingBlock(config())).toBe("10.192.8.0/21");
    expect(addressingBlock({ addressing: { managed: false, block: "10.192.8.0/21" } })).toBeNull();
    expect(addressingBlock({})).toBeNull();
    expect(blockSlots("10.192.8.0/21")).toHaveLength(8);
    expect(blockSlots("10.192.8.0/21")[7]).toBe("10.192.15.0/24");
    expect(allocateBlock("10.192.0.0/12", 21, ["10.192.0.0/21", "10.192.16.0/21"])).toBe("10.192.8.0/21");
    expect(allocateBlock("10.192.0.0/20", 21, ["10.192.0.0/21", "10.192.8.0/21"])).toBeNull();
    expect([cidrOverlaps("10.192.8.0/21", "10.192.9.0/24"), cidrContains("10.192.8.0/21", "10.192.16.0/24")]).toEqual([true, false]);
  });

  it("takes a new network's subnet past the networks, the USB link and the subnets behind its board", () => {
    expect(nextFreeSubnet(config(), "10.192.8.0/21")).toBe("10.192.11.0/24");
    const full = config({ groups: Array.from({ length: 8 }, (_, i) => ({ id: `g${i}`, gateway: `10.192.${8 + i}.1`, prefix: 24 })) });
    expect(nextFreeSubnet(full, "10.192.8.0/21")).toBeNull();
  });

  it("renumbers into the block: in-block networks stay, the others move keeping their host numbers", () => {
    const r = renumber(config(), "10.192.8.0/21");
    expect(r.moves).toEqual([{ groupId: "g2", name: "Guest", from: "192.168.20.0/24", to: "10.192.11.0/24" }]);
    expect(moveText(r.moves[0]!)).toBe("Guest 192.168.20.0/24 → 10.192.11.0/24");
    const g2 = (r.config["groups"] as Record<string, unknown>[])[1]!;
    expect([g2["gateway"], g2["dhcpStart"], g2["dhcpEnd"], g2["dns1"]]).toEqual(["10.192.11.1", "10.192.11.120", "10.192.11.180", "10.192.11.1"]);
    expect((r.config["staticLeases"] as { ip: string }[])[0]!.ip).toBe("10.192.11.50");
    expect((r.config["groups"] as Record<string, unknown>[])[0]!["gateway"]).toBe("10.192.8.1");
  });

  it("finds networks outside their block and overlapping another SegAP network", () => {
    const issues = fleetIssues([
      { deviceId: "a", name: "Field", block: "10.192.0.0/21", networks: [{ id: "g1", name: "Home", cidr: "192.168.10.0/24", enabled: true }] },
      { deviceId: "b", name: "Van", block: null, networks: [{ id: "g1", name: "Van", cidr: "192.168.10.0/24", enabled: true }] },
    ]);
    expect(issues.map((i) => i.message)).toEqual([
      "Home on Field (192.168.10.0/24) is outside the device's block 10.192.0.0/21",
      "Home on Field (192.168.10.0/24) overlaps Van on Van (192.168.10.0/24)",
      "Van on Van (192.168.10.0/24) overlaps Home on Field (192.168.10.0/24)",
    ]);
  });
});
