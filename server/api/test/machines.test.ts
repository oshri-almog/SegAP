/*
 * SegAP's Tailscale machines end to end (harness.ts: real database, HTTP and WebSockets, a simulated router, a
 * fake tailnet): the router's own node and its network's node renamed after the router (name + MAC), a stale SegAP
 * machine removed, an old one of a person's account only shown until an admin picks it, routes inside the address
 * plan's pool approved, and the auto-approver following the plan in the tailnet policy file.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { createSession } from "../src/auth.js";
import { hujsonToJson } from "../src/policy/hujson.js";
import type { Machine } from "../src/tailscale/machines.js";
import type { TailscaleService } from "../src/tailscale/service.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

const DAY = 24 * 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const TAG = "tag:segap-node";

const tn = {
  text: `{\n\t"grants": [{"src": ["*"], "dst": ["*"], "ip": ["*"]}],\n}\n`, etag: '"v1"', n: 1,
  machines: [] as Machine[],
  calls: [] as string[],
};
const fakeTs = {
  policyAccess: async () => ({ canRead: true, canWrite: true, canReadDevices: true }),
  readPolicy: async () => ({ text: tn.text, etag: tn.etag }),
  validatePolicy: async () => null,
  writePolicy: async (text: string, etag: string) => {
    if (etag !== tn.etag) throw new Error("stale etag");
    tn.text = text;
    tn.etag = `"v${++tn.n}"`;
    return { etag: tn.etag };
  },
  policyMachines: async () => [],
  segapMachineList: async () => ({ machines: tn.machines.map((m) => ({ ...m })), canAct: true, canWritePolicy: true }),
  rename: async (_a: unknown, nodeId: string, b: { name: string }) => {
    tn.calls.push(`rename ${nodeId} ${b.name}`);
    tn.machines.find((m) => m.nodeId === nodeId)!.name = b.name;
  },
  remove: async (_a: unknown, nodeId: string) => {
    tn.calls.push(`remove ${nodeId}`);
    tn.machines = tn.machines.filter((m) => m.nodeId !== nodeId);
  },
  approveRoutes: async (_a: unknown, nodeId: string, routes: string[]) => {
    tn.calls.push(`routes ${nodeId} ${routes.join(",")}`);
    tn.machines.find((m) => m.nodeId === nodeId)!.enabledRoutes = routes;
  },
};
const tailscale = (): TailscaleService =>
  new Proxy(fakeTs, {
    get: (o, k) => (k in o ? (o as Record<string | symbol, unknown>)[k] : k === "then" ? undefined : async () => undefined),
  }) as unknown as TailscaleService;

let t: TestServer;
let router: SimAgent;
let routerId = "";

beforeAll(async () => {
  t = await startServer("machines", {}, { tailscale });
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  t.cookies["admin"] = ok.sid!;
  const r = await t.api("POST", "/api/v1/users", { username: "op", displayName: "op", role: "operator", password: "long-password-op" });
  t.cookies["op"] = await createSession(t.ctx.db, r.json.user.id, 1, "127.0.0.1", "test");
  const e = await t.api("POST", "/api/v1/enrollments", { name: "Depot router" });
  router = new SimAgent({ server: t.base, name: "Depot router", platform: "openwrt", intervalS: 3600 });
  router.helloHook = (h) => ({ ...h, device: { ...(h["device"] as object), mac: "0E:5E:A1:20:7C:33" } });
  router.telHook = (snap) => ({ ...snap, ts: [{ group: "g2", state: "Running", nodeId: "nGUESTS", hostname: "segap-guests", ip: "100.64.9.2" },
    // the router node (P5b) as segapd reports it: the group "router"
    { group: "router", state: "Running", nodeId: "nROUTER", hostname: "depot-router" }] });
  await router.enroll(e.json.code);
  await router.connect();
  routerId = router.opts.deviceId!;
  // the router connects from its own node (P5b): the machine it connects from
  await t.ctx.db.query("UPDATE devices SET tailnet_node_id = 'nROUTER' WHERE id = $1", [routerId]);
  router.sendTel();
  await waitFor(async () => {
    const q = await t.ctx.db.query("SELECT last_tel ? 'ts' AS ts, mac FROM devices WHERE id = $1", [routerId]);
    return q.rows[0]?.ts && q.rows[0]?.mac ? true : null;
  }, "the router's report and MAC");
  tn.machines = [
    { nodeId: "nROUTER", name: "depot-router", tags: [TAG], online: true, lastSeen: null, owner: null, advertisedRoutes: [], enabledRoutes: [] },
    { nodeId: "nGUESTS", name: "segap-guests-1", tags: [TAG], online: true, lastSeen: null, owner: null, advertisedRoutes: ["10.192.1.0/24"], enabledRoutes: [] },
    { nodeId: "nOLD", name: "segap-guests", tags: [TAG], online: false, lastSeen: ago(2 * DAY), owner: null, advertisedRoutes: [], enabledRoutes: [] },
    { nodeId: "nSOON", name: "segap-home-3", tags: [TAG], online: false, lastSeen: ago(3_600_000), owner: null, advertisedRoutes: [], enabledRoutes: [] },
    { nodeId: "nMINE", name: "segap-dev", tags: [], online: false, lastSeen: ago(40 * DAY), owner: "someone@example.org", advertisedRoutes: [], enabledRoutes: [] },
    { nodeId: "nLAPTOP", name: "laptop", tags: [], online: true, lastSeen: null, owner: "someone@example.org", advertisedRoutes: [], enabledRoutes: [] },
  ];
});

afterAll(async () => {
  router?.close();
  await t?.close();
});

describe("SegAP's machines", () => {
  it("shows each machine with the name it should have, for admins only", async () => {
    expect((await t.api("GET", "/api/v1/tailscale/segap-machines", undefined, "op")).status).toBe(403);
    const v = (await t.api("GET", "/api/v1/tailscale/segap-machines")).json;
    const by = Object.fromEntries((v.rows as any[]).map((r) => [r.nodeId, r]));
    expect(by.nROUTER).toMatchObject({ status: "rename", expectedName: "segap-depot-router-7c33", kind: "device" });
    expect(by.nGUESTS).toMatchObject({ status: "rename", expectedName: "segap-depot-router-7c33-guests", network: "Guests" });
    expect(by.nOLD.status).toBe("stale");
    expect(by.nSOON.status).toBe("waiting");
    expect(by.nMINE.status).toBe("legacy");
    expect(by.nLAPTOP).toBeUndefined();
    expect(v).toMatchObject({ available: true, pool: null, autoApprover: null });
  });

  it("renames, removes the stale one, and leaves a person's machine until an admin picks it", async () => {
    tn.calls = [];
    const r = (await t.api("POST", "/api/v1/tailscale/segap-machines/tidy", {})).json;
    expect(tn.calls).toEqual(["remove nOLD", "rename nROUTER segap-depot-router-7c33", "rename nGUESTS segap-depot-router-7c33-guests"]);
    expect(r.result).toMatchObject({ removed: ["segap-guests"], approved: [], autoApprover: "unchanged", errors: [] });
    expect(r.view.rows.find((x: any) => x.nodeId === "nMINE").status).toBe("legacy");
    const picked = (await t.api("POST", "/api/v1/tailscale/segap-machines/tidy", { removeLegacy: ["nMINE"] })).json;
    expect(picked.result.removed).toEqual(["segap-dev"]);
    const audit = await t.api("GET", "/api/v1/audit?limit=20");
    expect((audit.json.entries as any[]).some((e) => e.action === "tailscale.segap.tidy")).toBe(true);
  });

  it("moves a phone's personal network node to SegAP's key, then removes the old machine", async () => {
    const e = await t.api("POST", "/api/v1/enrollments", { name: "Field phone" });
    const phone = new SimAgent({ server: t.base, name: "Field phone", intervalS: 3600 });
    phone.helloHook = (h) => ({ ...h, device: { ...(h["device"] as object), mac: "0e:5e:a1:00:4f:2a" }, caps: [...(h["caps"] as string[]), "tailscale-nodes"] });
    phone.phoneTsNodes = true;
    phone.tsState = { g1: "Running" };
    phone.telHook = (snap) => ({ ...snap, ts: [{ group: "g1", state: "Running", nodeId: "nPHONEHOME", hostname: "segap-home" }] });
    await phone.enroll(e.json.code);
    await phone.connect();
    try {
      phone.sendTel();
      await waitFor(async () => {
        const q = await t.ctx.db.query("SELECT last_tel ? 'ts' AS ts FROM devices WHERE id = $1", [phone.opts.deviceId]);
        return q.rows[0]?.ts ? true : null;
      }, "the phone's report");
      tn.machines.push({ nodeId: "nPHONEHOME", name: "segap-home", tags: [], online: true, lastSeen: null, owner: "someone@example.org", advertisedRoutes: [], enabledRoutes: [] });
      const r = (await t.api("POST", "/api/v1/tailscale/segap-machines/tidy", {})).json;
      expect(r.result.migrated).toEqual(["segap-home"]);
      expect(phone.tsLogouts).toEqual(["g1"]);
      // the phone came back tagged under a new node: the old one is offline now, and goes
      phone.telHook = (snap) => ({ ...snap, ts: [{ group: "g1", state: "Running", nodeId: "nPHONEHOME2", hostname: "segap-field-phone-4f2a-home" }] });
      phone.sendTel();
      await waitFor(async () => {
        const q = await t.ctx.db.query("SELECT last_tel->'ts'->0->>'nodeId' AS n FROM devices WHERE id = $1", [phone.opts.deviceId]);
        return q.rows[0]?.n === "nPHONEHOME2" ? true : null;
      }, "the phone's new node");
      tn.machines.find((x) => x.nodeId === "nPHONEHOME")!.online = false;
      tn.machines.push({ nodeId: "nPHONEHOME2", name: "segap-field-phone-4f2a-home", tags: [TAG], online: true, lastSeen: null, owner: null, advertisedRoutes: [], enabledRoutes: [] });
      const r2 = (await t.api("POST", "/api/v1/tailscale/segap-machines/tidy", {})).json;
      expect(r2.result.removed).toEqual(["segap-home"]);
      expect(r2.result.migrated).toEqual([]);
      expect((await t.ctx.db.query("SELECT count(*)::int AS n FROM tailscale_retired_machines")).rows[0].n).toBe(0);
    } finally {
      phone.close();
    }
  });

  it("approves routes in the address plan's pool and keeps the auto-approver with the plan", async () => {
    await t.api("PUT", "/api/v1/addressing", { enabled: true, pool: "10.192.0.0/12" });
    // the plan's change runs a round by itself; run one more to be sure it settled
    await waitFor(async () => (JSON.parse(hujsonToJson(tn.text)).autoApprovers ? true : null), "the auto-approver");
    const r = (await t.api("POST", "/api/v1/tailscale/segap-machines/tidy", {})).json;
    expect(JSON.parse(hujsonToJson(tn.text)).autoApprovers).toEqual({ routes: { "10.192.0.0/12": [TAG] } });
    expect(tn.machines.find((m) => m.nodeId === "nGUESTS")!.enabledRoutes).toEqual(["10.192.1.0/24"]);
    expect(r.view).toMatchObject({ pool: "10.192.0.0/12", autoApprover: "10.192.0.0/12" });
    // the plan off: the auto-approver goes
    const off = await t.api("PUT", "/api/v1/addressing", { enabled: false, pool: "10.192.0.0/12" });
    expect(off.status, JSON.stringify(off.json)).toBe(200);
    const after = (await t.api("POST", "/api/v1/tailscale/segap-machines/tidy", {})).json;
    expect(after.result.errors, JSON.stringify(after)).toEqual([]);
    await waitFor(async () => (JSON.parse(hujsonToJson(tn.text)).autoApprovers === undefined ? true : null), "the auto-approver removed");
    expect(JSON.parse(hujsonToJson(tn.text)).grants).toHaveLength(1);
  });
});
