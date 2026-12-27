/*
 * Bulk actions end to end (CONFIG-SETS.md section 4): the scope (a site, chosen devices, a set, platforms), each
 * target's result (done, skipped, offline, failed), the devices' agent ops, the HaLow units' restart (refused while in
 * a job) and re-read, Sync with its set, roles, one audit entry per action.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NodeSummary } from "@segap/shared";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { createSession } from "../src/auth.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

type J = Record<string, any>;

let t: TestServer;
let van1: SimAgent;
let van2: SimAgent;
let depot: SimAgent;
const ids = { van1: "", van2: "", depot: "", site: "", set: "", ap: "", sta: "" };
const ops = (s: SimAgent) => s.received.filter((m) => m["t"] === "req").map((m) => m["op"] as string);
const bulk = (body: J, who = "op") => t.api("POST", "/api/v1/bulk", body, who);
const byName = (r: { json: any }) => Object.fromEntries((r.json.results as J[]).map((x) => [x.name, x]));

async function enroll(name: string, platform?: "openwrt", intervalS = 3600): Promise<SimAgent> {
  const e = await t.api("POST", "/api/v1/enrollments", { name });
  const s = new SimAgent({ server: t.base, name, intervalS, ...(platform ? { platform } : {}) });
  await s.enroll(e.json.code);
  await s.connect();
  return s;
}

beforeAll(async () => {
  t = await startServer("bulk");
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  t.cookies["admin"] = ok.sid!;
  for (const role of ["viewer", "operator"] as const) {
    const r = await t.api("POST", "/api/v1/users", { username: role, displayName: role, role, password: `long-password-${role}` });
    t.cookies[role === "viewer" ? "view" : "op"] = await createSession(t.ctx.db, r.json.user.id, 1, "127.0.0.1", "test");
  }
  van1 = await enroll("Van 1", undefined, 1);
  van2 = await enroll("Van 2");
  depot = await enroll("Depot", "openwrt");
  ids.van1 = van1.opts.deviceId!;
  ids.van2 = van2.opts.deviceId!;
  ids.depot = depot.opts.deviceId!;
  ids.site = (await t.api("POST", "/api/v1/sites", { name: "North yard" })).json.site.id;
  for (const id of [ids.van1, ids.depot]) await t.api("PATCH", `/api/v1/devices/${id}`, { siteId: ids.site });
  ids.set = (await t.api("GET", "/api/v1/config-sets")).json.sets[0].id;
  // van 1 reports the RC32 on its USB and the unit behind it
  const nodes = await waitFor(async () => {
    const ns = (await t.api("GET", "/api/v1/nodes")).json.nodes as NodeSummary[];
    return ns.length === 2 && ns.every((n) => n.online) ? ns : null;
  }, "units");
  ids.ap = nodes.find((n) => n.name === "halow-router-dd60")!.id;
  ids.sta = nodes.find((n) => n.name === "halow-router-ddc4")!.id;
  await waitFor(async () => {
    const q = await t.ctx.db.query("SELECT count(*)::int AS n FROM device_set_state WHERE status = 'in-sync'");
    return q.rows[0].n === 3 ? true : null;
  }, "devices in sync");
});

afterAll(async () => {
  for (const s of [van1, van2, depot]) s?.close();
  await t?.close();
});

describe("bulk actions", () => {
  it("are for operators and admins, and need a scope", async () => {
    expect((await bulk({ scope: { siteId: ids.site }, action: "hotspot.stop" }, "view")).status).toBe(403);
    expect((await bulk({ scope: {}, action: "hotspot.stop" })).status).toBe(400);
    expect((await bulk({ scope: { siteId: ids.site }, action: "profile.select" })).status).toBe(400);
  });

  it("stop and start hotspots across a site, skipping what is done already, offline devices told apart", async () => {
    const stop = await bulk({ scope: { siteId: ids.site }, action: "hotspot.stop" });
    expect(stop.status).toBe(200);
    expect(stop.json.action).toBe("hotspot.stop");
    expect(byName(stop)).toEqual({
      "Van 1": { kind: "device", id: ids.van1, name: "Van 1", result: "done", message: "STOPPED" },
      "Depot": { kind: "device", id: ids.depot, name: "Depot", result: "done", message: "STOPPED" },
    });
    expect(van1.state.engine).toBe("STOPPED");
    van2.close();
    await waitFor(async () => !(await t.api("GET", `/api/v1/devices/${ids.van2}`)).json.device.online || null, "van 2 offline");
    await waitFor(async () => ((await t.api("GET", `/api/v1/devices/${ids.depot}`)).json.device.engine?.state === "STOPPED" ? true : null), "depot's report");
    const start = await bulk({ scope: { deviceIds: [ids.depot, ids.van2] }, action: "hotspot.start" });
    expect(byName(start)["Depot"]).toMatchObject({ result: "done", message: "RUNNING" });
    expect(byName(start)["Van 2"]).toMatchObject({ result: "offline" });
    await waitFor(async () => ((await t.api("GET", `/api/v1/devices/${ids.depot}`)).json.device.engine?.state === "RUNNING" ? true : null), "depot running");
    const again = await bulk({ scope: { deviceIds: [ids.depot] }, action: "hotspot.start" });
    expect(byName(again)["Depot"]).toMatchObject({ result: "skipped", message: "the hotspot runs already" });
    const before = ops(depot).length;
    const restart = await bulk({ scope: { deviceIds: [ids.depot] }, action: "hotspot.restart" });
    expect(byName(restart)["Depot"].result).toBe("done");
    expect(ops(depot).slice(before)).toEqual(["hotspot.stop", "hotspot.start"]);
  });

  it("select a profile and turn networks on and off on a set's devices, narrowed by platform", async () => {
    const p = await bulk({ scope: { setId: ids.set }, action: "profile.select", profile: "p2" });
    expect(byName(p)).toMatchObject({ "Van 1": { result: "done" }, "Depot": { result: "done" }, "Van 2": { result: "offline" } });
    expect(van1.config["activeProfile"]).toBe("p2");
    const missing = await bulk({ scope: { setId: ids.set, platforms: ["openwrt"] }, action: "profile.select", profile: "p9" });
    expect(missing.json.results).toEqual([{ kind: "device", id: ids.depot, name: "Depot", result: "skipped", message: "no profile p9 on this device" }]);
    const off = await bulk({ scope: { siteId: ids.site }, action: "network.off", network: "g2" });
    expect(byName(off)).toMatchObject({ "Van 1": { result: "done" }, "Depot": { result: "done" } });
    expect((van1.config["groups"] as J[]).find((g) => g["id"] === "g2")!["enabled"]).toBe(false);
    const hist = await t.api("GET", `/api/v1/devices/${ids.van1}/config/history`);
    expect(hist.json.revisions[0].comment).toBe("network g2 off (bulk action)");
    const on = await bulk({ scope: { siteId: ids.site }, action: "network.on", network: "g2" });
    expect(byName(on)["Depot"].result).toBe("done");
    expect((depot.config["groups"] as J[]).find((g) => g["id"] === "g2")!["enabled"]).toBe(true);
  });

  it("leave a set's own networks and its chosen profile to the set (a bulk change would be put back)", async () => {
    const cur = (await t.api("GET", `/api/v1/config-sets/${ids.set}`)).json.set;
    const net = { id: "fbulk00001", name: "Bulk crew", password: "bulk-pass-1", internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "",
      leaseHours: 12, tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, platforms: ["android", "openwrt"] };
    const put = await t.api("PUT", `/api/v1/config-sets/${ids.set}`, { name: cur.name, description: cur.description, baseRev: cur.rev,
      doc: { ...cur.doc, networks: [...cur.doc.networks, net] } });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    await waitFor(async () => ((van1.config["groups"] as J[]).some((g) => g["id"] === "fbulk00001") ? true : null), "the set's network on van 1");
    const off = await bulk({ scope: { deviceIds: [ids.van1] }, action: "network.off", network: "fbulk00001" });
    expect(off.json.results).toEqual([{ kind: "device", id: ids.van1, name: "Van 1", result: "skipped",
      message: `a network of config set ${cur.name}: turn it on or off in the set, or with a schedule` }]);
    expect((van1.config["groups"] as J[]).find((g) => g["id"] === "fbulk00001")!["enabled"]).toBe(true);
    // back as it was
    const now = (await t.api("GET", `/api/v1/config-sets/${ids.set}`)).json.set;
    expect((await t.api("PUT", `/api/v1/config-sets/${ids.set}`, { name: now.name, description: now.description, baseRev: now.rev, doc: cur.doc })).status).toBe(200);
  });

  it("read configurations and sync devices and units with their set", async () => {
    van1.config = { ...van1.config, ssid: "ChangedOnPhone" };
    const r = await bulk({ scope: { deviceIds: [ids.van1] }, action: "config.sync" });
    expect(byName(r)["Van 1"].result).toBe("done");
    const cfg = await t.api("GET", `/api/v1/devices/${ids.van1}/config`);
    expect(cfg.json.config.ssid).toBe("ChangedOnPhone");
    const s = await bulk({ scope: { setId: ids.set, nodeIds: [ids.ap] }, action: "set.sync" });
    // nothing to change (the Default set sets nothing), so also the offline van is in sync
    expect(byName(s)).toMatchObject({ "Van 1": { result: "done", message: "in sync already" }, "Depot": { result: "done" }, "Van 2": { result: "done", message: "in sync already" } });
    // the units are synced by services/setunits.ts, each one listed: the set's units (every simulated unit follows the
    // Default set) together with the one named
    const units = (s.json.results as J[]).filter((x) => x.kind === "unit").map((x) => x.id);
    const setUnits = ((await t.api("GET", `/api/v1/config-sets/${ids.set}`)).json.set.members.units as J[]).map((u) => u.nodeId);
    expect(units).toContain(ids.ap);
    expect([...units].sort()).toEqual([...new Set([...setUnits, ids.ap])].sort());
  });

  it("restart and re-read HaLow units, refusing a unit in a job", async () => {
    const reread = await bulk({ scope: { nodeIds: [ids.ap, ids.sta] }, action: "unit.sync" });
    expect(reread.status).toBe(200);
    expect(byName(reread)).toMatchObject({ "halow-router-dd60": { kind: "unit", result: "done" }, "halow-router-ddc4": { kind: "unit", result: "done" } });
    const cfg = await t.ctx.db.query("SELECT count(*)::int AS n FROM node_configs WHERE node_id = $1", [ids.ap]);
    expect(cfg.rows[0].n).toBeGreaterThan(0);
    // a job holds the access point
    const job = await t.ctx.db.query("INSERT INTO node_jobs (kind, title) VALUES ('template', 'test job') RETURNING id");
    await t.ctx.db.query("INSERT INTO node_job_units (job_id, node_id) VALUES ($1, $2)", [job.rows[0].id, ids.ap]);
    // the router reports the same boards (the simulated USB board): the call goes through whichever reported last
    const reboots = () => [van1, depot].reduce((n, s) => n + s.httpCalls.filter((c) => c["path"] === "/api/reboot").length, 0);
    const calls = reboots();
    const reboot = await bulk({ scope: { nodeIds: [ids.ap, ids.sta] }, action: "unit.reboot" });
    expect(byName(reboot)["halow-router-dd60"]).toMatchObject({ result: "failed", message: `in job #${job.rows[0].id} (template): no restart until it is over` });
    expect(byName(reboot)["halow-router-ddc4"]).toMatchObject({ result: "done", message: "restarting" });
    expect(reboots()).toBe(calls + 1);
    await t.ctx.db.query("DELETE FROM node_jobs WHERE id = $1", [job.rows[0].id]);
    // a device action names no units, a unit action no devices
    const mixed = await bulk({ scope: { siteId: ids.site, nodeIds: [ids.ap] }, action: "unit.sync" });
    expect((mixed.json.results as J[]).map((x) => x.kind)).toEqual(["unit"]);
  });

  it("are audited once per action, with the counts", async () => {
    const audit = (await t.api("GET", "/api/v1/audit?limit=200")).json.entries as J[];
    const mine = audit.filter((e) => e.action === "bulk.action");
    expect(mine.length).toBe(14); // every bulk request above, the skipped set network included
    expect(mine.find((e) => e.details.action === "hotspot.start" && e.summary.includes("2 targets"))!.summary)
      .toBe("start the hotspot on 2 targets: 1 done, 0 skipped, 1 offline, 0 failed");
  });
});
