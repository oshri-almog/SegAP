import { SECRET_MASK, meshDocSchema, type MeshDoc } from "@segap/shared";
import { describe, expect, it } from "vitest";
import {
  channelInRegion, defaultMeshDoc, firstChannel, gatewayIp, gatewayNumbers, gatewayPoolText, meshChannelOptions, meshDocToDraft, meshDraftProblems, meshDraftToDoc,
  meshDraftWarnings, meshJoinProblem, newMember, nextGatewayNumber, passModeOf, privateSubnet24, reportedModeText, withPassMode, withRole,
} from "./meshes";

const A = "a0000000-0000-4000-8000-000000000001";
const B = "a0000000-0000-4000-8000-000000000002";
const C = "a0000000-0000-4000-8000-000000000003";

const stored: MeshDoc = {
  region: "US", channel: 38, bw: 2, ssid: "RIVER-MESH", pass: SECRET_MASK, open: false, subnet: "192.168.160.0/24", restrictPeers: false,
  members: [
    { nodeId: A, role: "gateway", gw: 1, prio: 3 },
    { nodeId: B, role: "gateway", prio: 5 },
    { nodeId: C, role: "point", select: "auto", failbackS: 60, failS: 40 },
  ],
};

describe("mesh form helpers", () => {
  it("reads the password choice and writes it back", () => {
    const d = meshDocToDraft(stored);
    expect(passModeOf(d)).toBe("keep");
    expect(withPassMode(d, "generate").pass).toEqual({ generate: true });
    expect(withPassMode(d, "set", "a-long-password")).toMatchObject({ pass: "a-long-password", open: false });
    expect(withPassMode(d, "open")).toMatchObject({ pass: null, open: true });
    expect(passModeOf(withPassMode(d, "open"))).toBe("open");
    expect(meshDocToDraft({ ...stored, open: true, pass: null }).pass).toBeNull();
  });

  it("offers the region's channels by width, and checks a channel against the table", () => {
    const eu = meshChannelOptions("EU");
    expect(eu.map((g) => g.group)).toEqual(["1 MHz", "2 MHz"]);
    expect(eu[1]!.items.map((i) => i.value)).toEqual(["2:2", "6:2"]);
    expect(channelInRegion("US", 38, 2)).toBe(true);
    expect(channelInRegion("US", 36, 2)).toBe(false);
    expect(firstChannel("EU", 8)).toEqual({ channel: 2, bw: 2 });
    expect(firstChannel("IN", 2)).toEqual({ channel: 5, bw: 1 });
  });

  it("numbers the gateways as the planner does, with addresses and pools", () => {
    expect([...gatewayNumbers(stored.members)]).toEqual([[A, 1], [B, 2]]);
    expect(nextGatewayNumber(stored.members)).toBe(3);
    expect(gatewayIp("192.168.160.0/24", 2)).toBe("192.168.160.2");
    expect(gatewayPoolText("192.168.160.0/24", 1)).toBe("192.168.160.100 – 192.168.160.124");
    expect(gatewayPoolText("192.168.160.0/24", 4)).toBe("192.168.160.175 – 192.168.160.199");
    expect(privateSubnet24("10.60.0.0/24")).toBe(true);
    expect(privateSubnet24("172.20.1.0/24")).toBe(true);
    expect(privateSubnet24("8.8.8.0/24")).toBe(false);
    expect(privateSubnet24("192.168.160.1/24")).toBe(false);
  });

  it("says why a unit can't mesh", () => {
    expect(meshJoinProblem({ board: "rc32", backend: "heltec" }, null)).toBeNull();
    expect(meshJoinProblem({ board: "xiao", backend: "morse" }, null)).toMatch(/XIAO/);
    expect(meshJoinProblem({ board: null, backend: null }, null)).toBe("only RC32 units can mesh");
    expect(meshJoinProblem({ board: "rc32", backend: "morse" }, null)).toMatch(/Heltec/);
    expect(meshJoinProblem({ board: "rc32", backend: "heltec" }, "River mesh")).toBe('already in mesh "River mesh"');
  });

  it("adds members and switches their role", () => {
    const g = newMember(C, "gateway", stored.members.slice(0, 2));
    expect(g).toEqual({ nodeId: C, role: "gateway", gw: 3, prio: 5 });
    const p = withRole(stored.members[0]!, "point", stored.members);
    expect(p).toMatchObject({ role: "point", select: "auto", failbackS: 60, failS: 40 });
    expect(p.gw).toBeUndefined();
  });

  it("checks the draft while typing, and warns about too many points", () => {
    const d = meshDocToDraft(stored);
    expect(meshDraftProblems(d)).toEqual([]);
    expect(meshDraftProblems({ ...d, members: [stored.members[2]!] })).toEqual(["A mesh needs a gateway: make one member a gateway."]);
    expect(meshDraftProblems({ ...d, members: [{ nodeId: A, role: "gateway", gw: 1 }, { nodeId: B, role: "gateway", gw: 1 }] })).toEqual(["Two gateways have number 1."]);
    expect(meshDraftProblems({ ...d, members: [stored.members[0]!, { nodeId: C, role: "point", select: "3" }] })).toEqual(["A point prefers gateway 3, which no gateway has."]);
    expect(meshDraftProblems({ ...d, channel: 36 })).toEqual(["Channel 36 at 2 MHz is not in region US's table."]);
    expect(meshDraftProblems({ ...d, subnet: "8.8.8.0/24", ssid: " " })).toEqual(["The subnet must be a private /24, such as 192.168.160.0/24.", "Give the mesh an ID."]);
    expect(meshDraftProblems(withPassMode(d, "set", "short"))).toEqual(["The password needs 8-63 plain characters."]);
    const many = { ...d, members: [stored.members[0]!, ...Array.from({ length: 9 }, (_, i) => ({ nodeId: `${i}`, role: "point" as const }))] };
    expect(meshDraftWarnings(many)[0]).toMatch(/^9 points on 1 gateway/);
  });

  it("sends a document the shared schema takes (peers only when restricted)", () => {
    const d = meshDocToDraft(stored);
    d.members[2] = { ...d.members[2]!, peers: [A] };
    expect(meshDraftToDoc(d).members[2]!.peers).toBeUndefined();
    const r = meshDraftToDoc({ ...d, restrictPeers: true });
    expect(r.members[2]!.peers).toEqual([A]);
    expect(meshDocSchema.safeParse(r).success).toBe(true);
    const fresh = defaultMeshDoc(["10.60.0.0/24"]);
    expect(fresh.subnet).toBe("10.60.1.0/24");
    expect(meshDocSchema.safeParse(meshDraftToDoc({ ...fresh, ssid: "NEW-MESH" })).success).toBe(true);
    expect(reportedModeText("mesh_gw")).toBe("gateway");
    expect(reportedModeText(null)).toBe("not reported");
  });
});
