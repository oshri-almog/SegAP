/*
 * HaLow units in config sets (CONFIG-SETS.md 1.5) on a simulated HaLow network (network.ts: an AP on the phone's USB and
 * three 1.9 stations, all paired). The sets are written straight into the database here (services/configsets.ts and its
 * routes save them in the server); the units' side is services/setunits.ts and its routes.
 * - the set's `halow.config` rules; units following the default set get one wave job and are in sync after (a secret
 *   never in clear); a unit following a named set (assigned) or its site's set;
 * - drift (a change made on the unit) is put back by the round; a failure is not retried by itself, only by Sync now;
 * - the key paths a unit's mesh owns are left out; a unit that follows no set.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobDetail, NodeSetState } from "@segap/shared";
import { encrypt } from "../src/crypto.js";
import { checkUnits, halowConfigProblems, nodeSetState, syncUnits, unitRound, unitStates } from "../src/services/setunits.js";
import { startNetwork, USB, type Network } from "./network.js";

type J = Record<string, unknown>;

let net: Network;
let defaultId = "";
let depotId = "";
const EMPTY = { profiles: [], activeProfile: null, networks: [], clients: { blocked: [], fixed: [] }, defaults: {}, schedules: [] };

/** Saves [config] as set [id]'s halow.config: a new revision, as services/configsets.ts does. */
async function saveSet(id: string, config: J): Promise<number> {
  const db = net.t.ctx.db;
  const r = await db.query("UPDATE config_sets SET doc = jsonb_set(doc, '{halow,config}', $2::jsonb), rev = rev + 1, updated_at = now() WHERE id = $1 RETURNING rev, name, doc",
    [id, JSON.stringify(config)]);
  const row = r.rows[0] as { rev: number; name: string; doc: J };
  await db.query("INSERT INTO config_set_revisions (set_id, rev, name, doc, comment) VALUES ($1, $2, $3, $4, 'test')", [id, row.rev, row.name, JSON.stringify(row.doc)]);
  return row.rev;
}
const setDoc = async (id: string) => (await net.t.ctx.db.query("SELECT doc FROM config_sets WHERE id = $1", [id])).rows[0].doc;
const state = async (key: string) => (await net.t.api("GET", `/api/v1/nodes/${net.ids[key]}/config-set`, undefined, "view")).json.state as NodeSetState;
const unitOf = (j: JobDetail, key: string) => j.units.find((u) => u.nodeId === net.ids[key]);

beforeAll(async () => {
  net = await startNetwork("setunits");
  defaultId = (await net.t.ctx.db.query("SELECT id FROM config_sets WHERE is_default")).rows[0].id;
  const r = await net.t.ctx.db.query("INSERT INTO config_sets (name, doc) VALUES ('Depot', $1) RETURNING id", [JSON.stringify({ ...EMPTY, halow: { config: {} } })]);
  depotId = r.rows[0].id;
  await net.t.ctx.db.query("INSERT INTO config_set_revisions (set_id, rev, name, doc) SELECT id, 1, name, doc FROM config_sets WHERE id = $1", [depotId]);
});

afterAll(async () => {
  delete process.env["MGMT_JOB_UNREACHED_S"];
  await net?.close();
});

describe("a set's HaLow unit defaults", () => {
  it("follow the template rules, never a mesh's keys, only keys a unit takes, with the firmware's field rules", () => {
    expect(halowConfigProblems({ sys: { ntp: "pool.example.org" }, wifi: { sta_pass: { $enc: "x" } } })).toEqual([]);
    expect(halowConfigProblems({ "sys.ntp": "pool.example.org" })).toEqual([]);
    const ps = halowConfigProblems({ halow: { ssid: "x", mesh_prio: 2, lan: { ip: "10.0.0.1" } }, sys: { hostname: "a", dns_proxy: "yes" }, rev: "1" });
    expect(ps.join("\n")).toMatch(/halow\.ssid: a HaLow network's settings change only with a network job/);
    expect(ps.join("\n")).toMatch(/halow\.mesh_prio: a mesh's settings change with the mesh/);
    expect(ps.join("\n")).toMatch(/halow\.lan\.ip: a HaLow network's settings/);
    expect(ps.join("\n")).toMatch(/sys\.hostname: each unit needs its own hostname/);
    expect(ps.join("\n")).toMatch(/sys\.dns_proxy: must be true or false/);
    expect(ps.join("\n")).toMatch(/rev: the unit only reports it/);
  });
});

describe("units following a set", () => {
  it("the default set: one wave job (waves of 2, the system's) for the units that differ; in sync after; the secret never in clear", async () => {
    const { t, boards, settled } = net;
    // the units' configurations as the server knows them (read as the unit page does)
    for (const k of [USB, "remote", "sta2", "sta3"]) expect((await t.api("GET", `/api/v1/nodes/${net.ids[k]}/config`, undefined, "view")).status).toBe(200);
    const rev = await saveSet(defaultId, { sys: { ntp: "pool.example.org" }, wifi: { sta_pass: { $enc: encrypt(t.ctx.ring, "depot-uplink-1") } } });
    const check = await checkUnits(t.ctx, defaultId, await setDoc(defaultId));
    expect(check.problems).toEqual([]);
    expect(check.units).toHaveLength(4);
    expect(check.units.every((u) => u.change === "change" && u.paths.join() === "sys.ntp,wifi.sta_pass")).toBe(true);
    const r = await syncUnits(t.ctx, defaultId, { manual: false, userId: null });
    expect(r.jobId).not.toBeNull();
    expect(r.units.map((u) => u.result)).toEqual(["job", "job", "job", "job"]);
    expect((await state("remote")).status).toBe("syncing");
    const j = await settled(r.jobId!);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    expect(j).toMatchObject({ kind: "template", templateId: null, user: null, waveSize: 2 });
    expect(j.params).toMatchObject({ setId: defaultId, setRev: rev, setName: "Default", system: true });
    for (const k of [USB, "remote", "sta2", "sta3"]) {
      expect(boards()[k].sys.ntp).toBe("pool.example.org");
      expect(boards()[k].wifi.sta_pass).toBe("depot-uplink-1");
    }
    expect(JSON.stringify(j)).not.toContain("depot-uplink-1");
    expect(JSON.stringify((await t.api("GET", "/api/v1/audit?limit=500")).json)).not.toContain("depot-uplink-1");
    const states = await unitStates(t.ctx, defaultId);
    expect(states).toHaveLength(4);
    expect(states.every((s) => s.status === "in-sync" && s.via === "default" && s.appliedRev === rev && s.jobId === r.jobId)).toBe(true);
    expect(await state("sta2")).toMatchObject({ mode: "inherit", via: "default", set: { id: defaultId, name: "Default", rev }, status: "in-sync",
      paths: ["sys.ntp", "wifi.sta_pass"], mesh: null });
    // nothing differs any more: the next sync starts no job
    const again = await syncUnits(t.ctx, defaultId, { manual: false, userId: null });
    expect(again.jobId).toBeNull();
    expect(again.units.every((u) => u.result === "unchanged")).toBe(true);
  });

  it("a named set by assignment (admins), and a site's set", async () => {
    const { t, boards, ids, settled } = net;
    await saveSet(depotId, { sys: { tz: "UTC" } });
    expect((await t.api("PUT", `/api/v1/nodes/${ids["sta2"]}/config-set`, { mode: "set", setId: depotId }, "op")).status).toBe(403);
    expect((await t.api("PUT", `/api/v1/nodes/${ids["sta2"]}/config-set`, { mode: "set" })).status).toBe(400);
    const r = await t.api("PUT", `/api/v1/nodes/${ids["sta2"]}/config-set`, { mode: "set", setId: depotId });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.state).toMatchObject({ mode: "set", via: "unit", set: { id: depotId, name: "Depot" }, status: "syncing" });
    const jobId = r.json.state.jobId as string;
    const j = await settled(jobId);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    expect(j.user?.username).toBe("root");
    expect(boards()["sta2"].sys).toMatchObject({ tz: "UTC", ntp: "pool.example.org" });
    expect(await state("sta2")).toMatchObject({ via: "unit", status: "in-sync", paths: ["sys.tz"] });
    const audit = (await t.api("GET", `/api/v1/audit?targetType=node&targetId=${ids["sta2"]}`)).json.entries.map((a: { action: string }) => a.action);
    expect(audit).toContain("node.config-set");
    // its site names the set: the remote unit follows it
    const site = (await t.ctx.db.query("INSERT INTO sites (name) VALUES ('Depot yard') RETURNING id")).rows[0].id;
    await t.ctx.db.query("UPDATE nodes SET site_id = $1 WHERE id = $2", [site, ids["remote"]]);
    await t.ctx.db.query("UPDATE sites SET config_set_id = $1 WHERE id = $2", [depotId, site]);
    expect(await state("remote")).toMatchObject({ mode: "inherit", via: "site", set: { id: depotId }, status: "pending" });
    await unitRound(t.ctx);
    const st = await state("remote");
    expect(st.status).toBe("syncing");
    expect((await settled(st.jobId!)).state).toBe("done");
    expect(boards()["remote"].sys.tz).toBe("UTC");
    expect(await state("remote")).toMatchObject({ via: "site", status: "in-sync" });
    expect((await unitStates(t.ctx, depotId)).map((s) => s.via).sort()).toEqual(["site", "unit"]);
  });

  it("drift: a change made on the unit shows, and the round puts the set's value back", async () => {
    const { t, boards, ids, settled } = net;
    boards()[USB].sys.ntp = "other.example.org";
    // the server reads the unit's configuration (as the unit page does)
    expect((await t.api("GET", `/api/v1/nodes/${ids[USB]}/config`, undefined, "view")).status).toBe(200);
    expect(await state(USB)).toMatchObject({ status: "drift" });
    await unitRound(t.ctx);
    const st = await state(USB);
    expect(st.status).toBe("syncing");
    const j = await settled(st.jobId!);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    expect(unitOf(j, USB)?.paths).toEqual(["sys.ntp"]);
    expect(j.units).toHaveLength(1);
    expect(boards()[USB].sys.ntp).toBe("pool.example.org");
    expect((await state(USB)).status).toBe("in-sync");
  });

  it("a failed change is not retried by itself for the same values, only by Sync now", async () => {
    const { t, sim, boards, ids, settled } = net;
    await saveSet(depotId, { sys: { tz: "Asia/Tokyo" } });
    sim.unreachable.add("sta2");
    process.env["MGMT_JOB_UNREACHED_S"] = "2";
    let j: JobDetail;
    try {
      const r = await syncUnits(t.ctx, depotId, { manual: false, userId: null });
      expect(r.units.map((u) => u.result).sort()).toEqual(["job", "job"]);
      j = await settled(r.jobId!);
    } finally {
      sim.unreachable.delete("sta2");
      delete process.env["MGMT_JOB_UNREACHED_S"];
    }
    expect(j.state).toBe("failed");
    expect(unitOf(j, "sta2")?.state).toBe("failed");
    const failed = await state("sta2");
    expect(failed.status).toBe("failed");
    expect(failed.message).toMatch(/not reached/);
    // the round leaves it alone: same values
    await unitRound(t.ctx);
    expect((await state("sta2")).status).toBe("failed");
    const again = await syncUnits(t.ctx, depotId, { manual: false, userId: null });
    expect(again.jobId).toBeNull();
    expect(again.units.find((u) => u.nodeId === ids["sta2"])?.result).toBe("failed");
    expect(boards()["sta2"].sys.tz).toBe("UTC");
    // Sync now retries it
    const now = await syncUnits(t.ctx, depotId, { nodeIds: [ids["sta2"]!], manual: true, userId: null });
    expect(now.jobId).not.toBeNull();
    expect((await settled(now.jobId!)).state).toBe("done");
    expect(boards()["sta2"].sys.tz).toBe("Asia/Tokyo");
    expect((await state("sta2")).status).toBe("in-sync");
    // the remote unit (the same set, by its site) went through in the first job
    expect(boards()["remote"].sys.tz).toBe("Asia/Tokyo");
  });

  it("leaves out the key paths a unit's mesh owns", async () => {
    const { t, boards, ids, settled } = net;
    const meshDoc = { region: "US", channel: 28, bw: 8, ssid: "mesh-yard", pass: null, open: true, subnet: "192.168.160.0/24", restrictPeers: false, txPower: 15,
      members: [{ nodeId: ids["sta3"], role: "point" }] };
    const m = await t.ctx.db.query("INSERT INTO meshes (name, doc) VALUES ('yard', $1) RETURNING id", [JSON.stringify(meshDoc)]);
    await t.ctx.db.query("INSERT INTO mesh_members (mesh_id, node_id, role) VALUES ($1, $2, 'point')", [m.rows[0].id, ids["sta3"]]);
    await saveSet(defaultId, { sys: { ntp: "pool.example.org", dns_proxy: true }, halow: { tx_power_dbm: 20 } });
    const check = await checkUnits(t.ctx, defaultId, await setDoc(defaultId));
    expect(check.problems).toEqual([]);
    expect(check.units.find((u) => u.nodeId === ids["sta3"])).toMatchObject({ change: "none", paths: [] });
    expect(check.units.find((u) => u.nodeId === ids[USB])).toMatchObject({ change: "change", paths: ["halow.tx_power_dbm", "sys.dns_proxy"] });
    expect(await nodeSetState(t.ctx, ids["sta3"]!)).toMatchObject({ paths: ["sys.ntp"], status: "in-sync", mesh: { name: "yard", role: "point" } });
    const r = await syncUnits(t.ctx, defaultId, { manual: false, userId: null });
    expect(r.units.find((u) => u.nodeId === ids["sta3"])?.result).toBe("unchanged");
    expect((await settled(r.jobId!)).state).toBe("done");
    expect(boards()[USB].halow.tx_power_dbm).toBe(20);
    expect(boards()[USB].sys.dns_proxy).toBe(true);
    expect(boards()["sta3"].halow.tx_power_dbm).toBeUndefined();
    expect(boards()["sta3"].sys.dns_proxy).toBeUndefined();
  });

  it("a unit that follows no set", async () => {
    const { t, ids } = net;
    const r = await t.api("PUT", `/api/v1/nodes/${ids["sta3"]}/config-set`, { mode: "none" });
    expect(r.status).toBe(200);
    expect(r.json.state).toMatchObject({ mode: "none", set: null, via: "none", status: "none", paths: [] });
    expect((await unitStates(t.ctx, defaultId)).map((s) => s.nodeId)).toEqual([ids[USB]]);
    const back = await t.api("PUT", `/api/v1/nodes/${ids["sta3"]}/config-set`, { mode: "inherit" });
    expect(back.json.state).toMatchObject({ mode: "inherit", via: "default", status: "in-sync" });
  });
});
