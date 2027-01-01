/*
 * The address plan end to end (harness.ts: real database, HTTP and WebSockets, simulated phones and a router):
 * off by default; turning it on gives each device a block and renumbers every connected device (a phone's hotspot
 * restarted, the key only for devices that keep it), an offline device renumbered when it connects, an admin's edit
 * keeping the block, the fleet's view of overlaps, a new pool, and the access policy applied again afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { createSession } from "../src/auth.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

let t: TestServer;
let phone: SimAgent;
let router: SimAgent;
let old: SimAgent;
const ids = { phone: "", router: "", old: "" };
const withCaps = (...caps: string[]) => (h: Record<string, unknown>) => ({ ...h, caps: [...(h["caps"] as string[]), ...caps] });
const cfgOf = (s: SimAgent) => (s as unknown as { config: Record<string, any> }).config;
const gateways = (s: SimAgent) => (cfgOf(s)["groups"] as any[]).map((g) => g.gateway);

async function enroll(name: string, platform: "openwrt" | undefined, caps: string[]): Promise<SimAgent> {
  const e = await t.api("POST", "/api/v1/enrollments", { name });
  const s = new SimAgent({ server: t.base, name, intervalS: 3600, ...(platform ? { platform } : {}) });
  if (caps.length) s.helloHook = withCaps(...caps);
  await s.enroll(e.json.code);
  await s.connect();
  return s;
}

beforeAll(async () => {
  t = await startServer("addressing");
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  t.cookies["admin"] = ok.sid!;
  const r = await t.api("POST", "/api/v1/users", { username: "view", displayName: "view", role: "viewer", password: "long-password-view" });
  t.cookies["view"] = await createSession(t.ctx.db, r.json.user.id, 1, "127.0.0.1", "test");
  phone = await enroll("Field phone", undefined, ["addressing", "acl"]);
  router = await enroll("Depot router", "openwrt", ["addressing", "acl"]);
  old = await enroll("Old phone", undefined, []);
  ids.phone = phone.opts.deviceId!;
  ids.router = router.opts.deviceId!;
  ids.old = old.opts.deviceId!;
  await waitFor(async () => {
    const q = await t.ctx.db.query("SELECT count(DISTINCT device_id)::int AS n FROM device_configs");
    return q.rows[0].n === 3 ? true : null;
  }, "configs");
});

afterAll(async () => {
  for (const s of [phone, router, old]) s?.close();
  await t?.close();
});

describe("the address plan", () => {
  it("is off by default and shows the overlaps between devices", async () => {
    const v = await t.api("GET", "/api/v1/addressing", undefined, "view");
    expect(v.json.settings).toEqual({ enabled: false, pool: "10.192.0.0/12", blockPrefix: 21 });
    // every simulated device starts from the same subnets: each network overlaps the others'
    expect(v.json.issues).toBe(6);
    const home = v.json.devices.find((d: any) => d.name === "Field phone").networks[0];
    expect(home.issues.some((m: string) => m.includes("overlaps Home on Depot router"))).toBe(true);
    expect((await t.api("PUT", "/api/v1/addressing", { enabled: true, pool: "10.192.0.0/12" }, "view")).status).toBe(403);
  });

  it("renumbers every connected device when turned on, and waits for one offline", async () => {
    old.close();
    await waitFor(async () => !(await t.api("GET", `/api/v1/devices/${ids.old}`, undefined, "view")).json.online || null, "old phone offline");
    const r = await t.api("PUT", "/api/v1/addressing", { enabled: true, pool: "10.192.0.0/12" });
    expect(r.status).toBe(200);
    const by = Object.fromEntries((r.json.result.devices as any[]).map((d) => [d.name, d]));
    expect(by["Depot router"].result).toBe("renumbered");
    expect(by["Field phone"]).toMatchObject({ result: "renumbered", message: "the hotspot restarted with the new subnets" });
    expect(by["Old phone"].result, JSON.stringify(by["Old phone"])).toBe("pending");
    const blocks = Object.fromEntries((r.json.view.devices as any[]).map((d) => [d.name, d.block]));
    expect(new Set(Object.values(blocks)).size).toBe(3);
    // the devices have their networks inside their blocks, gateway .1, DHCP .100-.200
    const pb = blocks["Field phone"] as string;
    const first = pb.replace(/\.0\/21$/, ".1");
    expect(gateways(phone)[0]).toBe(first);
    expect(cfgOf(phone)["groups"][0]).toMatchObject({ prefix: 24, dhcpStart: first.replace(/\.1$/, ".100"), dhcpEnd: first.replace(/\.1$/, ".200") });
    expect(cfgOf(phone)["addressing"]).toEqual({ managed: true, block: pb, prefix: 24 });
    expect(cfgOf(router)["addressing"].block).toBe(blocks["Depot router"]);
    // the networks of the two connected devices no longer overlap each other
    const view = r.json.view;
    expect(view.devices.filter((d: any) => d.name !== "Old phone").every((d: any) => d.networks.every((n: any) => n.issues.length === 0))).toBe(true);
    const hist = await t.api("GET", `/api/v1/devices/${ids.phone}/config/history`, undefined, "view");
    expect(hist.json.revisions[0].comment).toMatch(/^address plan: Home 192\.168\.44\.0\/24 → 10\.192\./);
  });

  it("renumbers a device that was offline when it connects, without the key it wouldn't keep", async () => {
    old = new SimAgent({ server: t.base, name: "Old phone", intervalS: 3600, deviceId: ids.old, token: old.opts.token! });
    await old.connect();
    await waitFor(() => (gateways(old)[0]?.startsWith("10.192.") ? true : null), "the old phone renumbered");
    expect(cfgOf(old)["addressing"]).toBeUndefined();
    // the phone has it a moment before the server has stored it
    await waitFor(async () => (await t.api("GET", "/api/v1/addressing", undefined, "view")).json.issues === 0, "no issues left");
    // connecting again changes nothing
    const before = (await t.api("GET", `/api/v1/devices/${ids.old}/config/history`, undefined, "view")).json.revisions.length;
    const again = await t.api("POST", "/api/v1/addressing/renumber", { deviceId: ids.old });
    expect(again.json.result.devices[0].result).toBe("unchanged");
    expect((await t.api("GET", `/api/v1/devices/${ids.old}/config/history`, undefined, "view")).json.revisions.length).toBe(before);
  });

  it("keeps the block when an admin edits a device's configuration", async () => {
    const cur = await t.api("GET", `/api/v1/devices/${ids.router}/config`, undefined, "admin");
    const edited = { ...cur.json.config, ssid: "DepotNet3" };
    delete edited.addressing;
    expect((await t.api("PUT", `/api/v1/devices/${ids.router}/config`, { config: edited, baseRev: cur.json.rev })).status).toBe(200);
    expect(cfgOf(router)["addressing"].managed).toBe(true);
    expect(cfgOf(router)["ssid"]).toBe("DepotNet3");
  });

  it("applies the access policy again after renumbering", async () => {
    const saved = await t.api("PUT", "/api/v1/policy", {
      policy: { rules: [{ id: "home-out", action: "deny", src: ["network:Home"], dst: ["internet"], ports: ["*"] }], sets: {}, tailnet: { manage: false } },
      baseRev: null,
    });
    expect((await t.api("POST", "/api/v1/policy/apply", { rev: saved.json.rev, tailnet: false })).status).toBe(200);
    // a new pool: new blocks, everything renumbered, the policy applied again
    const r = await t.api("PUT", "/api/v1/addressing", { enabled: true, pool: "10.208.0.0/16" });
    expect(r.json.result.policyReapplied).toBe(true);
    expect(gateways(router).every((g: string) => g.startsWith("10.208."))).toBe(true);
    const audit = await t.api("GET", "/api/v1/audit?limit=100");
    const actions = (audit.json.entries as any[]).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["addressing.update", "addressing.renumber", "policy.apply"]));
  });

  it("refuses a pool that isn't one", async () => {
    expect((await t.api("PUT", "/api/v1/addressing", { enabled: true, pool: "10.192.0.0/30" })).status).toBe(400);
    expect((await t.api("PUT", "/api/v1/addressing", { enabled: true, pool: "banana" })).status).toBe(400);
  });
});
