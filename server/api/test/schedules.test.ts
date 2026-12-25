/*
 * Schedules of config sets end to end, with the clock injected (ctx.now) and the runner ticked by hand: the first
 * check records each window without an edge; a hotspot started and stopped only at its edges (a device whose hotspot
 * already runs is skipped); a network on and off at its edges and in the merge; a profile used in its window and the
 * one used before afterwards; a device offline at an edge gets it when it comes back; the edges audited; the view with
 * the next edge; a schedule switched off is forgotten.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { ScheduleRunner } from "../src/services/schedules.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

type J = Record<string, any>;

let t: TestServer;
let van1: SimAgent;
let van2: SimAgent;
let depot: SimAgent;
let runner: ScheduleRunner;
let setId = "";
const ids = { van1: "", van2: "", depot: "" };
let now = new Date("2026-12-25T07:58:00Z"); // a Friday
const at = async (iso: string) => {
  now = new Date(iso);
  await runner.tick();
};
const groupNamed = (s: SimAgent, name: string) => (s.config["groups"] as J[]).find((g) => g["name"] === name);
const ops = (s: SimAgent, op: string) => s.received.filter((m) => m["t"] === "req" && m["op"] === op).length;
/** The hotspot starts the set's save caused (restarts that make its changes take effect), before any schedule edge. */
let saveStarts = { van1: 0, van2: 0 };
/** The hotspot starts schedule edges caused. */
const edgeStarts = (s: SimAgent, which: "van1" | "van2") => ops(s, "hotspot.start") - saveStarts[which];
const schedules = async () => (await t.api("GET", `/api/v1/config-sets/${setId}/schedules`, undefined, "admin")).json.schedules as J[];
const engine = async (id: string) => (await t.api("GET", `/api/v1/devices/${id}`)).json.device.engine?.state;

async function enroll(name: string, platform?: "openwrt"): Promise<SimAgent> {
  const e = await t.api("POST", "/api/v1/enrollments", { name });
  const s = new SimAgent({ server: t.base, name, intervalS: 3600, ...(platform ? { platform } : {}) });
  await s.enroll(e.json.code);
  await s.connect();
  return s;
}

const sched = (id: string, name: string, target: J, start: string, end: string, enabled = true) =>
  ({ id, name, enabled, target, days: [5], start, end, timezone: "UTC" });

function doc(enabledHotspot = true): J {
  return {
    profiles: [
      { id: "fops000001", name: "Ops", ssid: "Ops", channel: 1, hidden: false, maxClients: 8, strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false },
      { id: "flate00001", name: "Late", ssid: "Late", channel: 11, hidden: false, maxClients: 8, strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false },
    ],
    activeProfile: null,
    networks: [{ id: "fcrew00001", name: "Crew", password: "crew-pass-1", internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "", leaseHours: 12,
      tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, platforms: ["android", "openwrt"] }],
    clients: { blocked: [], fixed: [] },
    defaults: {},
    schedules: [
      sched("fsch000001", "Shift", { kind: "hotspot" }, "08:00", "18:00", enabledHotspot),
      sched("fsch000002", "Crew hour", { kind: "network", network: "fcrew00001" }, "09:00", "10:00"),
      sched("fsch000003", "Late profile", { kind: "profile", profile: "flate00001" }, "12:00", "13:00"),
    ],
    halow: { config: {} },
  };
}

beforeAll(async () => {
  t = await startServer("schedules");
  t.ctx.now = () => now;
  runner = new ScheduleRunner(t.ctx);
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  t.cookies["admin"] = ok.sid!;
  van1 = await enroll("Van 1");
  van2 = await enroll("Van 2");
  depot = await enroll("Depot", "openwrt");
  ids.van1 = van1.opts.deviceId!;
  ids.van2 = van2.opts.deviceId!;
  ids.depot = depot.opts.deviceId!;
  await waitFor(async () => {
    const q = await t.ctx.db.query("SELECT count(*)::int AS n FROM device_set_state WHERE status = 'in-sync'");
    return q.rows[0].n === 3 ? true : null;
  }, "devices in sync with the Default set");
  setId = (await t.api("GET", "/api/v1/config-sets")).json.sets[0].id;
});

afterAll(async () => {
  runner?.stop();
  for (const s of [van1, van2, depot]) s?.close();
  await t?.close();
});

describe("schedules", () => {
  it("are recorded at the first check without an edge; a network's window is part of the merge", async () => {
    const s = await t.api("PUT", `/api/v1/config-sets/${setId}`, { name: "Default", description: "", doc: doc(), baseRev: 1 });
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    // the set's networks and profiles take effect: the phones' running hotspots restart once, the router applies live
    expect(ops(van1, "hotspot.start")).toBe(1);
    expect(ops(van2, "hotspot.start")).toBe(1);
    expect(ops(depot, "hotspot.start")).toBe(0);
    saveStarts = { van1: ops(van1, "hotspot.start"), van2: ops(van2, "hotspot.start") };
    // 07:58: the Crew hour is closed: the network is off on every device
    for (const v of [van1, van2, depot]) expect(groupNamed(v, "Crew")).toMatchObject({ enabled: false });
    // van 1's hotspot is off
    van1.state.engine = "STOPPED";
    van1.sendTel();
    await waitFor(async () => ((await engine(ids.van1)) === "STOPPED" ? true : null), "van 1 stopped");
    await at("2026-12-25T07:58:00Z");
    const rows = (await t.ctx.db.query("SELECT schedule_id, open FROM schedule_state ORDER BY schedule_id")).rows;
    expect(rows).toEqual([{ schedule_id: "fsch000001", open: false }, { schedule_id: "fsch000002", open: false }, { schedule_id: "fsch000003", open: false }]);
    expect(edgeStarts(van1, "van1")).toBe(0);
    const v = await schedules();
    expect(v.find((x) => x.scheduleId === "fsch000001")).toMatchObject({ open: false, nextEdgeAt: "2026-12-25T08:00:00.000Z" });
  });

  it("start the hotspot when the window opens, only where it is off", async () => {
    await at("2026-12-25T08:00:30Z");
    expect(edgeStarts(van1, "van1")).toBe(1);
    expect(van1.state.engine).toBe("RUNNING");
    // the others' hotspots run already
    expect(edgeStarts(van2, "van2")).toBe(0);
    expect(ops(depot, "hotspot.start")).toBe(0);
    const v = (await schedules()).find((x) => x.scheduleId === "fsch000001")!;
    expect(v).toMatchObject({ open: true, lastEdgeAt: "2026-12-25T08:00:00.000Z", nextEdgeAt: "2026-12-25T18:00:00.000Z", reached: 1, waiting: 0 });
    // nothing more while the window stays open, whatever happens to the hotspot
    van1.state.engine = "STOPPED";
    await at("2026-12-25T08:30:00Z");
    expect(edgeStarts(van1, "van1")).toBe(1);
    van1.state.engine = "RUNNING";
    van1.sendTel();
    const audit = (await t.api("GET", "/api/v1/audit?limit=50")).json.entries as J[];
    const edge = audit.find((e) => e.action === "schedule.edge")!;
    expect(edge.user).toBeNull();
    expect(edge.summary).toBe("config set Default: schedule Shift opened (hotspot on): 1 devices reached, 0 waiting (offline), 2 skipped");
  });

  it("turn a network on and off at its edges; a device offline then gets the state when it comes back", async () => {
    await at("2026-12-25T09:00:10Z");
    for (const v of [van1, van2, depot]) expect(groupNamed(v, "Crew")!["enabled"]).toBe(true);
    expect(ops(van1, "network.enable")).toBe(1);
    // the merge agrees: nothing to push, the devices stay in sync
    expect((await t.api("GET", `/api/v1/devices/${ids.van1}/config-set`)).json.state.status).toBe("in-sync");
    van2.close();
    await waitFor(async () => !(await t.api("GET", `/api/v1/devices/${ids.van2}`)).json.device.online || null, "van 2 offline");
    await at("2026-12-25T10:00:05Z");
    expect(groupNamed(van1, "Crew")!["enabled"]).toBe(false);
    expect(groupNamed(depot, "Crew")!["enabled"]).toBe(false);
    expect((await schedules()).find((x) => x.scheduleId === "fsch000002")).toMatchObject({ open: false, reached: 2, waiting: 1 });
    van2 = new SimAgent({ server: t.base, name: "Van 2", intervalS: 3600, deviceId: ids.van2, token: van2.opts.token! });
    await van2.connect();
    // a new simulated app starts from its own configuration: the set comes back with the network off
    await waitFor(() => (groupNamed(van2, "Crew")?.["enabled"] === false ? true : null), "van 2 has Crew off");
    await waitFor(async () => ((await schedules()).find((x) => x.scheduleId === "fsch000002")!.waiting === 0 ? true : null), "van 2 caught up");
  });

  it("use a profile in its window, and the one used before afterwards", async () => {
    van1.state.profileId = "p2";
    van1.config = { ...van1.config, activeProfile: "p2" };
    van1.event("config.changed", { rev: van1.configRev, config: van1.config });
    await waitFor(async () => {
      const r = await t.ctx.db.query("SELECT config->>'activeProfile' AS a FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1", [ids.van1]);
      return r.rows[0]?.a === "p2" ? true : null;
    }, "van 1 on p2");
    await at("2026-12-25T12:00:30Z");
    expect(van1.config["activeProfile"]).toBe("flate00001");
    expect(depot.config["activeProfile"]).toBe("flate00001");
    expect(van1.config["ssid"]).toBe("Late");
    expect((await t.api("GET", `/api/v1/devices/${ids.van1}/config-set`)).json.state.status).toBe("in-sync");
    await at("2026-12-25T13:00:30Z");
    expect(van1.config["activeProfile"]).toBe("p2");
    expect(depot.config["activeProfile"]).toBe("p1");
  });

  it("stop the hotspot when the window closes; a device offline then gets it when it comes back", async () => {
    van2.close();
    await waitFor(async () => !(await t.api("GET", `/api/v1/devices/${ids.van2}`)).json.device.online || null, "van 2 offline");
    await at("2026-12-25T18:00:20Z");
    expect(ops(van1, "hotspot.stop")).toBe(1);
    expect(ops(depot, "hotspot.stop")).toBe(1);
    expect((await schedules()).find((x) => x.scheduleId === "fsch000001")).toMatchObject({ open: false, reached: 2, waiting: 1,
      nextEdgeAt: "2027-01-01T08:00:00.000Z" });
    van2 = new SimAgent({ server: t.base, name: "Van 2", intervalS: 3600, deviceId: ids.van2, token: van2.opts.token! });
    await van2.connect();
    await waitFor(() => (van2.state.engine === "STOPPED" ? true : null), "van 2's hotspot stopped at its hello");
    // the server records it once the phone answered
    const audit = await waitFor(async () => {
      const a = (await t.api("GET", "/api/v1/audit?limit=100")).json.entries as J[];
      return a.some((e) => e.action === "schedule.catchup" && e.targetId === ids.van2 && /Shift.*hotspot off.*done/.test(e.summary)) ? a : null;
    }, "the catch-up audited");
    expect(audit.filter((e) => e.action === "schedule.edge")).toHaveLength(6);
  });

  it("forget a schedule switched off", async () => {
    const cur = await t.api("GET", `/api/v1/config-sets/${setId}`);
    const s = await t.api("PUT", `/api/v1/config-sets/${setId}`, { name: "Default", description: "", doc: { ...doc(false), networks: cur.json.set.doc.networks }, baseRev: cur.json.set.rev });
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    await at("2026-12-25T18:10:00Z");
    const rows = (await t.ctx.db.query("SELECT schedule_id FROM schedule_state ORDER BY schedule_id")).rows.map((r) => r.schedule_id);
    expect(rows).toEqual(["fsch000002", "fsch000003"]);
    expect((await schedules()).find((x) => x.scheduleId === "fsch000001")).toMatchObject({ enabled: false, open: false, nextEdgeAt: null });
  });
});
