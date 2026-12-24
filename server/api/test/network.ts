/*
 * A server with a simulated HaLow network for the job and tunnel tests: an AP on the phone's USB and 1.9 stations
 * (the agent simulator's managed stations), every unit approved, paired and managed signed. Unit timers run 50 ms per
 * second, restarts take 100 ms.
 */
import { expect } from "vitest";
import type { JobDetail, NodeSummary } from "@segap/shared";
import { SimAgent, type SimOptions } from "../../tools/agent-sim/src/sim.js";
import { createSession } from "../src/auth.js";
import type { JobRunner } from "../src/services/jobs.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

export const USB = "0E5EA100DD60";

export interface Network {
  t: TestServer;
  sim: SimAgent;
  deviceId: string;
  /** Node ids by board key: USB (the AP), "remote", "sta2"… */
  ids: Record<string, string>;
  stations: string[];
  boards: () => Record<string, any>;
  node: (id: string) => Promise<NodeSummary>;
  job: (id: string) => Promise<JobDetail>;
  runUntil: <T>(done: () => Promise<T | null | false | undefined>, what: string, ms?: number, runner?: JobRunner) => Promise<T>;
  settled: (id: string, runner?: JobRunner) => Promise<JobDetail>;
  close: () => Promise<void>;
}

/** Starts the server and the simulated network, pairs every unit. */
export async function startNetwork(name: string, simOpts: Partial<SimOptions> = {}): Promise<Network> {
  const t = await startServer(name);
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  t.cookies["admin"] = ok.sid!;
  for (const [u, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    const r = await t.api("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` });
    t.cookies[u] = await createSession(t.ctx.db, r.json.user.id, 1, "127.0.0.1", "test");
  }
  const e = await t.api("POST", "/api/v1/enrollments", { name: "Field phone" });
  const sim = new SimAgent({ server: t.base, intervalS: 1, fw: "1.9.0", scaleMs: 50, rebootMs: 100, fwInstallMs: 200, managedStations: 2, ...simOpts });
  await sim.enroll(e.json.code);
  await sim.connect();
  const deviceId = sim.opts.deviceId!;
  const stations = sim.stationKeys();
  const names: Record<string, string> = { [USB]: "halow-router-dd60", remote: "halow-router-ddc4" };
  for (const k of stations) if (k !== "remote") names[k] = `halow-sta-${k.slice(3)}`;
  const nodes = await waitFor(async () => {
    const ns = (await t.api("GET", "/api/v1/nodes", undefined, "view")).json.nodes as NodeSummary[];
    return ns.length === stations.length + 1 && ns.every((n) => n.online && n.mgmt.capable) ? ns : null;
  }, "the units");
  const ids: Record<string, string> = {};
  for (const [key, n] of Object.entries(names)) ids[key] = nodes.find((x) => x.name === n)!.id;
  const node = async (id: string) => (await t.api("GET", `/api/v1/nodes/${id}`, undefined, "view")).json.node as NodeSummary;
  const job = async (id: string) => (await t.api("GET", `/api/v1/jobs/${id}`, undefined, "view")).json.job as JobDetail;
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
  // the AP: approved, paired, its factory password replaced (confirmed by the confirmer)
  expect((await t.api("PATCH", `/api/v1/nodes/${ids[USB]}`, { approveVia: true, viaDeviceId: deviceId })).status).toBe(200);
  expect((await t.api("POST", `/api/v1/nodes/${ids[USB]}/pair`, {})).status).toBe(200);
  await runUntil(async () => ((await node(ids[USB]!)).mgmt.pending?.state === "confirmed" ? true : null), "AP login confirmed");
  // the stations: over HaLow, in their 30-minute window, with their logins
  for (const key of stations) {
    const id = ids[key]!;
    expect((await t.api("PATCH", `/api/v1/nodes/${id}`, { approveVia: true, viaDeviceId: deviceId })).status).toBe(200);
    const pass = `${key}-login-pass`;
    sim.runningLogins[key] = { user: "admin", pass };
    expect((await t.api("PATCH", `/api/v1/nodes/${id}`, { credentials: { user: "admin", pass } })).status).toBe(200);
    sim.units[key]!.reboot(0);
    const r = await t.api("POST", `/api/v1/nodes/${id}/pair`, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
  }
  const boards = () => (sim as unknown as { boardConfigs: Record<string, any> }).boardConfigs;
  return {
    t, sim, deviceId, ids, stations, boards, node, job, runUntil, settled,
    close: async () => {
      sim.close();
      await t.close();
    },
  };
}
