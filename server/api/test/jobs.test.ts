/*
 * Network jobs (S14) and pre-signed confirms (S17) end to end (harness.ts: real database, HTTP and WebSockets; the agent
 * simulator with an AP on the phone's USB and three 1.9 stations in a simulated HaLow network: a station is on the AP
 * only while its HaLow settings match the AP's running ones). Unit timers run 50 ms per second.
 * - refusals: a station that is not paired, a station left out, unacknowledged guard rules, roles;
 * - T7: a channel change (the stations only checked), an SSID and generated password change (stations first with the
 *   longer timer, the AP last, confirmed AP first, the password never in clear anywhere), a forced failure where every
 *   unit goes back by itself, a HaLow LAN change with the phone's USB link updated;
 * - a restart of the server: verifying goes on from fresh reads, an interrupted apply stops;
 * - S17: the phone holds the confirms and delivers them itself when it loses the server.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobDetail, NetworkJobPlan, NodeSummary } from "@segap/shared";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { createSession } from "../src/auth.js";
import { armTiming } from "../src/services/arm.js";
import { JobRunner } from "../src/services/jobs.js";
import { forgetNonces } from "../src/services/mgmt.js";
import { forgetLeases } from "../src/services/routing.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

let t: TestServer;
let sim: SimAgent;
let deviceId = "";
const ids: Record<string, string> = {};
const USB = "0E5EA100DD60";
const STATIONS = ["remote", "sta2", "sta3"] as const;
const NAMES: Record<string, string> = { [USB]: "halow-router-dd60", remote: "halow-router-ddc4", sta2: "halow-sta-2", sta3: "halow-sta-3" };

const boards = () => (sim as unknown as { boardConfigs: Record<string, any> }).boardConfigs;
const node = async (id: string) => (await t.api("GET", `/api/v1/nodes/${id}`, undefined, "view")).json.node as NodeSummary;
const job = async (id: string) => (await t.api("GET", `/api/v1/jobs/${id}`, undefined, "view")).json.job as JobDetail;
const unitOf = (j: JobDetail, key: string) => j.units.find((u) => u.nodeId === ids[key])!;
/** Moves jobs and the confirmer on until [done] holds. */
const runUntil = async <T>(done: () => Promise<T | null | false | undefined>, what: string, ms = 60_000, runner?: JobRunner) =>
  waitFor(async () => {
    await (runner ?? t.ctx.jobs!).tick();
    await t.ctx.confirmer!.tick();
    return done();
  }, what, ms);
const settled = (id: string, runner?: JobRunner) => runUntil(async () => {
  const j = await job(id);
  return j.settled ? j : null;
}, `job ${id} settled`, 90_000, runner);

beforeAll(async () => {
  t = await startServer("jobs");
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  t.cookies["admin"] = ok.sid!;
  for (const [u, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    const r = await t.api("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` });
    t.cookies[u] = await createSession(t.ctx.db, r.json.user.id, 1, "127.0.0.1", "test");
  }
  const e = await t.api("POST", "/api/v1/enrollments", { name: "Field phone" });
  sim = new SimAgent({ server: t.base, intervalS: 1, fw: "1.9.0", scaleMs: 50, rebootMs: 100, fwInstallMs: 200, managedStations: 2, enforceRoutes: true });
  await sim.enroll(e.json.code);
  await sim.connect();
  deviceId = sim.opts.deviceId!;
  const nodes = await waitFor(async () => {
    const ns = (await t.api("GET", "/api/v1/nodes", undefined, "view")).json.nodes as NodeSummary[];
    return ns.length === 4 && ns.every((n) => n.online && n.mgmt.capable) ? ns : null;
  }, "four units");
  for (const [key, name] of Object.entries(NAMES)) ids[key] = nodes.find((n) => n.name === name)!.id;
  // the AP on the USB: approved, paired; its factory password replaced (a change the confirmer confirms)
  expect((await t.api("PATCH", `/api/v1/nodes/${ids[USB]}`, { approveVia: true, viaDeviceId: deviceId })).status).toBe(200);
  expect((await t.api("POST", `/api/v1/nodes/${ids[USB]}/pair`, {})).status).toBe(200);
  await runUntil(async () => ((await node(ids[USB]!)).mgmt.pending?.state === "confirmed" ? true : null), "AP login confirmed");
});

afterAll(async () => {
  armTiming.downMs = 15_000;
  sim?.close();
  await t?.close();
});

const channelChange = (channel: number) => ({ apId: ids[USB], change: { channel } });

describe("refusals", () => {
  it("refuses while a station the AP lists is not paired, and says which", async () => {
    const plan = (await t.api("POST", "/api/v1/jobs/network/plan", channelChange(44), "op")).json as NetworkJobPlan;
    expect(plan.ok).toBe(false);
    expect(plan.ap.ok).toBe(true);
    expect(plan.stations.map((s) => s.name).sort()).toEqual(["halow-router-ddc4", "halow-sta-2", "halow-sta-3"]);
    expect(plan.stations.every((s) => !s.ok && s.problems.some((p) => /not paired/.test(p)))).toBe(true);
    expect(plan.stations.every((s) => s.paths.length === 0 && s.confirmS === null)).toBe(true);
    expect(plan.ap.paths).toEqual(["halow.channel"]);
    expect(plan.guard.map((g) => g.rule)).toEqual(["halow-radio"]);
    const r = await t.api("POST", "/api/v1/jobs/network", { ...channelChange(44), acknowledge: ["halow-radio"] }, "op");
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("job_refused");
    expect(r.json.error.details.plan.stations).toHaveLength(3);
    expect((await t.api("POST", "/api/v1/jobs/network/plan", channelChange(44), "view")).status).toBe(403);
  });

  it("pairs the stations over HaLow (their 30-minute window, their logins)", async () => {
    for (const key of STATIONS) {
      const id = ids[key]!;
      expect((await t.api("PATCH", `/api/v1/nodes/${id}`, { approveVia: true, viaDeviceId: deviceId })).status).toBe(200);
      const pass = `${key}-login-pass`;
      sim.runningLogins[key] = { user: "admin", pass };
      expect((await t.api("PATCH", `/api/v1/nodes/${id}`, { credentials: { user: "admin", pass } })).status).toBe(200);
      sim.units[key]!.reboot(0);
      const r = await t.api("POST", `/api/v1/nodes/${id}/pair`, {});
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.node.manage.path).toBe("signed");
    }
  });

  it("refuses a station left out, an unknown unit, and unacknowledged guard rules", async () => {
    const left = await t.api("POST", "/api/v1/jobs/network", { ...channelChange(44), stationIds: [ids["remote"], ids["sta2"]], acknowledge: ["halow-radio"] }, "op");
    expect(left.status).toBe(409);
    expect(left.json.error.details.plan.problems.join(" ")).toMatch(/halow-sta-3 is a station of this AP and is not in the job/);
    const guard = await t.api("POST", "/api/v1/jobs/network", channelChange(44), "op");
    expect(guard.status).toBe(409);
    expect(guard.json.error.code).toBe("guard_unacknowledged");
    const bad = await t.api("POST", "/api/v1/jobs/network/plan", { apId: ids[USB], change: { channel: 3 } }, "op");
    expect(bad.json.ok).toBe(false);
    expect(bad.json.problems.join(" ")).toMatch(/channel 3 at 8 MHz is not in region US/);
    const station = await t.api("POST", "/api/v1/jobs/network/plan", { apId: ids["sta2"], change: { channel: 44 } }, "op");
    expect(station.json.ap.problems.join(" ")).toMatch(/not a HaLow access point/);
  });
});

describe("T7: network changes", () => {
  it("a channel change: the AP changes, the stations are only checked to come back, the AP is confirmed", async () => {
    const plan = (await t.api("POST", "/api/v1/jobs/network/plan", channelChange(44), "op")).json as NetworkJobPlan;
    expect(plan.ok, JSON.stringify(plan)).toBe(true);
    const r = await t.api("POST", "/api/v1/jobs/network", { ...channelChange(44), acknowledge: ["halow-radio"] }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const id = r.json.job.id as string;
    expect(r.json.job).toMatchObject({ kind: "network", state: "running", phase: "applying" });
    // a unit in the job takes no other change meanwhile
    const c = (await t.api("GET", `/api/v1/nodes/${ids["sta2"]}/config`, undefined, "op")).json;
    const blocked = await t.api("PUT", `/api/v1/nodes/${ids["sta2"]}/config`, { config: { ...c.config, sys: { ...c.config.sys, ntp: "x.example" } } }, "op");
    expect(blocked.status).toBe(409);
    expect(blocked.json.error.code).toBe("node_in_job");
    expect((await node(ids["sta2"]!)).job).toMatchObject({ id, kind: "network" });
    const j = await settled(id);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    expect(boards()[USB].halow.channel).toBe(44);
    expect(unitOf(j, USB)).toMatchObject({ role: "ap", state: "confirmed", paths: ["halow.channel"] });
    for (const k of STATIONS) expect(unitOf(j, k).state).toBe("unchanged");
    expect(sim.units[USB]!.pending).toBeNull();
    const audit = (await t.api("GET", `/api/v1/audit?targetType=job&targetId=${id}`)).json.entries.map((a: { action: string }) => a.action);
    expect(audit).toEqual(expect.arrayContaining(["job.create", "job.done"]));
  });

  it("a new SSID and a generated password: stations first with the longer timer, the AP last; the password never in clear", async () => {
    const before = sim.httpCalls.length;
    const r = await t.api("POST", "/api/v1/jobs/network", { apId: ids[USB], change: { ssid: "halow-field", pass: { generate: true } },
      acknowledge: ["halow-radio"], comment: "move off the lab password" }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const id = r.json.job.id as string;
    const j = await settled(id);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    const pass = boards()[USB].halow.pass as string;
    expect(pass).not.toBe("halow-secret");
    expect(pass.length).toBe(24);
    for (const k of STATIONS) {
      expect(boards()[k].halow).toMatchObject({ ssid: "halow-field", pass });
      expect(unitOf(j, k)).toMatchObject({ role: "station", state: "confirmed", paths: ["halow.pass", "halow.ssid"] });
    }
    expect(unitOf(j, USB).state).toBe("confirmed");
    const timers = j.params["timers"] as { ap: number; station: number };
    expect(timers.ap).toBeLessThan(timers.station);
    expect(unitOf(j, "remote").confirmS).toBe(timers.station);
    expect(unitOf(j, USB).confirmS).toBe(timers.ap);
    // order: every station's POST before the AP's; confirms: the AP first
    const calls = sim.httpCalls.slice(before);
    const posts = calls.filter((x) => x["path"] === "/api/config" && x["method"] === "POST");
    const apPost = posts.findIndex((x) => (x["target"] as { serial?: string }).serial === USB);
    expect(apPost).toBe(posts.length - 1);
    const confirms = calls.filter((x) => x["path"] === "/api/config/confirm");
    expect((confirms[0]!["target"] as { serial?: string }).serial).toBe(USB);
    // never in clear: not in the agent's calls, the job, the audit log
    for (const x of posts) expect(String(x["body"])).not.toContain(pass);
    expect(JSON.stringify(j)).not.toContain(pass);
    expect(JSON.stringify((await t.api("GET", "/api/v1/audit?limit=500")).json)).not.toContain(pass);
    expect(j.params["change"]).toMatchObject({ pass: "generated", ssid: "halow-field" });
    // the server keeps it, encrypted (admins see it)
    const cfg = (await t.api("GET", `/api/v1/nodes/${ids["sta3"]}/config?secrets=1`)).json;
    expect(cfg.config.halow.pass).toBe(pass);
    // S17: the phone held the confirms while the server confirmed them, then the server cancelled the arm
    const ops = sim.received.filter((m) => m["t"] === "req").map((m) => m["op"]);
    expect(ops).toEqual(expect.arrayContaining(["node.confirm.arm", "node.confirm.cancel"]));
    expect(sim.deliveries).toHaveLength(0);
    expect(j.log.some((l) => /holds the 4 confirm\(s\)/.test(l.message))).toBe(true);
  });

  it("a forced failure: a station never comes back, nothing is confirmed, every unit goes back by itself", async () => {
    const was = structuredClone(boards()[USB].halow);
    const r = await t.api("POST", "/api/v1/jobs/network", { apId: ids[USB], change: { pass: "a-new-pass-123" }, acknowledge: ["halow-radio"] }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const id = r.json.job.id as string;
    // the apply step sends every unit its change; then one station never answers again
    await t.ctx.jobs!.tick();
    const applied = await job(id);
    expect(applied.phase).toBe("verifying");
    expect(boards()["sta3"].halow.pass).toBe("a-new-pass-123");
    sim.unreachable.add("sta3");
    const failed = await runUntil(async () => {
      const j = await job(id);
      return j.state === "failed" ? j : null;
    }, "job failed");
    expect(failed.message).toMatch(/halow-sta-3/);
    expect(failed.units.every((u) => u.state !== "confirmed")).toBe(true);
    // the AP reverts at its timer, the stations at theirs; then the lost station is heard from again
    await waitFor(() => (boards()[USB].halow.pass === was.pass ? true : null), "AP reverted", 30_000);
    await waitFor(() => (STATIONS.every((k) => boards()[k].halow.pass === was.pass) ? true : null), "stations reverted", 40_000);
    sim.unreachable.delete("sta3");
    const j = await settled(id);
    expect(j.state).toBe("failed");
    for (const k of [USB, ...STATIONS]) expect(unitOf(j, k).state, `${k}: ${unitOf(j, k).message}`).toBe("reverted");
    expect((await t.api("GET", `/api/v1/audit?targetType=job&targetId=${id}`)).json.entries.map((a: { action: string }) => a.action)).toContain("job.failed");
  });

  it("a new HaLow LAN: the phone's USB link routes the new subnet first, the stations are reached at their new addresses, the old subnet goes", async () => {
    const plan = (await t.api("POST", "/api/v1/jobs/network/plan", { apId: ids[USB],
      change: { lan: { ip: "192.168.160.1", dhcp_start: "192.168.160.100", dhcp_end: "192.168.160.199" } } }, "op")).json as NetworkJobPlan;
    expect(plan.ok, JSON.stringify(plan)).toBe(true);
    expect(plan.linkUpdate).toMatchObject({ deviceId, add: "192.168.160.0/24", remove: "192.168.150.0/24" });
    expect(plan.guard.map((g) => g.rule)).toEqual(["halow-ap"]);
    const r = await t.api("POST", "/api/v1/jobs/network", { apId: ids[USB],
      change: { lan: { ip: "192.168.160.1", dhcp_start: "192.168.160.100", dhcp_end: "192.168.160.199" } }, acknowledge: ["halow-ap"] }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const j = await settled(r.json.job.id);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    expect(boards()[USB].halow.lan.ip).toBe("192.168.160.1");
    for (const k of STATIONS) expect(unitOf(j, k).state).toBe("unchanged");
    const link = (sim.config["usbLinks"] as { remoteSubnets: string[] }[])[0]!;
    expect(link.remoteSubnets).toEqual(["192.168.160.0/24"]);
    expect((await node(ids["sta2"]!)).ip).toBe("192.168.160.102");
  });
});

describe("a restart of the server", () => {
  it("verifying goes on from fresh reads with a new runner", async () => {
    const r = await t.api("POST", "/api/v1/jobs/network", { ...channelChange(28), acknowledge: ["halow-radio"] }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const id = r.json.job.id as string;
    await t.ctx.jobs!.tick();
    expect((await job(id)).phase).toBe("verifying");
    // "restart": a new runner, no cached nonces or leases
    forgetNonces();
    forgetLeases();
    const fresh = new JobRunner({ db: t.ctx.db, ring: t.ctx.ring, agents: t.ctx.agents, log: { info() {}, warn() {}, error() {} }, live: t.ctx.live });
    const j = await settled(id, fresh);
    expect(j.state).toBe("done");
    expect(j.log.some((l) => /restarted/.test(l.message))).toBe(true);
    expect(boards()[USB].halow.channel).toBe(28);
  });

  it("an apply cut short by a restart stops the job: nothing more is applied or confirmed", async () => {
    const r = await t.api("POST", "/api/v1/jobs/network", { apId: ids[USB], change: { ssid: "halow-other" }, acknowledge: ["halow-radio"] }, "op");
    const id = r.json.job.id as string;
    // as if the previous process had sent the first station its change and died
    await t.ctx.db.query("UPDATE node_job_units SET state = 'applying' WHERE job_id = $1 AND node_id = $2", [id, ids["remote"]]);
    const fresh = new JobRunner({ db: t.ctx.db, ring: t.ctx.ring, agents: t.ctx.agents, log: { info() {}, warn() {}, error() {} }, live: t.ctx.live });
    const j = await settled(id, fresh);
    expect(j.state).toBe("failed");
    expect(j.message).toMatch(/restarted while it applied/);
    expect(boards()[USB].halow.ssid).toBe("halow-field");
    expect(j.units.every((u) => ["failed", "cancelled"].includes(u.state))).toBe(true);
  });
});

describe("S17: pre-signed confirms", () => {
  it("the phone loses the server right after it was armed: it delivers the confirms itself, the AP first", async () => {
    armTiming.downMs = 1_500;
    let armed = false;
    // right after it holds the confirms, the phone hears nothing more from the server (the connection went silent)
    sim.opHook = (op) => {
      if (op === "node.confirm.arm" && !armed) {
        armed = true;
        sim.deaf = true;
      }
      return null;
    };
    const r = await t.api("POST", "/api/v1/jobs/network", { apId: ids[USB], change: { ssid: "halow-s17" }, acknowledge: ["halow-radio"] }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const id = r.json.job.id as string;
    // the runner applies and verifies; its first confirm then waits for a phone that no longer listens
    const running = (async () => {
      while (!sim.deliveries.length) {
        await t.ctx.jobs!.tick().catch(() => 0);
        await new Promise((res) => setTimeout(res, 100));
      }
    })();
    // the phone delivers after 1.5 s of silence
    await waitFor(() => (sim.deliveries.length ? true : null), "delivered", 60_000);
    sim.opHook = null;
    // the connection is replaced: the server's calls on the silent one end, the phone reconnects and reports
    sim.deaf = false;
    sim.dropConnection();
    await running;
    const d = sim.deliveries[0]!;
    expect(d.results).toHaveLength(4);
    expect(d.results.every((x) => x["status"] === 200)).toBe(true);
    expect(sim.units[USB]!.pending).toBeNull();
    for (const k of STATIONS) expect(sim.units[k]!.pending).toBeNull();
    await sim.connect();
    const j = await settled(id);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    expect(j.units.every((u) => u.state === "confirmed")).toBe(true);
    // the phone's report, its answers checked against the units' keys
    const delivered = await waitFor(async () => {
      const e = (await t.api("GET", "/api/v1/audit?limit=500")).json.entries.filter((a: { action: string }) => a.action === "node.confirm.delivered");
      return e.length === 4 ? e : null;
    }, "the delivery audited");
    expect(delivered.every((a: { details: { ok: boolean; signed: boolean } }) => a.details.ok && a.details.signed)).toBe(true);
    for (const k of [USB, ...STATIONS]) expect(boards()[k].halow.ssid).toBe("halow-s17");
  });
});
