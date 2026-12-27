/*
 * The HaLow mesh planner (shared/src/meshes/plan.ts, CONFIG-SETS.md section 2): gateway numbering, the gateways'
 * addresses and DHCP pools, the points' gateway choice, peers with and without restrictPeers, region / channel /
 * bandwidth, which units can mesh, every problem and warning, what changes from a stored configuration, the guard
 * rules, and the parsing of `halow.mesh` from a unit's status.
 */
import { describe, expect, it } from "vitest";
import {
  meshChanges, meshDocSchema, meshGatewayNumbers, meshIneligible, meshMemberTarget, meshOwnsPath, normPeers, planMesh, privateSubnet24, SECRET_MASK,
  withMeshTarget, type MeshDoc, type MeshMember, type MeshPlanNode,
} from "@segap/shared";
import { parseMeshStatus } from "../src/halow.js";

type J = Record<string, unknown>;

const ID = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const MAC = (n: number) => `0E:5E:A1:00:7C:${n.toString(16).toUpperCase().padStart(2, "0")}`;
const node = (n: number, over: Partial<MeshPlanNode> = {}): MeshPlanNode =>
  ({ nodeId: ID(n), name: `unit-${n}`, board: "rc32", backend: "heltec", meshGwMax: 4, halowMac: MAC(n), otherMesh: null, ...over });
const gw = (n: number, over: Partial<MeshMember> = {}): MeshMember => ({ nodeId: ID(n), role: "gateway", ...over });
const pt = (n: number, over: Partial<MeshMember> = {}): MeshMember => ({ nodeId: ID(n), role: "point", ...over });
const doc = (members: MeshMember[], over: Partial<MeshDoc> = {}): MeshDoc => ({
  region: "US", channel: 28, bw: 8, ssid: "mesh-field", pass: "mesh-pass-123", open: false, subnet: "192.168.150.0/24", restrictPeers: false, members, ...over,
});
const nodes = (...ns: number[]) => ns.map((n) => node(n));
const unit = (plan: ReturnType<typeof planMesh>, n: number) => plan.units.find((u) => u.nodeId === ID(n))!;

describe("gateway numbers, addresses and pools", () => {
  it("numbers gateways without a number in order, keeps given numbers, fills the lowest free one", () => {
    expect([...meshGatewayNumbers([gw(1), pt(2), gw(3)]).entries()]).toEqual([[0, 1], [2, 2]]);
    expect([...meshGatewayNumbers([gw(1), gw(2, { gw: 1 }), gw(3, { gw: 3 })]).entries()].sort()).toEqual([[0, 2], [1, 1], [2, 3]]);
    // a fifth gateway gets none
    const five = meshGatewayNumbers([gw(1), gw(2), gw(3), gw(4), gw(5)]);
    expect(five.get(4)).toBeNull();
  });

  it("gateway k: router IP .k, mask, DHCP on with the pool .100+25(k-1) to .124+25(k-1), NAT, the DNS proxy, priority", () => {
    const plan = planMesh(doc([gw(1), gw(2, { prio: 3 }), gw(3, { gw: 4 }), pt(4)]), nodes(1, 2, 3, 4), {});
    expect(plan.ok, JSON.stringify(plan)).toBe(true);
    expect(unit(plan, 1)).toMatchObject({ role: "gateway", gw: 1, ip: "192.168.150.1", pool: ["192.168.150.100", "192.168.150.124"] });
    expect(unit(plan, 2)).toMatchObject({ gw: 2, ip: "192.168.150.2", pool: ["192.168.150.125", "192.168.150.149"] });
    expect(unit(plan, 3)).toMatchObject({ gw: 4, ip: "192.168.150.4", pool: ["192.168.150.175", "192.168.150.199"] });
    expect(unit(plan, 2).target).toMatchObject({
      "halow.mode": "mesh_gw", "halow.mesh_gw_id": 2, "halow.mesh_prio": 3, "halow.lan.ip": "192.168.150.2", "halow.lan.mask": "255.255.255.0",
      "halow.lan.dhcp": true, "halow.lan.dhcp_start": "192.168.150.125", "halow.lan.dhcp_end": "192.168.150.149", "halow.lan.nat": true, "sys.dns_proxy": true,
    });
    expect(unit(plan, 1).target["halow.mesh_prio"]).toBe(5);
    expect(unit(plan, 4)).toMatchObject({ role: "point", gw: null, ip: null, pool: null });
  });

  it("every member gets the radio and the network: region, channel, width, mesh ID, password, TX power, peers", () => {
    const plan = planMesh(doc([gw(1), pt(2)], { txPower: 15 }), nodes(1, 2), {});
    for (const n of [1, 2]) {
      expect(unit(plan, n).target).toMatchObject({ "halow.region": "US", "halow.channel": 28, "halow.bw": 8, "halow.ssid": "mesh-field", "halow.open": false,
        "halow.tx_power_dbm": 15, "halow.mesh_peers": ["", "", "", ""] });
      // the password masked in the plan
      expect(unit(plan, n).target["halow.pass"]).toBe(SECRET_MASK);
    }
    expect("halow.tx_power_dbm" in unit(planMesh(doc([gw(1)]), nodes(1), {}), 1).target).toBe(false);
    const open = planMesh(doc([gw(1)], { open: true, pass: null }), nodes(1), {});
    expect(unit(open, 1).target).toMatchObject({ "halow.open": true, "halow.pass": "" });
    expect(open.warnings.join(" ")).toMatch(/an open mesh/);
  });
});

describe("points", () => {
  it("automatic gateway choice by default, failback 60 s, a silent gateway left after 40 s, the DNS proxy on", () => {
    const t = unit(planMesh(doc([gw(1), pt(2)]), nodes(1, 2), {}), 2).target;
    expect(t).toMatchObject({ "halow.mode": "mesh_point", "halow.mesh_select": "auto", "halow.mesh_failback_s": 60, "halow.fail_s": 40, "sys.dns_proxy": true });
    expect("halow.lan.ip" in t || "halow.mesh_gw_id" in t).toBe(false);
  });

  it("a preferred gateway, failback, silent time; `off` leaves the DNS proxy alone", () => {
    const plan = planMesh(doc([gw(1), gw(2), pt(3, { select: "2", failbackS: 0, failS: 90 }), pt(4, { select: "off" })]), nodes(1, 2, 3, 4), {});
    expect(plan.ok).toBe(true);
    expect(unit(plan, 3).target).toMatchObject({ "halow.mesh_select": "2", "halow.mesh_failback_s": 0, "halow.fail_s": 90 });
    expect(unit(plan, 4).target["halow.mesh_select"]).toBe("off");
    expect("sys.dns_proxy" in unit(plan, 4).target).toBe(false);
  });

  it("a point preferring a gateway number no gateway has is a problem", () => {
    const plan = planMesh(doc([gw(1), pt(2, { select: "3" })]), nodes(1, 2), {});
    expect(plan.ok).toBe(false);
    expect(unit(plan, 2).problems).toEqual(["prefers gateway 3, which the mesh does not have"]);
  });

  it("settings of the other role are warned about, not used", () => {
    const plan = planMesh(doc([gw(1, { select: "1", failS: 60 }), pt(2, { prio: 2 })]), nodes(1, 2), {});
    expect(plan.ok).toBe(true);
    expect(unit(plan, 1).warnings.join(" ")).toMatch(/a point's settings/);
    expect(unit(plan, 2).warnings.join(" ")).toMatch(/a gateway's settings/);
    expect("halow.mesh_select" in unit(plan, 1).target).toBe(false);
    expect("halow.mesh_prio" in unit(plan, 2).target).toBe(false);
  });
});

describe("peers", () => {
  it("without restrictPeers: no peer list (any unit with the mesh ID and password), listed peers warned about", () => {
    const plan = planMesh(doc([gw(1, { peers: [ID(2)] }), pt(2)]), nodes(1, 2), {});
    expect(plan.ok).toBe(true);
    expect(unit(plan, 1).target["halow.mesh_peers"]).toEqual(["", "", "", ""]);
    expect(unit(plan, 1).warnings.join(" ")).toMatch(/does not restrict peers/);
  });

  it("with restrictPeers: each member's list as the peers' HaLow MACs, upper case, 4 entries", () => {
    const ns = [node(1, { halowMac: "0e:5e:a1:00:7c:01" }), node(2), node(3)];
    const plan = planMesh(doc([gw(1, { peers: [ID(2), ID(3)] }), pt(2, { peers: [ID(1)] }), pt(3, { peers: [ID(1)] })], { restrictPeers: true }), ns, {});
    expect(plan.ok, JSON.stringify(plan)).toBe(true);
    expect(unit(plan, 1).target["halow.mesh_peers"]).toEqual([MAC(2), MAC(3), "", ""]);
    expect(unit(plan, 2).target["halow.mesh_peers"]).toEqual(["0E:5E:A1:00:7C:01", "", "", ""]);
    expect(plan.units.every((u) => !u.warnings.filter((w) => !/not known yet/.test(w)).length)).toBe(true);
  });

  it("problems: a peer that is not a member, itself, a peer whose HaLow MAC is not known, an empty list, more than 4", () => {
    const ns = [node(1), node(2, { halowMac: null }), node(3), node(4), node(5), node(6)];
    const plan = planMesh(doc([
      gw(1, { peers: [ID(9)] }), pt(2, { peers: [ID(2)] }), pt(3, { peers: [ID(2)] }), pt(4), pt(5, { peers: [ID(1), ID(3), ID(4), ID(6), ID(2)] }), pt(6, { peers: [ID(1)] }),
    ], { restrictPeers: true }), ns, {});
    expect(plan.ok).toBe(false);
    expect(unit(plan, 1).problems.join(" ")).toMatch(/is not a member of the mesh/);
    expect(unit(plan, 2).problems).toContain("lists itself as a peer");
    expect(unit(plan, 3).problems.join(" ")).toMatch(/unit-2's HaLow MAC is not known yet/);
    expect(unit(plan, 4).problems.join(" ")).toMatch(/list at least one peer/);
    expect(unit(plan, 5).problems.join(" ")).toMatch(/5 peers: at most 4/);
  });

  it("warnings: a peer that does not list it back, a point with no chain of peers to a gateway", () => {
    const plan = planMesh(doc([gw(1, { peers: [ID(2)] }), pt(2, { peers: [ID(1)] }), pt(3, { peers: [ID(4)] }), pt(4, { peers: [ID(3)] }), pt(5, { peers: [ID(1)] })],
      { restrictPeers: true }), nodes(1, 2, 3, 4, 5), {});
    expect(plan.ok).toBe(true);
    expect(unit(plan, 5).warnings.join(" ")).toMatch(/lists unit-1 as a peer, but unit-1 does not list it/);
    for (const n of [3, 4, 5]) expect(unit(plan, n).warnings.join(" ")).toMatch(/no chain of peers/);
    expect(unit(plan, 2).warnings.filter((w) => !/not known yet/.test(w))).toEqual([]);
  });
});

describe("the mesh's radio and subnet", () => {
  it("a channel the region's table does not have at that width is a problem", () => {
    expect(planMesh(doc([gw(1)], { channel: 44, bw: 8 }), nodes(1), {}).ok).toBe(true);
    expect(planMesh(doc([gw(1)], { channel: 3, bw: 8 }), nodes(1), {}).problems).toEqual(["channel 3 at 8 MHz is not in region US's table"]);
    expect(planMesh(doc([gw(1)], { region: "EU", channel: 2, bw: 2 }), nodes(1), {}).ok).toBe(true);
    expect(planMesh(doc([gw(1)], { region: "EU", channel: 1, bw: 8 }), nodes(1), {}).problems[0]).toMatch(/not in region EU's table/);
  });

  it("the subnet must be a private /24", () => {
    for (const s of ["192.168.150.0/24", "10.20.30.0/24", "172.16.5.0/24", "172.31.0.0/24"]) expect(privateSubnet24(s), s).toBe(true);
    for (const s of ["8.8.8.0/24", "172.32.0.0/24", "192.169.1.0/24", "192.168.1.1/24", "192.168.1.0/23"]) expect(privateSubnet24(s), s).toBe(false);
    expect(planMesh(doc([gw(1)], { subnet: "100.64.1.0/24" }), nodes(1), {}).problems.join(" ")).toMatch(/not a private \/24/);
    const plan = planMesh(doc([gw(1)], { subnet: "10.9.8.0/24" }), nodes(1), {});
    expect(unit(plan, 1)).toMatchObject({ ip: "10.9.8.1", pool: ["10.9.8.100", "10.9.8.124"] });
  });

  it("the document's schema: an open mesh has no password, a closed one needs one", () => {
    const base = { region: "US", channel: 28, bw: 8, ssid: "m", subnet: "192.168.150.0/24", restrictPeers: false, members: [] };
    expect(meshDocSchema.safeParse({ ...base, pass: null, open: true }).success).toBe(true);
    expect(meshDocSchema.safeParse({ ...base, pass: "12345678", open: true }).success).toBe(false);
    expect(meshDocSchema.safeParse({ ...base, pass: null, open: false }).success).toBe(false);
    expect(meshDocSchema.safeParse({ ...base, pass: { generate: true }, open: false }).success).toBe(true);
    expect(meshDocSchema.safeParse({ ...base, pass: "12345678", open: false, subnet: "192.168.1.0/25" }).success).toBe(false);
    expect(planMesh(doc([gw(1)], { pass: null }), nodes(1), {}).problems).toContain("a closed mesh needs a password");
  });
});

describe("which units can mesh, and the mesh's own problems", () => {
  it("RC32 on the Heltec backend only", () => {
    expect(meshIneligible(node(1))).toBeNull();
    expect(meshIneligible(node(1, { backend: null, meshGwMax: null }))).toBeNull();
    expect(meshIneligible(node(1, { board: "xiao", backend: "morse", meshGwMax: 0 }))).toMatch(/XIAO/);
    expect(meshIneligible(node(1, { backend: "morse" }))).toMatch(/Morse/);
    expect(meshIneligible(node(1, { meshGwMax: 0 }))).toMatch(/mesh_gw_max 0/);
    expect(meshIneligible(node(1, { board: null }))).toMatch(/board is not known yet/);
    expect(meshIneligible(node(1, { board: "esp32" }))).toMatch(/board is esp32/);
    const plan = planMesh(doc([gw(1), pt(2)]), [node(1), node(2, { board: "xiao", backend: "morse" })], {});
    expect(plan.ok).toBe(false);
    expect(unit(plan, 2).problems).toEqual(["a XIAO (Morse backend) has no mesh"]);
  });

  it("no gateway, more than 4, a duplicate number, a unit listed twice, an unknown unit, a unit in another mesh", () => {
    expect(planMesh(doc([pt(1)]), nodes(1), {}).problems).toContain("the mesh has no gateway: at least one member must be a gateway");
    expect(planMesh(doc([]), [], {}).ok).toBe(false);
    const five = planMesh(doc([gw(1), gw(2), gw(3), gw(4), gw(5)]), nodes(1, 2, 3, 4, 5), {});
    expect(five.problems).toContain("5 gateways: at most 4 (the firmware's limit)");
    expect(unit(five, 5).problems).toContain("no gateway number left (at most 4 gateways)");
    expect(planMesh(doc([gw(1, { gw: 2 }), gw(2, { gw: 2 })]), nodes(1, 2), {}).problems)
      .toContain("gateway number 2 is given to unit-1 and unit-2: each gateway needs its own");
    expect(planMesh(doc([gw(1), pt(1)]), nodes(1), {}).problems).toContain("unit-1 is listed 2 times");
    expect(unit(planMesh(doc([gw(1), pt(7)]), nodes(1), {}), 7).problems).toEqual(["no such unit"]);
    const other = planMesh(doc([gw(1), pt(2)]), [node(1), node(2, { otherMesh: { id: ID(99), name: "north" } })], {});
    expect(unit(other, 2).problems).toEqual(["already a member of mesh north"]);
  });

  it("warns past 8 points per gateway", () => {
    const pts = Array.from({ length: 9 }, (_, i) => pt(i + 2));
    const plan = planMesh(doc([gw(1), ...pts]), nodes(1, ...pts.map((_, i) => i + 2)), {});
    expect(plan.ok).toBe(true);
    expect(plan.warnings.join(" ")).toMatch(/9 points on 1 gateway\(s\): the firmware lists 8 points per gateway/);
    const two = planMesh(doc([gw(1), gw(20), ...pts]), [...nodes(1, 20), ...pts.map((_, i) => node(i + 2))], {});
    expect(two.warnings.join(" ")).not.toMatch(/points per gateway/);
  });
});

describe("what changes", () => {
  const stored = (): J => withMeshTarget({ sys: { hostname: "unit-1", dns_proxy: false }, wifi: { mode: "ap" } }, meshMemberTarget(doc([gw(1)]), gw(1), 1, []), null);

  it("nothing when the stored configuration has every key; only the keys that differ otherwise", () => {
    const cfg = stored();
    expect(cfg).toMatchObject({ halow: { mode: "mesh_gw", pass: "mesh-pass-123", lan: { ip: "192.168.150.1" } }, sys: { dns_proxy: true, hostname: "unit-1" } });
    expect(unit(planMesh(doc([gw(1)]), nodes(1), { [ID(1)]: cfg }), 1).changes).toEqual([]);
    const other = structuredClone(cfg) as { halow: J; sys: J };
    other.halow["pass"] = "another-pass-9";
    other.halow["mesh_peers"] = ["0e:5e:a1:00:00:01"];
    other.sys["dns_proxy"] = false;
    const u = unit(planMesh(doc([gw(1)]), nodes(1), { [ID(1)]: other }), 1);
    expect(u.changes).toEqual(["halow.mesh_peers", "halow.pass", "sys.dns_proxy"]);
  });

  it("peers compare as the firmware keeps them (upper case, 4 entries; none listed is its default)", () => {
    expect(normPeers(["0e:5e:a1:00:7c:31"])).toEqual(["0E:5E:A1:00:7C:31", "", "", ""]);
    expect(meshChanges({ halow: { mesh_peers: ["0e:5e:a1:00:7c:31", "", "", ""] } }, { "halow.mesh_peers": ["0E:5E:A1:00:7C:31", "", "", ""] })).toEqual([]);
    expect(meshChanges({ halow: {} }, { "halow.mesh_peers": ["", "", "", ""] })).toEqual([]);
    expect(meshChanges({ halow: {} }, { "halow.mesh_peers": ["0E:5E:A1:00:7C:31", "", "", ""] })).toEqual(["halow.mesh_peers"]);
  });

  it("an AP becoming a mesh gateway: its mode, network and HaLow LAN change; an unknown configuration changes everything", () => {
    const ap = { sys: { dns_proxy: true }, halow: { mode: "ap", region: "US", channel: 28, bw: 8, ssid: "lab", pass: "lab-pass-1", open: false,
      lan: { ip: "192.168.150.1", mask: "255.255.255.0", nat: false, dhcp: true, dhcp_start: "192.168.150.100", dhcp_end: "192.168.150.199" } } };
    const plan = planMesh(doc([gw(1), pt(2)]), nodes(1, 2), { [ID(1)]: ap, [ID(2)]: null });
    expect(unit(plan, 1).changes).toEqual(["halow.lan.dhcp_end", "halow.lan.nat", "halow.mesh_gw_id", "halow.mesh_prio", "halow.mode", "halow.pass", "halow.ssid"]);
    expect(unit(plan, 2).changes).toEqual(Object.keys(unit(plan, 2).target).sort());
    expect(unit(plan, 2).warnings.join(" ")).toMatch(/configuration is not known yet/);
    // the guard rules the changes hit
    expect(plan.guard!.map((g) => g.rule).sort()).toEqual(["halow-ap", "halow-bases", "halow-mesh", "halow-radio"]);
    expect(plan.guard!.find((g) => g.rule === "halow-ap")!.paths).toEqual(["halow.lan.dhcp_end", "halow.lan.nat"]);
  });

  it("withMeshTarget sets the key paths over a configuration, the password from the job's secret", () => {
    const t = meshMemberTarget(doc([pt(1)]), pt(1), null, []);
    const out = withMeshTarget({ halow: { mode: "sta", bases: [] }, sys: { ntp: "pool.example.org" } }, { ...t, "halow.pass": SECRET_MASK }, "secret-pass-7");
    expect(out).toMatchObject({ halow: { mode: "mesh_point", pass: "secret-pass-7", bases: [], mesh_select: "auto" }, sys: { ntp: "pool.example.org", dns_proxy: true } });
  });

  it("the paths a mesh owns on its members (a config set leaves them alone)", () => {
    for (const p of ["halow.mode", "halow.region", "halow.channel", "halow.bw", "halow.ssid", "halow.pass", "halow.open", "halow.fail_s", "halow.lan.ip",
      "halow.mesh_peers", "halow.mesh_prio", "sys.dns_proxy"]) expect(meshOwnsPath(p, {}), p).toBe(true);
    for (const p of ["sys.ntp", "halow.max_stas", "wifi.sta_pass", "halow.bases"]) expect(meshOwnsPath(p, {}), p).toBe(false);
    expect(meshOwnsPath("halow.tx_power_dbm", {})).toBe(false);
    expect(meshOwnsPath("halow.tx_power_dbm", { txPower: 20 })).toBe(true);
  });
});

describe("halow.mesh in a unit's status", () => {
  it("a point: its choice, the gateway it uses, the one chosen by hand, the gateways heard, conflicts", () => {
    const m = parseMeshStatus({ halow: { mode: "mesh_point", mesh: {
      role: "point", multi: true, select: "auto", selected: "192.168.150.2", selected_id: 2, selected_name: "unit-2", pinned: 2,
      gws: [{ id: 1, name: "unit-1", ip: "192.168.150.1", mac: "0e:5e:a1:00:7c:01", prio: 5, inet: true, state: "standby", age_s: 1 },
        { id: 2, name: "unit-2", ip: "192.168.150.2", mac: "0E:5E:A1:00:7C:02", prio: 5, inet: null, state: "selected", age_s: 3 }, { name: "no id" }],
      conflict: "two gateways announce number 1", conflicts: [{ kind: "id", text: "two gateways announce number 1", since_s: 4 }, "pool overlap"],
    } } })!;
    expect(m).toMatchObject({ role: "point", multi: true, select: "auto", selectedId: 2, selectedIp: "192.168.150.2", pinned: 2 });
    expect(m.heard).toEqual([
      { gw: 1, name: "unit-1", ip: "192.168.150.1", mac: "0E:5E:A1:00:7C:01", internet: true, prio: 5, state: "standby", ageS: 1 },
      { gw: 2, name: "unit-2", ip: "192.168.150.2", mac: "0E:5E:A1:00:7C:02", internet: null, prio: 5, state: "selected", ageS: 3 },
    ]);
    expect(m.conflicts).toEqual(["two gateways announce number 1", "pool overlap"]);
  });

  it("leaves out that a gateway does not announce itself once the unit hears it announce itself", () => {
    const said = "a DHCP server at 192.168.150.1 answers on the mesh but does not announce itself (a gateway without a number, older firmware or another router)";
    const got = (state: string, ip = "192.168.150.1", text = said) => parseMeshStatus({ halow: { mesh: { role: "gw", multi: true, gw_id: 2,
      gws: [{ id: 1, name: "unit-1", ip, mac: "0e:5e:a1:00:7c:01", prio: 5, inet: true, state, age_s: 1 }],
      conflict: text, conflicts: [{ kind: "foreign_dhcp", text, since_s: 40 }] } } })!.conflicts;
    expect(got("fresh")).toEqual([]);
    expect(got("standby", undefined, "leased from 192.168.150.1, which does not announce itself (gateway number 0 or older firmware)")).toEqual([]);
    // another server, a gateway not heard any more, another conflict: kept
    expect(got("fresh", "192.168.150.3")).toEqual([said]);
    expect(got("stale")).toEqual([said]);
    expect(got("fresh", undefined, "gateway 1 (unit-1) announces 192.168.150.1, which does not match its number or is used by another unit")).toHaveLength(1);
  });

  it("a gateway, the only gateway, a point without a gateway yet, no mesh at all", () => {
    expect(parseMeshStatus({ halow: { mesh: { role: "gw", multi: true, gw_id: 3, prio: 2, gws: [], conflict: "", conflicts: [] } } }))
      .toMatchObject({ role: "gw", gwId: 3, prio: 2, heard: [], conflicts: [], selectedId: null });
    expect(parseMeshStatus({ halow: { mesh: { role: "gw", multi: false } } })).toMatchObject({ role: "gw", multi: false, gwId: null });
    expect(parseMeshStatus({ halow: { mesh: { role: "point", multi: false, selected: null, selected_id: 0 } } })).toMatchObject({ selectedId: null, selectedIp: null });
    expect(parseMeshStatus({ halow: { mode: "ap" } })).toBeNull();
    expect(parseMeshStatus(null)).toBeNull();
  });
});

describe("what a unit would refuse", () => {
  it("a mesh subnet that a member's own network already uses, when that network is on", () => {
    const cfg = { wifi: { mode: "ap", lan: { ip: "192.168.4.1", mask: "255.255.255.0" } }, eth: { mode: "lan", lan: { ip: "192.168.110.1", mask: "255.255.254.0" } },
      usb: { mode: "wan", lan: { ip: "192.168.201.1", mask: "255.255.255.0" } } };
    const problems = (subnet: string, n = 2) => {
      const plan = planMesh(doc([gw(1), pt(2)], { subnet }), nodes(1, 2), { [ID(n)]: cfg });
      return [plan.ok, unit(plan, n).problems.join()];
    };
    for (const n of [1, 2]) expect(problems("192.168.4.0/24", n)).toEqual([false, expect.stringContaining("Wi-Fi access point's network (192.168.4.1)")]);
    expect(problems("192.168.111.0/24")).toEqual([false, expect.stringContaining("Ethernet network")]);
    expect(problems("192.168.112.0/24")).toEqual([true, ""]);
    expect(problems("192.168.201.0/24")).toEqual([true, ""]); // its USB network is off (an uplink)
  });

  it("a mesh ID over 32 bytes", () => {
    const ok = (ssid: string) => meshDocSchema.safeParse(doc([gw(1)], { ssid })).success;
    expect([ok("a".repeat(32)), ok("א".repeat(16)), ok("א".repeat(17))]).toEqual([true, true, false]);
  });
});
