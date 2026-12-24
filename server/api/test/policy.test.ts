/*
 * The access policy end to end (harness.ts: real database, HTTP and WebSockets, simulated phones and a router, a
 * fake tailnet policy file): saving with conflicts, checking, applying (shares pushed to the devices that enforce
 * them, waiting for one offline, left out for one that can't), an admin's device edit keeping the share, the
 * tailnet block written in place (validated, a concurrent edit read again, rolled back, removed), roles, and
 * who-reaches-what.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { createSession } from "../src/auth.js";
import { MARK_BEGIN, findBlock, hujsonToJson } from "../src/policy/hujson.js";
import type { TailscaleService } from "../src/tailscale/service.js";
import { TsApiError } from "../src/tailscale/tsapi.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

const OWN_POLICY = `{\n\t// the tailnet's own policy\n\t"groups": {"group:family": ["alice@example.org"]},\n\t"tagOwners": {"tag:printer": ["autogroup:admin"]},\n\t"grants": [\n\t\t{"src": ["*"], "dst": ["*"], "ip": ["*"]}, // everyone\n\t],\n}\n`;

/** The fake tailnet: its policy file, ETag, and switches for the test. */
const tn = { text: OWN_POLICY, etag: '"v1"', n: 1, canWrite: true, refuse: null as string | null, raceOnce: false, writes: 0 };
const fakeTs = {
  policyAccess: async () => ({ canRead: true, canWrite: tn.canWrite, canReadDevices: true }),
  readPolicy: async () => ({ text: tn.text, etag: tn.etag }),
  validatePolicy: async (_text: string) => tn.refuse,
  writePolicy: async (text: string, etag: string) => {
    if (tn.raceOnce) {
      // someone edits the policy file between SegAP's read and its write
      tn.raceOnce = false;
      tn.text = tn.text.replace("// the tailnet's own policy", "// the tailnet's own policy (edited)");
      tn.etag = `"v${++tn.n}"`;
    }
    if (etag !== tn.etag) throw new TsApiError(412, "precondition failed", null);
    tn.text = text;
    tn.etag = `"v${++tn.n}"`;
    tn.writes += 1;
    return { etag: tn.etag };
  },
  policyMachines: async () => [
    { name: "office-printer", ips: ["100.90.0.5"], tags: ["tag:printer"], owner: null },
    { name: "alice-laptop", ips: ["100.90.0.6"], tags: [], owner: "alice@example.org" },
  ],
};
const tailscale = (): TailscaleService =>
  new Proxy(fakeTs, {
    get: (o, k) => (k in o ? (o as Record<string | symbol, unknown>)[k] : k === "then" ? undefined : async () => undefined),
  }) as unknown as TailscaleService;

let t: TestServer;
let phone: SimAgent;
let router: SimAgent;
let old: SimAgent;
const ids = { phone: "", router: "", old: "" };
const withAcl = (h: Record<string, unknown>) => ({ ...h, caps: [...(h["caps"] as string[]), "acl"] });

async function enroll(name: string, platform?: "openwrt", acl = true): Promise<SimAgent> {
  const e = await t.api("POST", "/api/v1/enrollments", { name });
  expect(e.status).toBe(200);
  const s = new SimAgent({ server: t.base, name, intervalS: 3600, ...(platform ? { platform } : {}) });
  if (acl) s.helloHook = withAcl;
  await s.enroll(e.json.code);
  await s.connect();
  return s;
}

const cfgOf = (s: SimAgent) => (s as unknown as { config: Record<string, any> }).config;

beforeAll(async () => {
  t = await startServer("policy", {}, { tailscale });
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  t.cookies["admin"] = ok.sid!;
  for (const [u, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    const r = await t.api("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` });
    t.cookies[u] = await createSession(t.ctx.db, r.json.user.id, 1, "127.0.0.1", "test");
  }
  phone = await enroll("Field phone");
  router = await enroll("Depot router", "openwrt");
  old = await enroll("Old phone", undefined, false);
  ids.phone = phone.opts.deviceId!;
  ids.router = router.opts.deviceId!;
  ids.old = old.opts.deviceId!;
  // the server has each device's configuration
  await waitFor(async () => {
    const r = await t.ctx.db.query("SELECT count(DISTINCT device_id)::int AS n FROM device_configs");
    return r.rows[0].n === 3 ? true : null;
  }, "configs");
});

afterAll(async () => {
  for (const s of [phone, router, old]) s?.close();
  await t?.close();
});

const POLICY = {
  rules: [
    { id: "guests-print", name: "Guests may print", action: "allow", src: ["network:Guests"], dst: ["tag:printer"], ports: ["tcp:631"] },
    { id: "family-guests", name: "Family reaches the depot's guests", action: "allow", src: ["group:family"], dst: ["network:Guests"], ports: ["tcp:22"] },
    { id: "no-home-out", name: "Home stays home", action: "deny", src: ["network:Home"], dst: ["internet"], ports: ["*"] },
  ],
  sets: {},
  tailnet: { manage: true },
};

describe("saving", () => {
  it("is for admins, numbers revisions and refuses a stale base", async () => {
    expect((await t.api("PUT", "/api/v1/policy", { policy: POLICY, baseRev: null }, "op")).status).toBe(403);
    const first = await t.api("PUT", "/api/v1/policy", { policy: POLICY, baseRev: null, comment: "first" });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ rev: 1, appliedRev: null, comment: "first", savedBy: "root" });
    const stale = await t.api("PUT", "/api/v1/policy", { policy: POLICY, baseRev: null });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatchObject({ code: "conflict", details: { rev: 1 } });
    const view = await t.api("GET", "/api/v1/policy", undefined, "view");
    expect(view.json.policy.rules).toHaveLength(3);
    expect(view.json.tailnet).toMatchObject({ canRead: true, canWrite: true });
    expect((await t.api("PUT", "/api/v1/policy", { policy: { ...POLICY, rules: [{ id: "x", action: "maybe", src: ["internet"], dst: ["internet"] }] }, baseRev: 1 })).status).toBe(400);
  });
});

describe("checking", () => {
  it("shows each device's share, who enforces it, and the tailnet block, validated", async () => {
    const r = await t.api("POST", "/api/v1/policy/check", { policy: POLICY }, "op");
    expect(r.status).toBe(200);
    expect(r.json.problems).toEqual([]);
    const by = Object.fromEntries((r.json.devices as any[]).map((d) => [d.name, d]));
    expect(by["Field phone"]).toMatchObject({ enforcement: "yes", changed: true });
    expect(by["Old phone"]).toMatchObject({ enforcement: "no-cap" });
    expect(by["Depot router"].share.rules[0]).toMatchObject({ id: "guests-print#1", src: [{ group: "g2" }], dst: [{ tailnet: "100.90.0.5/32" }], proto: "tcp", ports: ["631"] });
    // family → the router's shared Guests: in through the tailnet
    expect(by["Depot router"].share.rules).toContainEqual(expect.objectContaining({ id: "family-guests#1", src: [{ tailnet: "100.90.0.6/32" }], dst: [{ group: "g2" }] }));
    expect(r.json.tailnet).toMatchObject({ managed: true, error: null, current: null });
    expect(r.json.tailnet.grants).toContainEqual({ src: ["group:family"], dst: ["192.168.45.0/24"], ip: ["tcp:22"] });
    expect(r.json.tailnet.block).toContain(MARK_BEGIN);
    expect(r.json.warnings.some((w: any) => w.message.includes("Old phone doesn't enforce"))).toBe(true);
    // a policy Tailscale would refuse is reported before anything is applied
    tn.refuse = "line 3: unknown group";
    const bad = await t.api("POST", "/api/v1/policy/check", { policy: POLICY }, "op");
    expect(bad.json.tailnet.error).toContain("unknown group");
    tn.refuse = null;
  });

  it("names the problems of a broken policy", async () => {
    const r = await t.api("POST", "/api/v1/policy/check", { policy: { ...POLICY, rules: [{ id: "x", action: "allow", src: ["set:none"], dst: ["internet"], ports: ["tcp:0"] }] } }, "op");
    expect(r.json.problems.map((p: any) => p.path)).toEqual(["rules[0].src[0]", "rules[0].ports[0]"]);
    expect(r.json.devices).toEqual([]);
  });
});

describe("applying", () => {
  it("pushes the shares, waits for an offline device, skips one that can't, and writes the tailnet block", async () => {
    old.close();
    await waitFor(async () => !(await t.api("GET", `/api/v1/devices/${ids.old}`, undefined, "view")).json.online || null, "old phone offline");
    phone.close();
    await waitFor(async () => !(await t.api("GET", `/api/v1/devices/${ids.phone}`, undefined, "view")).json.online || null, "phone offline");
    expect((await t.api("POST", "/api/v1/policy/apply", { rev: 1 }, "op")).status).toBe(403);
    const r = await t.api("POST", "/api/v1/policy/apply", { rev: 1 });
    expect(r.status).toBe(200);
    const by = Object.fromEntries((r.json.devices as any[]).map((d) => [d.name, d.result]));
    expect(by).toEqual({ "Depot router": "pushed", "Field phone": "pending", "Old phone": "skipped" });
    expect(r.json.tailnet).toEqual({ result: "written", message: null });
    // the router has its share in its configuration, and the server stored that revision
    expect(cfgOf(router)["acl"].rules.length).toBeGreaterThan(0);
    const share = await t.api("GET", `/api/v1/devices/${ids.router}/acl`, undefined, "view");
    expect(share.json).toMatchObject({ capable: true, pushError: null });
    expect(share.json.pushedRev).toBe(cfgOf(router)["acl"].rev);
    const hist = await t.api("GET", `/api/v1/devices/${ids.router}/config/history`, undefined, "view");
    expect(hist.json.revisions[0].summary).toContain("access policy share");
    // the device reports what it applied (telemetry `acl`), and the server keeps it
    const rev = cfgOf(router)["acl"].rev;
    router.telHook = (snap) => ({ ...snap, acl: { rev, rules: 2, applied: true, skipped: ["x#1: no lease yet"], error: "" } });
    router.sendTel();
    const reported = await waitFor(async () => {
      const a = (await t.api("GET", `/api/v1/devices/${ids.router}/acl`, undefined, "view")).json;
      return a.status ? a : null;
    }, "the router's acl report");
    expect(reported.status).toMatchObject({ rev, rules: 2, applied: true, skipped: ["x#1: no lease yet"] });
    expect(reported.statusAt).not.toBeNull();
    router.telHook = null;
    // the tailnet block went into the grants list; the tailnet's own policy is as it was
    expect(tn.text).toContain(`\t\t${MARK_BEGIN} rev 1`);
    expect(tn.text.replace(findBlock(tn.text)!.text + "\n", "")).toBe(OWN_POLICY);
    expect(JSON.parse(hujsonToJson(tn.text)).grants).toContainEqual({ src: ["group:family"], dst: ["192.168.45.0/24"], ip: ["tcp:22"] });
    const view = await t.api("GET", "/api/v1/policy", undefined, "view");
    expect(view.json).toMatchObject({ appliedRev: 1, tailnet: { writtenRev: 1, lastError: null, canRollback: true } });
  });

  it("delivers the share to a device when it connects again", async () => {
    phone = new SimAgent({ server: t.base, name: "Field phone", intervalS: 3600, deviceId: ids.phone, token: phone.opts.token! });
    phone.helloHook = withAcl;
    await phone.connect();
    await waitFor(() => (cfgOf(phone)["acl"]?.rules?.length ? true : null), "the phone's share");
    expect(cfgOf(phone)["acl"].rules[0]).toMatchObject({ action: "allow", src: [{ group: "g2" }] });
  });

  it("keeps the share when an admin edits a device's configuration", async () => {
    const cur = await t.api("GET", `/api/v1/devices/${ids.router}/config`, undefined, "admin");
    const edited = { ...cur.json.config, ssid: "DepotNet2" };
    delete edited.acl;
    const put = await t.api("PUT", `/api/v1/devices/${ids.router}/config`, { config: edited, baseRev: cur.json.rev });
    expect(put.status).toBe(200);
    expect(cfgOf(router)["ssid"]).toBe("DepotNet2");
    expect(cfgOf(router)["acl"].rules.length).toBeGreaterThan(0);
  });

  it("reads the policy file again when it changed during the write, and reports a refusal", async () => {
    const next = { ...POLICY, rules: [POLICY.rules[1]!] };
    const saved = await t.api("PUT", "/api/v1/policy", { policy: next, baseRev: 1 });
    tn.raceOnce = true;
    const r = await t.api("POST", "/api/v1/policy/apply", { rev: saved.json.rev });
    expect(r.json.tailnet).toEqual({ result: "written", message: null });
    expect(tn.text).toContain("(edited)");
    expect(tn.text).toContain(`${MARK_BEGIN} rev 2`);
    tn.refuse = "a test failed";
    const again = await t.api("PUT", "/api/v1/policy", { policy: { ...next, rules: [{ ...next.rules[0]!, ports: ["tcp:2222"] }] }, baseRev: 2 });
    const refused = await t.api("POST", "/api/v1/policy/apply", { rev: again.json.rev });
    expect(refused.json.tailnet.result).toBe("failed");
    expect(refused.json.tailnet.message).toContain("a test failed");
    expect(tn.text).toContain(`${MARK_BEGIN} rev 2`);
    tn.refuse = null;
  });

  it("puts the previous tailnet block back, and removes the block when the policy stops managing the tailnet", async () => {
    const back = await t.api("POST", "/api/v1/policy/tailnet/rollback", {});
    expect(back.json).toEqual({ result: "written", message: null });
    expect(tn.text).toContain(`${MARK_BEGIN} rev 1`);
    expect(tn.text).toContain("(edited)");
    // once: a second rollback would swap the block back
    const twice = await t.api("POST", "/api/v1/policy/tailnet/rollback", {});
    expect(twice.status).toBe(409);
    const cur = await t.api("GET", "/api/v1/policy", undefined, "view");
    expect(cur.json.tailnet.canRollback).toBe(false);
    const off = await t.api("PUT", "/api/v1/policy", { policy: { ...POLICY, tailnet: { manage: false } }, baseRev: cur.json.rev });
    const r = await t.api("POST", "/api/v1/policy/apply", { rev: off.json.rev });
    expect(r.json.tailnet.result).toBe("written");
    expect(tn.text).not.toContain(MARK_BEGIN);
    expect(JSON.parse(hujsonToJson(tn.text)).grants).toHaveLength(1);
  });

  it("writes nothing with a credential that can't change the policy file", async () => {
    tn.canWrite = false;
    const writes = tn.writes;
    const cur = await t.api("GET", "/api/v1/policy", undefined, "view");
    const on = await t.api("PUT", "/api/v1/policy", { policy: POLICY, baseRev: cur.json.rev });
    const r = await t.api("POST", "/api/v1/policy/apply", { rev: on.json.rev });
    expect(r.json.tailnet.result).toBe("skipped");
    expect(r.json.tailnet.message).toContain("Policy File");
    expect(tn.writes).toBe(writes);
    tn.canWrite = true;
  });
});

describe("history and tests", () => {
  it("lists the revisions with the applied one, and rolls back to an older one", async () => {
    const h = await t.api("GET", "/api/v1/policy/revisions", undefined, "view");
    expect(h.json.revisions[0].applied).toBe(true);
    const n = h.json.revisions.length;
    const rb = await t.api("POST", "/api/v1/policy/rollback", { rev: 2 });
    expect(rb.json.rev).toBe(n + 1);
    expect(rb.json.policy.rules).toHaveLength(1);
    expect(rb.json.comment).toBe("back to rev 2");
    const audit = await t.api("GET", "/api/v1/audit?limit=50");
    const actions = (audit.json.entries as any[]).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["policy.save", "policy.apply", "policy.tailnet.write"]));
  });

  it("answers who reaches what", async () => {
    expect((await t.api("POST", "/api/v1/policy/test", { src: "network:Home", dst: "internet", port: "tcp:8000-8100" }, "view")).status).toBe(400);
    const r = await t.api("POST", "/api/v1/policy/test", { policy: POLICY, src: "network:Home", dst: "internet", port: "tcp:443" }, "view");
    expect(r.json).toMatchObject({ decision: "deny", rule: { id: "no-home-out" } });
    expect(r.json.enforcedBy).toEqual(expect.arrayContaining(["Depot router", "Field phone"]));
    const s = await t.api("POST", "/api/v1/policy/test", { policy: POLICY, src: `network:${ids.router}/g1`, dst: `network:${ids.router}/g2`, port: "tcp:22" }, "view");
    expect(s.json.decision).toBe("settings");
    const targets = await t.api("GET", "/api/v1/policy/targets", undefined, "view");
    const values = (targets.json.targets as any[]).map((x) => x.value);
    expect(values).toEqual(expect.arrayContaining(["network:Home", "network:Guests", "tag:printer", "group:family", "user:alice@example.org", `segap:${ids.router}`, "board:0E5EA100DD60"]));
  });
});
