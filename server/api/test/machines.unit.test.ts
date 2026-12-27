import { describe, expect, it } from "vitest";
import { machineSuffix, nameSlug, segapMachineName } from "@segap/shared";
import { autoApproverPool, hujsonToJson, spliceAutoApprover } from "../src/policy/hujson.js";
import { planMachines, shortName, type Claim, type Machine } from "../src/tailscale/machines.js";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const TAG = "tag:segap-node";

describe("names", () => {
  it("are segap-<device>-<mac4>[-<network>]", () => {
    expect(segapMachineName("GL-MT1300", "7c33")).toBe("segap-gl-mt1300-7c33");
    expect(segapMachineName("GL-MT1300", "7c33", "Home")).toBe("segap-gl-mt1300-7c33-home");
    expect(segapMachineName("Oshri's  S10!", "4f2a", "Kids & Guests")).toBe("segap-oshri-s-s10-4f2a-kids-guests");
    expect(segapMachineName("", "0001", "")).toBe("segap-device-0001");
    const long = segapMachineName("a".repeat(40), "beef", "b".repeat(40));
    expect(long).toBe(`segap-${"a".repeat(20)}-beef-${"b".repeat(20)}`);
    expect(long.length).toBeLessThanOrEqual(63);
  });
  it("take the MAC's last four digits, else the device id's", () => {
    expect(machineSuffix("0E:5E:A1:20:7C:33", "x")).toBe("7c33");
    expect(machineSuffix(null, "5a106ed0-6658-4aea-a0ac-9752bc8f6ddb")).toBe("6ddb");
    expect(machineSuffix("bogus", "11111111-1111-4111-8111-1111111100ab")).toBe("00ab");
    expect(nameSlug("--Home--Net--")).toBe("home-net");
  });
  it("of API devices are their first label", () => {
    expect(shortName("segap-home-2.example.ts.net")).toBe("segap-home-2");
  });
});

const m = (nodeId: string, name: string, x: Partial<Machine> = {}): Machine => ({
  nodeId, name, tags: [TAG], online: true, lastSeen: null, owner: null, advertisedRoutes: [], enabledRoutes: [], ...x,
});
const claim = (nodeId: string, name: string, x: Partial<Claim> = {}): Claim => ({
  nodeId, deviceId: "d1", deviceName: "GL-MT1300", kind: "network", network: "Home", name, ...x,
});

describe("the plan", () => {
  it("renames SegAP machines, never a person's own", () => {
    const p = planMachines(
      [claim("n1", "segap-gl-mt1300-7c33-home"), claim("n2", "segap-gl-mt1300-7c33", { kind: "device", network: null })],
      [m("n1", "segap-home-2"), m("n2", "gl-mt1300", { tags: ["tag:segap-mgmt"] })],
      null, NOW);
    expect(p.renames).toEqual([{ nodeId: "n1", from: "segap-home-2", to: "segap-gl-mt1300-7c33-home" }]);
    expect(p.rows.find((r) => r.nodeId === "n2")).toMatchObject({ tagged: false, status: "ok", expectedName: null });
  });

  it("removes a SegAP machine nobody claims once offline for a day, waits before that, and only shows old personal ones", () => {
    const p = planMachines([], [
      m("old", "segap-home-1", { online: false, lastSeen: ago(30) }),
      m("recent", "segap-home-3", { online: false, lastSeen: ago(2) }),
      m("up", "segap-new", { online: true }),
      m("mine", "segap-dev", { tags: [], owner: "someone@example.org", online: false, lastSeen: ago(900) }),
      m("server", "segap-mgmt", { tags: ["tag:segap-mgmt"] }),
      m("laptop", "laptop", { tags: [], owner: "someone@example.org" }),
    ], null, NOW);
    expect(p.removals).toEqual([{ nodeId: "old", name: "segap-home-1" }]);
    expect(Object.fromEntries(p.rows.map((r) => [r.nodeId, r.status]))).toEqual({ old: "stale", recent: "waiting", up: "waiting", mine: "legacy" });
  });

  it("gives a name to one machine only, the online one, when two claim it", () => {
    const p = planMachines([claim("nOld", "segap-r-0001", { kind: "device" }), claim("nNew", "segap-r-0001", { kind: "device" })],
      [m("nOld", "r-old", { online: false, lastSeen: ago(1) }), m("nNew", "r-new", { online: true })], null, NOW);
    expect(p.renames).toEqual([{ nodeId: "nNew", from: "r-new", to: "segap-r-0001" }]);
  });

  it("waits for a name another machine has, and renames once that one is removed", () => {
    const busy = planMachines([claim("n1", "segap-x-0001-home")],
      [m("n1", "segap-home"), m("n9", "segap-x-0001-home", { online: true })], null, NOW);
    expect(busy.renames).toEqual([]);
    const freed = planMachines([claim("n1", "segap-x-0001-home")],
      [m("n1", "segap-home"), m("n9", "segap-x-0001-home", { online: false, lastSeen: ago(48) })], null, NOW);
    expect(freed.removals.map((r) => r.nodeId)).toEqual(["n9"]);
    expect(freed.renames).toEqual([{ nodeId: "n1", from: "segap-home", to: "segap-x-0001-home" }]);
  });

  it("moves a phone's personal network node to SegAP's key once, and removes it when offline", () => {
    const c = claim("nP", "segap-s10-4f2a-home", { group: "g1", joinsTagged: true });
    const p = planMachines([c], [m("nP", "segap-home", { tags: [], owner: "someone@example.org" })], null, NOW);
    expect(p.migrations).toEqual([{ nodeId: "nP", name: "segap-home", deviceId: "d1", network: "Home", group: "g1" }]);
    expect(p.renames).toEqual([]);
    // an app that doesn't join with keys, or a node that is off: nothing to move
    expect(planMachines([{ ...c, joinsTagged: false }], [m("nP", "segap-home", { tags: [] })], null, NOW).migrations).toEqual([]);
    expect(planMachines([c], [m("nP", "segap-home", { tags: [], online: false })], null, NOW).migrations).toEqual([]);
    // after the move the old one is no longer claimed: removed as soon as it is offline
    const retired = new Set(["nP"]);
    expect(planMachines([], [m("nP", "segap-home", { tags: [], online: true })], null, NOW, undefined, retired).removals).toEqual([]);
    expect(planMachines([], [m("nP", "segap-home", { tags: [], online: false, lastSeen: ago(0.1) })], null, NOW, undefined, retired).removals)
      .toEqual([{ nodeId: "nP", name: "segap-home" }]);
  });

  it("approves the routes a SegAP machine advertises inside the pool, keeping what is approved", () => {
    const p = planMachines([claim("n1", "segap-home")], [m("n1", "segap-home", {
      advertisedRoutes: ["10.192.16.0/24", "192.168.10.0/24", "10.192.17.0/24"], enabledRoutes: ["10.192.17.0/24"],
    })], "10.192.0.0/12", NOW);
    expect(p.approvals).toEqual([{ nodeId: "n1", name: "segap-home", routes: ["10.192.17.0/24", "10.192.16.0/24"] }]);
    expect(p.rows[0]!.unapproved).toEqual(["10.192.16.0/24"]);
    expect(planMachines([claim("n1", "segap-home")], [m("n1", "segap-home", { advertisedRoutes: ["10.192.16.0/24"] })], null, NOW).approvals).toEqual([]);
  });
});

describe("the auto-approver", () => {
  const POOL = "10.192.0.0/12";
  const parse = (t: string) => JSON.parse(hujsonToJson(t)) as Record<string, any>;

  it("is added with autoApprovers and routes when there are none, and the rest stays", () => {
    const text = `{\n\t// mine\n\t"grants": [{"src": ["*"], "dst": ["*"], "ip": ["*"]}],\n}\n`;
    const out = spliceAutoApprover(text, POOL, TAG);
    expect(parse(out).autoApprovers).toEqual({ routes: { [POOL]: [TAG] } });
    expect(parse(out).grants).toHaveLength(1);
    expect(autoApproverPool(out)).toBe(POOL);
    expect(spliceAutoApprover(out, POOL, TAG)).toBe(out);
  });

  it("goes into existing autoApprovers and routes, next to the tailnet's own entries", () => {
    const withRoutes = `{\n  "autoApprovers": {\n    "routes": {\n      "192.168.1.0/24": ["tag:infra"],\n    },\n    "exitNode": ["tag:exit"],\n  },\n}\n`;
    const a = parse(spliceAutoApprover(withRoutes, POOL, TAG)).autoApprovers;
    expect(a).toEqual({ routes: { "192.168.1.0/24": ["tag:infra"], [POOL]: [TAG] }, exitNode: ["tag:exit"] });
    const noRoutes = `{"autoApprovers": {"exitNode": ["tag:exit"]}}`;
    expect(parse(spliceAutoApprover(noRoutes, POOL, TAG)).autoApprovers).toEqual({ routes: { [POOL]: [TAG] }, exitNode: ["tag:exit"] });
    const emptyRoutes = `{"autoApprovers": {"routes": {}}}`;
    expect(parse(spliceAutoApprover(emptyRoutes, POOL, TAG)).autoApprovers.routes).toEqual({ [POOL]: [TAG] });
  });

  it("follows a new pool and goes away when the plan is off", () => {
    const text = spliceAutoApprover(`{\n\t"autoApprovers": {"routes": {"192.168.1.0/24": ["tag:infra"]}},\n}\n`, POOL, TAG);
    const moved = spliceAutoApprover(text, "10.208.0.0/16", TAG);
    expect(parse(moved).autoApprovers.routes).toEqual({ "192.168.1.0/24": ["tag:infra"], "10.208.0.0/16": [TAG] });
    const off = spliceAutoApprover(moved, null, TAG);
    expect(parse(off).autoApprovers.routes).toEqual({ "192.168.1.0/24": ["tag:infra"] });
    expect(autoApproverPool(off)).toBeNull();
    expect(spliceAutoApprover(`{"a": 1}`, null, TAG)).toBe(`{"a": 1}`);
    // what SegAP added on its own goes away whole, and the file is as before
    const plain = `{\n\t"grants": [{"src": ["*"], "dst": ["*"], "ip": ["*"]}],\n}\n`;
    expect(spliceAutoApprover(spliceAutoApprover(plain, POOL, TAG), null, TAG)).toBe(plain);
    const exitOnly = `{"autoApprovers": {"exitNode": ["tag:exit"]}}`;
    expect(parse(spliceAutoApprover(spliceAutoApprover(exitOnly, POOL, TAG), null, TAG)).autoApprovers).toEqual({ exitNode: ["tag:exit"] });
  });
});
