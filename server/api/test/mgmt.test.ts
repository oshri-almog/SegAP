/*
 * Signed management of HaLowRouter 1.9 units end to end (harness.ts: real database, HTTP and WebSockets; the agent
 * simulator with 1.9 boards, hlr19.ts): what the units report, pairing only through an admin-approved phone, signed
 * reads and partial pushes, guard acknowledgements, commit-confirm with the confirmer (confirmed, reverted by the unit's
 * own timer, confirmed and reverted by an operator), conflicts, the unit's own check, refused signatures, parent pairing
 * over HaLow, a paired unit's address moving only after a signed check, firmware installs that wait for their verify,
 * the destructive actions, unpairing, and a phone that cannot relay signed calls.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SECRET_MASK, type NodeSummary } from "@segap/shared";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { createSession } from "../src/auth.js";
import { getNodeRow } from "../src/services/nodes.js";
import { nodeAuth } from "../src/services/configs.js";
import { forgetNonces, resetCandidateFailures } from "../src/services/mgmt.js";
import { RemotePoller } from "../src/services/poller.js";
import { onBoardEvent } from "../src/services/usbprep.js";
import { startServer, sleep, waitFor, type TestServer } from "./harness.js";

let t: TestServer;
let sim: SimAgent;
let apId = "";
let staId = "";
let deviceId = "";
const USB = "0E5EA100DD60";

/** The simulated boards' saved configs. */
const boards = () => (sim as unknown as { boardConfigs: Record<string, any> }).boardConfigs;
const node = async (id: string) => (await t.api("GET", `/api/v1/nodes/${id}`, undefined, "view")).json.node as NodeSummary;
const auditOf = async (id: string) =>
  (await t.api("GET", `/api/v1/audit?targetType=node&targetId=${id}`)).json.entries as { action: string; summary: string; details: any; user: unknown }[];
/** Moves the pending changes on until [done] holds (the confirmer, as the server's background loop would). */
const confirmUntil = async <T>(done: () => Promise<T | null | false | undefined>, what: string, ms = 20_000) =>
  waitFor(async () => {
    await t.ctx.confirmer!.tick();
    return done();
  }, what, ms);

beforeAll(async () => {
  t = await startServer("mgmt");
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  t.cookies["admin"] = ok.sid!;
  for (const [u, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    const r = await t.api("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` });
    t.cookies[u] = await createSession(t.ctx.db, r.json.user.id, 1, "127.0.0.1", "test");
  }
  const e = await t.api("POST", "/api/v1/enrollments", { name: "Mgmt phone" });
  // 1.9 boards; their timers run 50 ms per second (a 180 s revert timer is 9 s), restarts take 100 ms
  sim = new SimAgent({ server: t.base, intervalS: 1, fw: "1.9.0", scaleMs: 50, rebootMs: 100, fwInstallMs: 200 });
  await sim.enroll(e.json.code);
  await sim.connect();
  deviceId = sim.opts.deviceId!;
  const nodes = await waitFor(async () => {
    const ns = (await t.api("GET", "/api/v1/nodes", undefined, "view")).json.nodes as NodeSummary[];
    return ns.length === 2 && ns.every((n) => n.online) ? ns : null;
  }, "nodes");
  apId = nodes.find((n) => n.name === "halow-router-dd60")!.id;
  staId = nodes.find((n) => n.name === "halow-router-ddc4")!.id;
});

afterAll(async () => {
  sim?.close();
  await t?.close();
});

describe("what 1.9 units report", () => {
  it("the USB board: signed management, not paired, managed with its login over USB until it is", async () => {
    const ap = await waitFor(async () => {
      const n = await node(apId);
      return n.mgmt.capable ? n : null;
    }, "caps");
    expect(ap.mgmt.caps).toMatchObject({ api: 1, sign: true, enc: true, confirm: true, check: true, rev: true, mask: true, fwVerify: true });
    expect(ap.mgmt.paired).toBe(false);
    expect(ap.manageable).toBe(true);
    expect(ap.manage).toMatchObject({ path: "basic", reason: "unpaired" });
    expect(ap.mgmt.defaultPass).toBe(true);
    expect(ap.factoryMac).toBe("0E:5E:A1:00:DD:60");
  });

  it("the station beyond it: capable (the clients list says so, with its factory MAC), read-only until paired", async () => {
    const sta = await node(staId);
    expect(sta.mgmt.capable).toBe(true);
    expect(sta.manageable).toBe(false);
    expect(sta.manage.reason).toBe("unpaired");
    expect(sta.manage.message).toMatch(/pair/);
    expect(sta.factoryMac).toBe("0E:5E:A1:00:DD:C4");
    // its unsigned admin is refused (remote admin off), in words that say what to do
    const r = await t.api("GET", `/api/v1/nodes/${staId}/config`, undefined, "op");
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("node_unpaired");
  });
});

describe("pairing", () => {
  it("is for admins, and only through a phone an admin approved (never one approved by reaching the unit first)", async () => {
    expect((await t.api("POST", `/api/v1/nodes/${apId}/pair`, {}, "op")).status).toBe(403);
    const r = await t.api("POST", `/api/v1/nodes/${apId}/pair`, {});
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("node_unapproved");
    expect(r.json.error.message).toMatch(/reached the unit first/);
    expect((await auditOf(apId)).find((a) => a.action === "node.mgmt.pair")?.details.ok).toBe(false);
    // an admin approves the phone it was shown: the first-reach approval becomes the admin's
    expect((await t.api("PATCH", `/api/v1/nodes/${apId}`, { approveVia: true, viaDeviceId: deviceId })).status).toBe(200);
    const trust = await t.ctx.db.query("SELECT source FROM node_trust WHERE node_id = $1 AND device_id = $2", [apId, deviceId]);
    expect(trust.rows[0].source).toBe("admin");
  });

  it("pairs the USB board (X25519 over USB with its login), then replaces its factory password, encrypted", async () => {
    const r = await t.api("POST", `/api/v1/nodes/${apId}/pair`, {});
    expect(r.status).toBe(200);
    expect(r.json.method).toBe("basic");
    expect(r.json.kid).toBe(sim.units[USB]!.kid);
    expect(r.json.login).toBe("generated");
    expect(r.json.node.mgmt.paired).toBe(true);
    expect(r.json.node.manage).toMatchObject({ path: "signed", reason: null });
    // the key is stored encrypted, never shown
    const row = (await getNodeRow(t.ctx.db, apId))!;
    expect(row.mgmt_key_enc).toMatch(/^v1:/);
    expect(JSON.stringify(r.json)).not.toContain(sim.units[USB]!.key!.toString("hex"));
    // the new password went out encrypted with the path as AAD, never in clear
    const post = sim.httpCalls.filter((c) => c["path"] === "/api/config" && c["method"] === "POST").at(-1)!;
    const body = JSON.parse(String(post["body"]));
    expect(Object.keys(body)).toEqual(["sys"]);
    expect(body.sys.admin_pass.enc).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(post["auth"]).toBeUndefined();
    expect((post["headers"] as Record<string, string>)["X-HLR-Auth"]).toMatch(/^v1 kid=[0-9a-f]{16} nonce=[0-9a-f]{24} sig=[0-9a-f]{64}$/);
    expect((post["query"] as Record<string, string>)["confirm_s"]).toBe("180");
    // the login change waits for its confirm; the confirmer reads it back and confirms; the server then uses it
    const done = await confirmUntil(async () => ((await node(apId)).mgmt.pending?.state === "confirmed" ? true : null), "login confirmed");
    expect(done).toBe(true);
    const pass = boards()[USB].sys.admin_pass as string;
    expect(pass.length).toBeGreaterThanOrEqual(20);
    expect(nodeAuth(t.ctx.ring, (await getNodeRow(t.ctx.db, apId))!)?.pass).toBe(pass);
    expect(sim.boardLogins[USB]?.pass).toBe(pass);
    const actions = (await auditOf(apId)).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["node.mgmt.pair", "node.login.rotate", "node.config.confirmed"]));
    expect(JSON.stringify(await auditOf(apId))).not.toContain(pass);
  });
});

describe("signed configuration changes", () => {
  let rev = "";

  it("reads the saved configuration signed: no Basic login, the unit's rev kept apart, secrets masked", async () => {
    const before = sim.httpCalls.length;
    const r = await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op");
    expect(r.status).toBe(200);
    expect(r.json.fetchError).toBeUndefined();
    expect(r.json.config.rev).toBeUndefined();
    expect(r.json.config.sys.admin_pass).toBe(SECRET_MASK);
    expect(r.json.config.halow.pass_set).toBe(true);
    rev = r.json.rev;
    const read = sim.httpCalls.slice(before).find((c) => c["path"] === "/api/config")!;
    expect(read["auth"]).toBeUndefined();
    expect(read["query"]).toEqual({ saved: "1" });
    expect(sim.units[USB]!.admitted.at(-1)).toMatchObject({ method: "GET", path: "/api/config", args: [["saved", "1"]] });
  });

  it("refuses a change that hits a guard rule until it is acknowledged", async () => {
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.halow.channel = 44;
    const r = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: edited, baseRev: c.rev }, "op");
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("guard_unacknowledged");
    expect(r.json.error.details.guard.map((g: { rule: string }) => g.rule)).toEqual(["halow-radio"]);
    expect(boards()[USB].halow.channel).toBe(28);
    const audit = (await auditOf(apId)).find((a) => a.action === "node.config.put")!;
    expect(audit.details).toMatchObject({ ok: false, error: { code: "guard_unacknowledged" } });
  });

  it("checks a change without saving: what it sends, the guard, the timer, the unit's own validator", async () => {
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.halow.channel = 44;
    const ok = await t.api("POST", `/api/v1/nodes/${apId}/config/check`, { config: edited, baseRev: c.rev }, "op");
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ ok: true, sends: "partial", sent: ["halow.channel"], changed: ["halow.channel"], confirmS: 180, local: [] });
    expect(ok.json.guard[0].rule).toBe("halow-radio");
    edited.halow.channel = 999;
    const bad = await t.api("POST", `/api/v1/nodes/${apId}/config/check`, { config: edited, baseRev: c.rev }, "op");
    expect(bad.json.ok).toBe(false);
    expect(bad.json.errors).toContain("halow.channel out of range");
    expect(bad.json.local.join(" ")).toMatch(/halow\.channel/);
    expect(boards()[USB].halow.channel).toBe(28);
  });

  it("sends only what changed, with if_rev and a revert timer; the confirmer confirms once the unit shows it", async () => {
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.halow.channel = 44;
    const unitRevBefore = (await getNodeRow(t.ctx.db, apId))!.unit_rev;
    const r = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: edited, baseRev: c.rev, acknowledge: ["halow-radio"], comment: "to 44" }, "op");
    expect(r.status).toBe(200);
    expect(r.json.paths).toEqual(["halow.channel"]);
    expect(r.json.pending).toMatchObject({ kind: "config", confirmS: 180, autoConfirm: true, reboot: true });
    const post = sim.httpCalls.filter((x) => x["path"] === "/api/config" && x["method"] === "POST").at(-1)!;
    expect(JSON.parse(String(post["body"]))).toEqual({ halow: { channel: 44 } });
    expect(post["query"]).toEqual({ confirm_s: "180", if_rev: unitRevBefore });
    // the query is signed in the order sent (keys sorted)
    expect(sim.units[USB]!.admitted.find((a) => a.method === "POST" && a.path === "/api/config" && a.body === post["body"])!.args)
      .toEqual([["confirm_s", "180"], ["if_rev", unitRevBefore]]);
    expect(boards()[USB].halow.channel).toBe(44);
    expect((await node(apId)).mgmt.pending?.state).toMatch(/rebooting|verifying/);
    // another change waits until this one is done
    const blocked = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: edited, acknowledge: ["halow-radio"] }, "op");
    expect(blocked.status).toBe(409);
    expect(blocked.json.error.code).toBe("node_pending_confirm");
    await confirmUntil(async () => ((await node(apId)).mgmt.pending?.state === "confirmed" ? true : null), "confirmed");
    expect(sim.units[USB]!.pending).toBeNull();
    const audit = await auditOf(apId);
    expect(audit.find((a) => a.action === "node.config.put" && a.details.ok)?.details).toMatchObject({ paths: ["halow.channel"], acknowledge: ["halow-radio"] });
    expect(audit.find((a) => a.action === "node.config.confirmed")).toBeTruthy();
    const hist = (await t.api("GET", `/api/v1/nodes/${apId}/config/history`, undefined, "view")).json.revisions;
    expect(hist[0].summary).toContain("halow");
    expect(hist[0].rev).not.toBe(rev);
  });

  it("the unit reverts by itself when nobody confirms in time, and the server records that", async () => {
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.halow.channel = 12;
    const r = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: edited, baseRev: c.rev, acknowledge: ["halow-radio"], confirmS: 60, autoConfirm: false }, "op");
    expect(r.status).toBe(200);
    expect(boards()[USB].halow.channel).toBe(12);
    // verified, but nobody confirms
    await confirmUntil(async () => ((await node(apId)).mgmt.pending?.verified ? true : null), "verified");
    expect((await node(apId)).mgmt.pending?.state).toBe("verifying");
    // the unit's own timer (60 s at 20 ms) runs out: it goes back to 44 and restarts
    await waitFor(() => (boards()[USB].halow.channel === 44 ? true : null), "unit reverted", 10_000);
    const p = await confirmUntil(async () => {
      const n = await node(apId);
      return n.mgmt.pending?.state === "reverted" ? n.mgmt.pending : null;
    }, "reverted recorded");
    expect(p.message).toMatch(/previous configuration/);
    expect((await auditOf(apId)).find((a) => a.action === "node.config.reverted")).toBeTruthy();
    // the stored revision follows the unit
    const now = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    expect(now.config.halow.channel).toBe(44);
  });

  it("an operator confirms or reverts a change waiting for its confirm", async () => {
    let c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    let edited = structuredClone(c.config);
    edited.sys.share_clients = false;
    expect((await t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: edited, baseRev: c.rev, acknowledge: ["sharing"], autoConfirm: false }, "op")).status).toBe(200);
    expect(sim.units[USB]!.pending).not.toBeNull();
    // sys applies live: no restart, nothing to wait for
    await confirmUntil(async () => ((await node(apId)).mgmt.pending?.verified ? true : null), "verified");
    const ok = await t.api("POST", `/api/v1/nodes/${apId}/config/confirm`, {}, "op");
    expect(ok.status).toBe(200);
    expect(ok.json.node.mgmt.pending.state).toBe("confirmed");
    expect(sim.units[USB]!.pending).toBeNull();
    expect(boards()[USB].sys.share_clients).toBe(false);

    c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    edited = structuredClone(c.config);
    edited.sys.share_clients = true;
    expect((await t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: edited, baseRev: c.rev, acknowledge: ["sharing"], autoConfirm: false }, "op")).status).toBe(200);
    expect((await t.api("POST", `/api/v1/nodes/${apId}/config/revert`, {}, "op")).status).toBe(400);
    const back = await t.api("POST", `/api/v1/nodes/${apId}/config/revert`, { confirm: true }, "op");
    expect(back.status).toBe(200);
    expect(back.json.node.mgmt.pending.state).toBe("reverted");
    expect(boards()[USB].sys.share_clients).toBe(false);
    expect((await auditOf(apId)).filter((a) => a.action === "node.config.reverted" && a.user).length).toBe(1);
  });

  it("a guarded change saved for the next restart waits for that restart, then for its confirm", async () => {
    await sleep(1500); // the unit tells its uptime in whole seconds: a change within one of its last start looks restarted
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.halow.max_stas = 6;
    const r = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: edited, baseRev: c.rev, apply: false, acknowledge: ["halow-ap"] }, "op");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ restartPending: true, pending: { state: "rebooting", reboot: true } });
    expect((sim.httpCalls.filter((x) => x["path"] === "/api/config" && x["method"] === "POST").at(-1)!["query"] as Record<string, string>)).toMatchObject({ apply: "0", confirm_s: "180" });
    // nothing restarted yet: it keeps waiting, not "confirmed on the unit"
    for (let i = 0; i < 3; i++) await t.ctx.confirmer!.tick();
    expect((await node(apId)).mgmt.pending?.state).toBe("rebooting");
    expect((await node(apId)).mgmt.restartPending).toBe(true);
    expect((await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "reboot" }, "op")).status).toBe(200);
    await confirmUntil(async () => ((await node(apId)).mgmt.pending?.state === "confirmed" ? true : null), "confirmed after the restart");
    expect(sim.units[USB]!.pending).toBeNull();
    await waitFor(async () => ((await node(apId)).mgmt.restartPending === false ? true : null), "restart seen");
  });

  it("answers 409 config_conflict when the unit's configuration moved behind the server's back", async () => {
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    boards()[USB].halow.ssid = "changed-on-the-unit";
    const edited = structuredClone(c.config);
    edited.sys.ntp = "time.example.org";
    const r = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: edited, baseRev: c.rev }, "op");
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("config_conflict");
    expect(r.json.error.details.rev).not.toBe(c.rev);
    expect(boards()[USB].sys.ntp).not.toBe("time.example.org");
    const now = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    expect(now.rev).toBe(r.json.error.details.rev);
    expect(now.config.halow.ssid).toBe("changed-on-the-unit");
  });

  it("refuses answers the unit did not sign, and requests the relay changed on the way", async () => {
    // a relay that returns no reply headers: the answer could be anyone's
    sim.httpHook = (a) => (a["path"] === "/api/status" ? { status: 200, contentType: "application/json", body: "{}" } : null);
    const r = await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "fwup-status" }, "op");
    sim.httpHook = null;
    // fwup-status goes to /api/fwup, untouched: fine
    expect(r.status).toBe(200);
    sim.httpHook = (a) => (a["path"] === "/api/fwup" ? { status: 200, contentType: "application/json", body: JSON.stringify({ installed: "9.9.9" }) } : null);
    const forged = await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "fwup-status" }, "op");
    sim.httpHook = null;
    expect(forged.status).toBe(502);
    expect(forged.json.error.code).toBe("node_signature");
    // a relay that changes the body: the unit refuses the signature
    const fails = sim.units[USB]!.authFail;
    sim.httpHook = (a) => {
      if (a["path"] === "/api/log/clear") {
        a["body"] = "{\"x\":1}";
        return null;
      }
      return null;
    };
    const tampered = await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "log-clear" }, "op");
    sim.httpHook = null;
    expect(tampered.status).toBe(502);
    expect(tampered.json.error.code).toBe("node_signature");
    expect(sim.units[USB]!.authFail).toBe(fails + 1);
    forgetNonces();
  });
});

describe("actions", () => {
  it("validates each action's arguments and forwards only those", async () => {
    expect((await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "uplink-use", args: { iface: "lte" } }, "op")).status).toBe(400);
    expect((await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "reboot", args: { x: 1 } }, "op")).status).toBe(400);
    const r = await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "uplink-use", args: { iface: "usb" } }, "op");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, active: "usb" });
    expect(sim.httpCalls.at(-1)).toMatchObject({ path: "/api/uplink/use", query: { iface: "usb" } });
    const d = await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "display", args: { cmd: "page 2" } }, "op");
    expect(d.status).toBe(200);
    expect(sim.httpCalls.at(-1)!["body"]).toBe("{\"cmd\":\"page 2\"}");
    const ch = await t.api("GET", `/api/v1/nodes/${apId}/channels?region=EU`, undefined, "view");
    expect(ch.json.source).toBe("unit");
    expect(ch.json.channels.map((x: { ch: number }) => x.ch)).toEqual([1, 3, 5, 7, 9, 2, 6]);
  });

  it("installs firmware that waits for its verify; the confirmer keeps it once it runs", async () => {
    const r = await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "fwup-install", args: { version: "1.9.1", force: true, confirm_s: 60 } }, "op");
    expect(r.status).toBe(200);
    expect(r.json.pending).toMatchObject({ kind: "firmware", fwVersion: "1.9.1", fwBefore: "1.9.0" });
    expect(sim.httpCalls.filter((x) => x["path"] === "/api/fwup/install").at(-1)!["query"]).toEqual({ confirm_s: "60", force: "1", version: "1.9.1" });
    // no change meanwhile
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    expect((await t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: c.config, baseRev: c.rev }, "op")).json.error.code).toBe("node_pending_confirm");
    const p = await confirmUntil(async () => {
      const n = await node(apId);
      return n.mgmt.pending?.kind === "firmware" && n.mgmt.pending.state === "confirmed" ? n.mgmt.pending : null;
    }, "firmware kept");
    expect(p.message).toMatch(/confirmed|kept/);
    expect(sim.units[USB]!.fw).toBe("1.9.1");
    expect(sim.units[USB]!.fwVerify).toBeNull();
  });

  it("follows a forced reinstall of the version it runs until the unit restarted into it, then confirms it", async () => {
    // the version proves nothing here: the unit runs 1.9.1 before and after; a slow download leaves time to get it wrong
    sim.opts.fwInstallMs = 4000;
    try {
      const before = sim.httpCalls.filter((x) => x["path"] === "/api/fwup/confirm").length;
      const r = await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "fwup-install", args: { version: "1.9.1", force: true, confirm_s: 60 } }, "op");
      expect(r.status).toBe(200);
      expect(r.json.pending).toMatchObject({ kind: "firmware", fwVersion: "1.9.1", fwBefore: "1.9.1" });
      // while it downloads: not finished
      await t.ctx.confirmer!.tick();
      expect((await node(apId)).mgmt.pending.state).not.toBe("confirmed");
      const p = await confirmUntil(async () => {
        const n = await node(apId);
        return n.mgmt.pending?.kind === "firmware" && n.mgmt.pending.finishedAt ? n.mgmt.pending : null;
      }, "the reinstall kept", 30_000);
      expect(p.state).toBe("confirmed");
      expect(sim.httpCalls.filter((x) => x["path"] === "/api/fwup/confirm").length).toBe(before + 1);
      expect(sim.units[USB]!.fwVerify).toBeNull();
      expect(sim.units[USB]!.fwNote).toMatch(/^kept 1\.9\.1/);
    } finally {
      sim.opts.fwInstallMs = 500;
    }
  });

  it("records a reinstall whose download failed (the unit keeps running its image)", async () => {
    sim.units[USB]!.failDownloadAt = 41_716;
    const r = await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "fwup-install", args: { version: "1.9.1", force: true, confirm_s: 60 } }, "op");
    expect(r.status).toBe(200);
    const p = await confirmUntil(async () => {
      const n = await node(apId);
      return n.mgmt.pending?.kind === "firmware" && n.mgmt.pending.finishedAt ? n.mgmt.pending : null;
    }, "the failed download recorded");
    expect(p.state).toBe("failed");
    expect(p.message).toMatch(/download incomplete/);
    expect(sim.units[USB]!.fw).toBe("1.9.1");
  });

  it("records a firmware that rolled back by itself", async () => {
    sim.units[USB]!.badFirmware.add("1.9.2");
    const r = await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "fwup-install", args: { version: "1.9.2", force: true } }, "op");
    expect(r.status).toBe(200);
    const p = await confirmUntil(async () => {
      const n = await node(apId);
      return n.mgmt.pending?.kind === "firmware" && n.mgmt.pending.state !== "applied" && n.mgmt.pending.finishedAt ? n.mgmt.pending : null;
    }, "firmware rolled back");
    expect(p.state).toBe("reverted");
    expect(sim.units[USB]!.fw).toBe("1.9.1");
    expect((await auditOf(apId)).find((a) => a.action === "node.fwup.reverted")).toBeTruthy();
  });

  it("factory reset: admins only, the unit's name typed, marked dangerous for the agent", async () => {
    expect((await t.api("POST", `/api/v1/nodes/${staId}/action`, { action: "factory-reset", confirm: "halow-router-ddc4" }, "op")).status).toBe(403);
    expect((await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "factory-reset", confirm: "wrong" })).status).toBe(400);
    // the agent refuses the path unless the server marks the call dangerous (the server always does)
    expect(sim.httpCalls.some((c) => c["path"] === "/api/factory")).toBe(false);
  });
});

describe("parent pairing over HaLow and the station's address", () => {
  it("is refused outside the unit's 30-minute window, then pairs the station over HaLow with its login", async () => {
    expect((await t.api("PATCH", `/api/v1/nodes/${staId}`, { approveVia: true, viaDeviceId: deviceId })).status).toBe(200);
    sim.runningLogins["remote"] = { user: "admin", pass: "station-pass-1" };
    expect((await t.api("PATCH", `/api/v1/nodes/${staId}`, { credentials: { user: "admin", pass: "station-pass-1" } })).status).toBe(200);
    const closed = await t.api("POST", `/api/v1/nodes/${staId}/pair`, {});
    expect(closed.status).toBe(409);
    expect(closed.json.error.code).toBe("node_pair_refused");
    // it boots (on 1.9 now): the window opens
    sim.units["remote"]!.reboot(0);
    const r = await t.api("POST", `/api/v1/nodes/${staId}/pair`, {});
    expect(r.status).toBe(200);
    expect(r.json.method).toBe("basic");
    expect(r.json.login).toBe("kept");
    expect(r.json.node.manage).toMatchObject({ path: "signed", reason: null });
    expect(r.json.node.manageable).toBe(true);
    // its configuration, signed, by its address through the phone
    const c = await t.api("GET", `/api/v1/nodes/${staId}/config`, undefined, "op");
    expect(c.status).toBe(200);
    const call = sim.httpCalls.filter((x) => x["path"] === "/api/config").at(-1)!;
    expect(call["target"]).toEqual({ ip: "192.168.150.100" });
    expect(call["auth"]).toBeUndefined();
  });

  it("moves a paired unit's address only once a signed check from the new one proves it", async () => {
    const poller = new RemotePoller(t.ctx.db, t.ctx.ring, t.ctx.agents, t.ctx.ingest, () => {}, { warn() {} });
    sim.remoteIp = "192.168.150.140";
    const held = await waitFor(async () => {
      const row = (await getNodeRow(t.ctx.db, staId))!;
      return row.ip_candidate === "192.168.150.140" ? row : null;
    }, "candidate");
    expect(held.ip).toBe("192.168.150.100");
    // an impostor at the new address cannot prove the key
    sim.httpHook = (a) => ((a["target"] as { ip?: string }).ip === "192.168.150.140" && a["path"] === "/api/mgmt"
      ? { status: 200, contentType: "application/json", headers: { "X-HLR-RSig": "0".repeat(64) },
        body: JSON.stringify({ api: 1, fw: "1.9.0", board: "rc32", fm: "0E5EA100DDC4", paired: true, kid: held.mgmt_kid, boot: "1", nonce: "a".repeat(24) }) }
      : null);
    await poller.pollOnce(true);
    expect((await getNodeRow(t.ctx.db, staId))!.ip).toBe("192.168.150.100");
    sim.httpHook = null;
    // a failed address is not tried at every report: not before a minute has passed
    await poller.pollOnce(true);
    expect((await getNodeRow(t.ctx.db, staId))!.ip).toBe("192.168.150.100");
    resetCandidateFailures(); // (the minute passed)
    await sleep(20);
    await poller.pollOnce(true);
    await waitFor(async () => ((await getNodeRow(t.ctx.db, staId))!.ip === "192.168.150.140" ? true : null), "address moved", 5_000);
    expect((await getNodeRow(t.ctx.db, staId))!.ip_candidate).toBeNull();
    sim.remoteIp = "192.168.150.100";
    await waitFor(async () => ((await getNodeRow(t.ctx.db, staId))!.ip_candidate === "192.168.150.100" ? true : null), "candidate back");
    await poller.pollOnce(true);
    await waitFor(async () => ((await getNodeRow(t.ctx.db, staId))!.ip === "192.168.150.100" ? true : null), "address back", 5_000);
  });

  it("polls a paired station's status signed", async () => {
    const poller = new RemotePoller(t.ctx.db, t.ctx.ring, t.ctx.agents, t.ctx.ingest, () => {}, { warn() {} });
    const before = sim.units["remote"]!.admitted.length;
    const done = await poller.pollOnce(true);
    expect(done).toContain(staId);
    expect(sim.units["remote"]!.admitted.slice(before).some((a) => a.path === "/api/status")).toBe(true);
    const sta = await node(staId);
    expect(sta.mgmt.unit).toMatchObject({ paired: true, kid: sta.mgmt.kid });
  });

  it("joins the network of an access point: the server passes the password on, encrypted, and shows it to nobody", async () => {
    const join = (id: string, body: object, as?: string) => t.api("POST", `/api/v1/nodes/${id}/join`, body, as);
    expect((await join(staId, { apId }, "op")).status).toBe(403);
    expect((await join(staId, { apId: staId })).status).toBe(400);
    expect((await join(apId, { apId: staId })).status).toBe(400);         // a client has no network to join
    expect((await join(staId, { apId: randomUUID() })).status).toBe(400);
    const net = boards()[USB].halow;
    // the unit masks its secrets and the server never set this one: it can't pass on what it doesn't know
    const unknown = await join(staId, { apId });
    expect(unknown.status).toBe(409);
    expect(unknown.json.error.message).toMatch(/doesn't know the password/);
    const pass = "a-field-pass-77";
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`)).json;
    const known = structuredClone(c.config);
    known.halow.pass = pass;
    expect((await t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: known, baseRev: c.rev, acknowledge: ["halow-radio"] })).status).toBe(200);
    await confirmUntil(async () => ((await node(apId)).mgmt.pending?.state === "confirmed" ? true : null), "the access point's password confirmed");
    await waitFor(async () => ((await node(staId)).online ? true : null), "the station again");
    // the unit was on another network before
    Object.assign(boards()["remote"].halow, { mode: "ap", ssid: "Another-Net", pass: "another-pass-1" });
    sim.units["remote"]!.reboot(0);
    const n = sim.httpCalls.length;
    const r = await join(staId, { apId });
    expect(r.status).toBe(200);
    expect(r.json.paths).toEqual(expect.arrayContaining(["halow.mode", "halow.pass", "halow.ssid"]));
    expect(r.json.pending).toMatchObject({ kind: "config", autoConfirm: true });
    expect(boards()["remote"].halow).toMatchObject({ mode: "sta", ssid: net.ssid, pass });
    const seen = JSON.stringify([r.json, await auditOf(staId), sim.httpCalls.slice(n)]);
    expect(seen).toContain("client of the HaLow network of");
    expect(seen).not.toContain(pass);
    await confirmUntil(async () => ((await node(staId)).mgmt.pending?.state === "confirmed" ? true : null), "joined and confirmed");
  });
});

describe("unpairing and phones that cannot sign", () => {
  it("a phone without node.sign: the paired station is read-only (agent_unsigned), the USB board falls back to its login", async () => {
    sim.close();
    sim.opts.sign = false;
    await sim.connect();
    const sta = await waitFor(async () => {
      const n = await node(staId);
      return n.manage.reason === "agent_unsigned" ? n : null;
    }, "agent_unsigned");
    expect(sta.manageable).toBe(false);
    const r = await t.api("GET", `/api/v1/nodes/${staId}/config`, undefined, "op");
    expect(r.json.fetchError ?? r.json.error?.message).toMatch(/node.sign|relay signed/);
    const ap = await node(apId);
    expect(ap.manage).toMatchObject({ path: "basic", reason: "agent_unsigned" });
    sim.close();
    sim.opts.sign = true;
    await sim.connect();
    await waitFor(async () => ((await node(staId)).manage.path === "signed" ? true : null), "signed again");
  });

  it("unpairs (admins, the name typed, marked dangerous), and the server forgets the key", async () => {
    expect((await t.api("POST", `/api/v1/nodes/${staId}/unpair`, { confirm: "nope" })).status).toBe(400);
    expect((await t.api("POST", `/api/v1/nodes/${staId}/unpair`, { confirm: "halow-router-ddc4" }, "op")).status).toBe(403);
    const r = await t.api("POST", `/api/v1/nodes/${staId}/unpair`, { confirm: "halow-router-ddc4" });
    expect(r.status).toBe(200);
    expect(r.json.node.mgmt.paired).toBe(false);
    expect(sim.units["remote"]!.paired).toBe(false);
    expect(sim.httpCalls.filter((c) => c["path"] === "/api/mgmt/unpair").at(-1)!["dangerous"]).toBe(true);
    expect((await auditOf(staId)).find((a) => a.action === "node.mgmt.unpair")?.details.ok).toBe(true);
  });

  it("forgets a unit that is gone (admins): never one online or paired; its readings go with it", async () => {
    // a record no phone reports any more (a board from before HaLowRouter 1.9 shared its factory MAC), never paired
    const ghost = (await t.ctx.db.query(
      `INSERT INTO nodes (hostname, halow_mac, first_seen_at, last_seen_at) VALUES ('old-sta', '78:00:00:00:99:01', now() - interval '2 days',
         now() - interval '3 hours') RETURNING id`)).rows[0].id as string;
    await t.ctx.db.query("INSERT INTO node_samples (time, node_id) VALUES (now() - interval '3 hours', $1)", [ghost]);
    expect((await t.api("DELETE", `/api/v1/nodes/${ghost}`, undefined, "op")).status).toBe(403);
    const online = await t.api("DELETE", `/api/v1/nodes/${apId}`);
    expect([online.status, online.json.error.code]).toEqual([409, "node_online"]);
    // paired (its key would go with it): unpair first
    await t.ctx.db.query("UPDATE nodes SET mgmt_key_enc = 'x' WHERE id = $1", [ghost]);
    const paired = await t.api("DELETE", `/api/v1/nodes/${ghost}`);
    expect([paired.status, paired.json.error.code]).toEqual([409, "node_paired"]);
    await t.ctx.db.query("UPDATE nodes SET mgmt_key_enc = NULL WHERE id = $1", [ghost]);
    const r = await t.api("DELETE", `/api/v1/nodes/${ghost}`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await t.api("GET", `/api/v1/nodes/${ghost}`)).status).toBe(404);
    expect((await t.ctx.db.query("SELECT count(*)::int AS n FROM node_samples WHERE node_id = $1", [ghost])).rows[0].n).toBe(0);
    expect((await t.api("GET", "/api/v1/audit?limit=50")).json.entries.some((a: { action: string; targetId: string }) =>
      a.action === "node.delete" && a.targetId === ghost)).toBe(true);
  });

  it("a factory reset erases the unit's key: the server sees the mismatch and an admin pairs again", async () => {
    const r = await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "factory-reset", confirm: "halow-router-dd60" });
    expect(r.status).toBe(200);
    expect(sim.httpCalls.filter((c) => c["path"] === "/api/factory").at(-1)!["dangerous"]).toBe(true);
    expect(sim.units[USB]!.paired).toBe(false);
    const ap = await waitFor(async () => {
      const n = await node(apId);
      return n.manage.reason === "key_mismatch" ? n : null;
    }, "key mismatch");
    // over USB its login still works
    expect(ap.manage.path).toBe("basic");
    const again = await t.api("POST", `/api/v1/nodes/${apId}/pair`, { setLogin: false });
    expect(again.status).toBe(200);
    expect((await node(apId)).manage).toMatchObject({ path: "signed", reason: null });
  });
});

describe("management over USB (usb.pair) and the app's events", () => {
  it("prepares the USB board over its console: admins only, through an admin-approved phone; the key checked, the passwords kept", async () => {
    expect((await t.api("POST", `/api/v1/nodes/${apId}/prepare`, {}, "op")).status).toBe(403);
    expect((await t.api("POST", `/api/v1/nodes/${staId}/prepare`, {})).status).toBe(409);
    const r = await t.api("POST", `/api/v1/nodes/${apId}/prepare`, {});
    expect(r.status).toBe(200);
    const args = sim.usbPairs.at(-1)!;
    expect(args["serverPub"]).toMatch(/^[0-9a-f]{64}$/);
    expect(String(args["adminPass"]).length).toBeGreaterThanOrEqual(20);
    expect(args["autoUpdate"]).toBe(true);
    expect(r.json.kid).toBe(sim.units[USB]!.kid);
    expect(r.json).toMatchObject({ login: "set", apPass: "set", pairSkipped: null, fw: "1.9.1" });
    expect(r.json.node.manage).toMatchObject({ path: "signed" });
    expect(boards()[USB].sys.auto_update).toBe(true);
    // the server keeps what was set: the login for the unit, the AP password in the stored configuration
    expect(nodeAuth(t.ctx.ring, (await getNodeRow(t.ctx.db, apId))!)?.pass).toBe(boards()[USB].sys.admin_pass);
    const withSecrets = (await t.api("GET", `/api/v1/nodes/${apId}/config?secrets=1`)).json;
    expect(withSecrets.config.wifi.ap_pass).toBe(boards()[USB].wifi.ap_pass);
    expect(withSecrets.config.sys.admin_pass).toBe(boards()[USB].sys.admin_pass);
    const audit = (await auditOf(apId)).find((a) => a.action === "node.mgmt.prepare")!;
    expect(audit.details).toMatchObject({ ok: true, login: true, apPass: true, kid: r.json.kid });
    expect(JSON.stringify(audit)).not.toContain(boards()[USB].sys.admin_pass);
    // signed calls work with the new key
    const c = await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op");
    expect(c.json.fetchError).toBeUndefined();
  });

  it("keeps the login of a board prepared in the app, only from a phone approved for it", async () => {
    sim.event("rc32.prepared", { serial: USB, linkId: "u1", time: Date.now(), fw: "1.9.1", board: "rc32", mgmt: true, keys: ["sys.admin_pass", "wifi.ap_pass"],
      login: { user: "admin", pass: "phone-made-pass-1" }, apPass: "phone-ap-pass-9" });
    await waitFor(async () => (nodeAuth(t.ctx.ring, (await getNodeRow(t.ctx.db, apId))!)?.pass === "phone-made-pass-1" ? true : null), "login kept");
    const prepared = await waitFor(async () => (await auditOf(apId)).find((a) => a.action === "node.mgmt.prepared"), "audited");
    expect(prepared.details).toMatchObject({ ok: true, login: true, apPass: true });
    // from a device that is not approved for the unit: ignored, audited
    await onBoardEvent(t.ctx, randomUUID(), "rc32.prepared", { serial: USB, keys: [], login: { user: "admin", pass: "evil-pass-123" }, apPass: null });
    expect((await auditOf(apId)).some((a) => a.action === "node.mgmt.prepared" && a.details.ok === false)).toBe(true);
    expect(nodeAuth(t.ctx.ring, (await getNodeRow(t.ctx.db, apId))!)?.pass).toBe("phone-made-pass-1");
  });

  it("reads the board again when the app changed it", async () => {
    boards()[USB].wifi.ap_ssid = "ChangedInTheApp";
    sim.event("rc32.config.changed", { serial: USB, linkId: "u1", via: "api", keys: ["wifi.ap_ssid"], reboot: false });
    await waitFor(async () => ((await auditOf(apId)).some((a) => a.action === "node.config.changed_on_phone") ? true : null), "audited");
    await waitFor(async () => {
      const r = await t.ctx.db.query("SELECT config->'wifi'->>'ap_ssid' AS s FROM node_configs WHERE node_id = $1 ORDER BY id DESC LIMIT 1", [apId]);
      return r.rows[0]?.s === "ChangedInTheApp" ? true : null;
    }, "read again", 10_000);
  });
});
