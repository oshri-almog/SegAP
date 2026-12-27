/*
 * HaLow meshes end to end (CONFIG-SETS.md section 2) on a simulated HaLow network (network.ts: an AP on the phone's USB
 * and three 1.9 stations, all paired; the simulator forms an 802.11s mesh once the USB board runs a mesh mode). Unit
 * timers run 50 ms per second.
 * - a mesh of 2 gateways (the USB board and a station) and 2 points: created, planned, refused while a guard rule is
 *   not acknowledged, applied as one job (the points first with the longer timer, the gateways last, confirmed
 *   gateways first), its revision applied; the password never in clear;
 * - the live view from the units' `halow.mesh`; a point's Use gateway / Auto; Use refused in a job;
 * - a member that does not come back: nothing is confirmed, the job fails and every member goes back by itself.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HalowNetworkSummary, JobDetail, MeshLive, MeshPlan, MeshSummary, MeshView } from "@segap/shared";
import { startNetwork, USB, type Network } from "./network.js";

let net: Network;
let meshId = "";
let pass = "";
const unitOf = (j: JobDetail, key: string) => j.units.find((u) => u.nodeId === net.ids[key])!;

const doc = (over: Record<string, unknown> = {}) => ({
  region: "US", channel: 28, bw: 8, ssid: "mesh-field", pass: { generate: true }, open: false, subnet: "192.168.150.0/24", restrictPeers: false,
  members: [
    { nodeId: net.ids[USB], role: "gateway" }, { nodeId: net.ids["sta2"], role: "gateway" },
    { nodeId: net.ids["remote"], role: "point" }, { nodeId: net.ids["sta3"], role: "point" },
  ],
  ...over,
});
const mesh = async () => (await net.t.api("GET", `/api/v1/meshes/${meshId}`, undefined, "view")).json.mesh as MeshView;
const live = async () => (await net.t.api("GET", `/api/v1/meshes/${meshId}/live`, undefined, "view")).json as MeshLive;

beforeAll(async () => {
  net = await startNetwork("meshes");
});

afterAll(async () => {
  await net?.close();
});

describe("a mesh of two gateways and two points", () => {
  it("lists the access point with its stations among the HaLow networks", async () => {
    const r = await net.t.api("GET", "/api/v1/halow-networks", undefined, "view");
    expect(r.status).toBe(200);
    const nets = r.json.networks as HalowNetworkSummary[];
    expect(nets).toHaveLength(1);
    expect(nets[0]).toMatchObject({ kind: "ap", id: net.ids[USB], name: "halow-router-dd60", ssid: "halow-lab" });
    expect(nets[0]!.units.map((u) => u.role).sort()).toEqual(["ap", "station", "station", "station"]);
  });

  it("is created by admins, the password generated and shown masked; a unit is a member of one mesh only", async () => {
    const { t } = net;
    expect((await t.api("POST", "/api/v1/meshes", { name: "field mesh", doc: doc() }, "op")).status).toBe(403);
    const r = await t.api("POST", "/api/v1/meshes", { name: "field mesh", description: "the depot yard", doc: doc() });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const m = r.json.mesh as MeshView;
    meshId = m.id;
    expect(m).toMatchObject({ name: "field mesh", rev: 1, appliedRev: null, status: "never", members: 4, gateways: 2, points: 2, subnet: "192.168.150.0/24" });
    expect(m.doc.pass).toBe("••••••");
    expect(m.plan.ok, JSON.stringify(m.plan)).toBe(true);
    const gw = (key: string) => m.plan.units.find((u) => u.nodeId === net.ids[key])!;
    expect(gw(USB)).toMatchObject({ role: "gateway", gw: 1, ip: "192.168.150.1", pool: ["192.168.150.100", "192.168.150.124"] });
    expect(gw("sta2")).toMatchObject({ role: "gateway", gw: 2, ip: "192.168.150.2", pool: ["192.168.150.125", "192.168.150.149"] });
    expect(gw("remote").changes).toEqual(expect.arrayContaining(["halow.mode", "halow.mesh_select", "halow.ssid", "halow.pass"]));
    // the stored password: encrypted
    const row = await t.ctx.db.query("SELECT doc FROM meshes WHERE id = $1", [meshId]);
    expect(row.rows[0].doc.pass).toHaveProperty("$enc");
    // the list, a name taken, a unit in another mesh
    expect(((await t.api("GET", "/api/v1/meshes", undefined, "view")).json.meshes as MeshSummary[]).map((x) => x.name)).toEqual(["field mesh"]);
    expect((await t.api("POST", "/api/v1/meshes", { name: "Field Mesh", doc: doc({ members: [] }) })).status).toBe(409);
    const taken = await t.api("POST", "/api/v1/meshes", { name: "north", doc: doc({ members: [{ nodeId: net.ids["sta3"], role: "gateway" }] }) });
    expect(taken.status).toBe(409);
    expect(taken.json.error.message).toMatch(/halow-sta-3 is in mesh field mesh/);
  });

  it("warns of a point that a gateway's device is not approved for", async () => {
    const { t } = net;
    const w = async () => (await mesh()).plan.units.find((u) => u.nodeId === net.ids["remote"])!.warnings.filter((x) => x.includes("is not approved for it: while"));
    expect(await w()).toEqual([]);
    const kept = (await t.ctx.db.query("DELETE FROM node_trust WHERE node_id = $1 RETURNING *", [net.ids["remote"]])).rows;
    const site = (await t.ctx.db.query("SELECT site_id FROM nodes WHERE id = $1", [net.ids["remote"]])).rows[0].site_id;
    await t.ctx.db.query("UPDATE nodes SET site_id = NULL WHERE id = $1", [net.ids["remote"]]);
    // the phone's next report approves it again (the first phone that reaches a unit nobody is approved for)
    let got = await w();
    for (let i = 0; i < 20 && !got.length; i++) {
      await t.ctx.db.query("DELETE FROM node_trust WHERE node_id = $1", [net.ids["remote"]]);
      got = await w();
    }
    expect(got).toHaveLength(1);
    await t.ctx.db.query("UPDATE nodes SET site_id = $2 WHERE id = $1", [net.ids["remote"], site]);
    await t.ctx.db.query("DELETE FROM node_trust WHERE node_id = $1", [net.ids["remote"]]);
    for (const r of kept) {
      const k = Object.keys(r);
      await t.ctx.db.query(`INSERT INTO node_trust (${k.join(",")}) VALUES (${k.map((_, i) => `$${i + 1}`).join(",")}) ON CONFLICT (node_id, device_id) DO UPDATE SET source = excluded.source`, k.map((x) => r[x]));
    }
    expect(await w()).toEqual([]);
  });

  it("previews a document (nothing saved) and refuses an apply until its guard rules are acknowledged", async () => {
    const { t } = net;
    const bad = (await t.api("POST", `/api/v1/meshes/${meshId}/plan`, { doc: doc({ channel: 3, pass: "••••••" }) })).json as MeshPlan;
    expect(bad.ok).toBe(false);
    expect(bad.problems).toContain("channel 3 at 8 MHz is not in region US's table");
    const plan = (await t.api("POST", `/api/v1/meshes/${meshId}/plan`, { doc: doc({ pass: "••••••" }) })).json as MeshPlan;
    expect(plan.ok, JSON.stringify(plan)).toBe(true);
    expect(plan.timers).toEqual({ gateway: 240, point: 480 });
    expect(plan.guard!.map((g) => g.rule).sort()).toEqual(["halow-ap", "halow-bases", "halow-mesh", "halow-radio"]);
    // the phone routes the mesh's subnet behind its USB board: no warning; another subnet: the USB gateway warns
    const usbOf = (p: MeshPlan) => p.units.find((u) => u.nodeId === net.ids[USB])!;
    expect(usbOf(plan).warnings.filter((w) => w.includes("does not route"))).toEqual([]);
    const other = (await t.api("POST", `/api/v1/meshes/${meshId}/plan`, { doc: doc({ pass: "••••••", subnet: "192.168.177.0/24" }) })).json as MeshPlan;
    expect(usbOf(other).warnings.find((w) => w.includes("does not route 192.168.177.0/24")), JSON.stringify(usbOf(other).warnings)).toBeTruthy();
    expect(other.units.filter((u) => u.nodeId !== net.ids[USB]).every((u) => !u.warnings.some((w) => w.includes("does not route")))).toBe(true);
    expect((await mesh()).rev).toBe(1);
    const r = await t.api("POST", `/api/v1/meshes/${meshId}/apply`, {});
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("guard_unacknowledged");
    expect((await t.api("POST", `/api/v1/meshes/${meshId}/apply`, {}, "op")).status).toBe(403);
  });

  it("applies: the points first with the longer timer, the gateways last (the USB board last of all), gateways confirmed first", async () => {
    const { t, sim, boards, ids, settled } = net;
    const before = sim.httpCalls.length;
    const r = await t.api("POST", `/api/v1/meshes/${meshId}/apply`, { acknowledge: ["halow-radio", "halow-mesh", "halow-bases", "halow-ap"], comment: "first mesh" });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const jobId = r.json.jobId as string;
    expect((await mesh()).status).toBe("applying");
    // a point in the job: no Use meanwhile
    const use = await t.api("POST", `/api/v1/meshes/${meshId}/units/${ids["remote"]}/use`, { gw: "2" }, "op");
    expect(use.status).toBe(409);
    expect(use.json.error.code).toBe("node_in_job");
    const j = await settled(jobId);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    expect(j.kind).toBe("mesh");
    for (const k of ["remote", "sta3"]) expect(unitOf(j, k)).toMatchObject({ role: "station", wave: 0, state: "confirmed", confirmS: 480 });
    for (const k of [USB, "sta2"]) expect(unitOf(j, k)).toMatchObject({ role: "ap", wave: 1, state: "confirmed", confirmS: 240 });
    expect(unitOf(j, USB).seq).toBe(1);
    // the boards
    pass = boards()[USB].halow.pass;
    expect(pass).toHaveLength(24);
    expect(boards()[USB].halow).toMatchObject({ mode: "mesh_gw", mesh_gw_id: 1, ssid: "mesh-field", pass,
      lan: { ip: "192.168.150.1", dhcp: true, dhcp_start: "192.168.150.100", dhcp_end: "192.168.150.124", nat: true } });
    expect(boards()["sta2"].halow).toMatchObject({ mode: "mesh_gw", mesh_gw_id: 2, pass, lan: { ip: "192.168.150.2", dhcp_start: "192.168.150.125", nat: true } });
    expect(boards()["sta2"].sys.dns_proxy).toBe(true);
    for (const k of ["remote", "sta3"]) {
      expect(boards()[k].halow).toMatchObject({ mode: "mesh_point", ssid: "mesh-field", pass, channel: 28, bw: 8, mesh_select: "auto", mesh_failback_s: 60, fail_s: 40 });
    }
    expect((await net.node(ids["sta2"]!)).ip).toBe("192.168.150.2");
    // the order on the wire: every point's change before the gateways', the USB board's last; confirms: the gateways first
    const calls = sim.httpCalls.slice(before);
    const posts = calls.filter((x) => x["path"] === "/api/config" && x["method"] === "POST");
    const who = (x: Record<string, unknown>) => {
      const tg = x["target"] as { serial?: string; ip?: string };
      return tg.serial === USB ? USB : tg.ip === "192.168.150.100" ? "remote" : tg.ip === "192.168.150.103" ? "sta3" : "sta2";
    };
    expect(posts.map(who)).toEqual(["remote", "sta3", "sta2", USB]);
    const confirms = calls.filter((x) => x["path"] === "/api/config/confirm").map(who);
    expect(confirms.slice(0, 2).sort()).toEqual([USB, "sta2"].sort());
    // the password: never in clear on the wire, in the job, in the audit log, in the mesh's view
    for (const x of posts) expect(String(x["body"])).not.toContain(pass);
    expect(JSON.stringify(j)).not.toContain(pass);
    expect(JSON.stringify((await t.api("GET", "/api/v1/audit?limit=500")).json)).not.toContain(pass);
    expect(JSON.stringify(await mesh())).not.toContain(pass);
    // the mesh runs its revision
    expect(await mesh()).toMatchObject({ appliedRev: 1, status: "applied", jobId });
    const audit = (await t.api("GET", `/api/v1/audit?targetType=mesh&targetId=${meshId}`)).json.entries.map((a: { action: string }) => a.action);
    expect(audit).toEqual(expect.arrayContaining(["mesh.create", "mesh.apply", "mesh.applied"]));
    // the HaLow networks: the mesh (the AP is gone)
    const nets = (await t.api("GET", "/api/v1/halow-networks", undefined, "view")).json.networks as HalowNetworkSummary[];
    expect(nets.map((n) => n.kind)).toEqual(["mesh"]);
    expect(nets[0]).toMatchObject({ id: meshId, ssid: "mesh-field", channel: 28, bw: 8 });
  });

  it("shows each member's role, the gateways it hears and the one it uses", async () => {
    const l = await live();
    const of = (key: string) => l.units.find((u) => u.nodeId === net.ids[key])!;
    expect(of(USB)).toMatchObject({ role: "gateway", reportedMode: "mesh_gw", online: true });
    expect(of(USB).heard.map((h) => h.gw)).toEqual([2]);
    for (const k of ["remote", "sta3"]) {
      expect(of(k)).toMatchObject({ role: "point", reportedMode: "mesh_point", selectedGw: 1, manual: false, conflicts: [] });
      expect(of(k).heard).toEqual([{ gw: 1, ip: "192.168.150.1", internet: true, prio: 5 }, { gw: 2, ip: "192.168.150.2", internet: true, prio: 5 }]);
      expect(of(k).statusAt).not.toBeNull();
    }
  });

  it("a point uses another gateway until Auto (operators); a gateway chooses none", async () => {
    const { t, ids } = net;
    expect((await t.api("POST", `/api/v1/meshes/${meshId}/units/${ids["remote"]}/use`, { gw: "2" }, "view")).status).toBe(403);
    const r = await t.api("POST", `/api/v1/meshes/${meshId}/units/${ids["remote"]}/use`, { gw: "2" }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    let l = await live();
    expect(l.units.find((u) => u.nodeId === ids["remote"])).toMatchObject({ selectedGw: 2, manual: true });
    expect(l.units.find((u) => u.nodeId === ids["sta3"])).toMatchObject({ selectedGw: 1, manual: false });
    expect((await t.api("POST", `/api/v1/meshes/${meshId}/units/${ids["remote"]}/use`, { gw: "auto" }, "op")).status).toBe(200);
    l = await live();
    expect(l.units.find((u) => u.nodeId === ids["remote"])).toMatchObject({ selectedGw: 1, manual: false });
    const g = await t.api("POST", `/api/v1/meshes/${meshId}/units/${ids["sta2"]}/use`, { gw: "1" }, "op");
    expect(g.status).toBe(409);
    expect((await t.api("POST", `/api/v1/meshes/${meshId}/units/${ids["sta2"]}/use`, { gw: "5" }, "op")).status).toBe(400);
    const audit = (await t.api("GET", `/api/v1/audit?targetType=node&targetId=${ids["remote"]}`)).json.entries.map((a: { action: string }) => a.action);
    expect(audit.filter((a: string) => a === "node.mesh-use")).toHaveLength(2);
  });

  it("shows drift when a member no longer runs the applied revision (changed on the unit)", async () => {
    const { t, ids } = net;
    // the unit's stored configuration differs from the plan (as after a change made on the unit)
    const row = await t.ctx.db.query(
      `INSERT INTO node_configs (node_id, rev, rev_id, config, source, comment)
         SELECT node_id, rev || '-drift', rev_id || '-drift', jsonb_set(config, '{halow,mesh_failback_s}', '120'::jsonb), 'node', 'drift test'
           FROM node_configs WHERE node_id = $1 ORDER BY id DESC LIMIT 1 RETURNING id`, [ids["remote"]]);
    const m = await mesh();
    expect(m.status).toBe("drift");
    expect(m.plan.units.find((u) => u.nodeId === ids["remote"])!.changes).toContain("halow.mesh_failback_s");
    const list = (await t.api("GET", "/api/v1/meshes", undefined, "view")).json.meshes as { id: string; status: string }[];
    expect(list.find((x) => x.id === meshId)!.status).toBe("drift");
    // back as the plan has it: applied again
    await t.ctx.db.query("DELETE FROM node_configs WHERE id = $1", [row.rows[0].id]);
    expect((await mesh()).status).toBe("applied");
  });

  it("warns of a unit that is no member (any more) but runs the mesh", async () => {
    const { t, ids } = net;
    const warned = async (over: Record<string, unknown>) =>
      ((await t.api("POST", `/api/v1/meshes/${meshId}/plan`, { doc: doc({ pass: "••••••", ...over }) })).json as MeshPlan).warnings.filter((w) => w.includes("is not a member but runs"));
    const without = doc().members.filter((m) => m.nodeId !== ids["sta2"]);
    expect(await warned({})).toEqual([]);
    expect(await warned({ members: without })).toEqual([expect.stringMatching(/^halow-sta-2 is not a member.*points can still use it/)]);
    // another password: it can't join any more
    expect(await warned({ members: without, pass: "another-pass-123" })).toEqual([]);
  });

  it("refuses an edit from an old revision", async () => {
    const r = await net.t.api("PUT", `/api/v1/meshes/${meshId}`, { name: "field mesh", description: "", doc: doc({ pass: "••••••" }), baseRev: 7 });
    expect(r.status).toBe(409);
    expect(r.json.error.details.rev).toBe(1);
  });
});

describe("a member that does not come back", () => {
  it("nothing is confirmed, the job fails, every member goes back by itself; the mesh shows the failure", async () => {
    const { t, sim, boards, ids, runUntil, job, settled } = net;
    const put = await t.api("PUT", `/api/v1/meshes/${meshId}`, { name: "field mesh", description: "", doc: doc({ ssid: "mesh-field-2", pass: "another-pass-99" }), baseRev: 1 });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.mesh).toMatchObject({ rev: 2, appliedRev: 1, status: "changed" });
    expect(put.json.mesh.plan.units.every((u: { changes: string[] }) => [...u.changes].sort().join() === "halow.pass,halow.ssid")).toBe(true);
    const r = await t.api("POST", `/api/v1/meshes/${meshId}/apply`, { acknowledge: ["halow-radio"] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const jobId = r.json.jobId as string;
    // the apply step sends every member its change; then a point never answers again
    await t.ctx.jobs!.tick();
    expect((await job(jobId)).phase).toBe("verifying");
    expect(boards()["sta3"].halow.ssid).toBe("mesh-field-2");
    sim.unreachable.add("sta3");
    const failed = await runUntil(async () => {
      const j = await job(jobId);
      return j.state === "failed" ? j : null;
    }, "job failed");
    expect(failed.message).toMatch(/halow-sta-3/);
    expect(failed.units.every((u) => u.state !== "confirmed")).toBe(true);
    // a Use while the job settles: refused
    expect((await t.api("POST", `/api/v1/meshes/${meshId}/units/${ids["remote"]}/use`, { gw: "1" }, "op")).status).toBe(409);
    // the gateways revert at their timer, the points at theirs
    await runUntil(async () => (boards()[USB].halow.ssid === "mesh-field" && boards()["sta2"].halow.ssid === "mesh-field" ? true : null), "gateways reverted", 40_000);
    await runUntil(async () => (["remote", "sta3"].every((k) => boards()[k].halow.ssid === "mesh-field") ? true : null), "points reverted", 40_000);
    sim.unreachable.delete("sta3");
    const j = await settled(jobId);
    expect(j.state).toBe("failed");
    for (const k of [USB, "sta2", "remote", "sta3"]) expect(unitOf(j, k).state, `${k}: ${unitOf(j, k).message}`).toBe("reverted");
    expect(await mesh()).toMatchObject({ rev: 2, appliedRev: 1, status: "failed" });
    expect(pass).not.toBe("");
    expect(boards()["remote"].halow.pass).toBe(pass);
    // back on the password before: the server knows it again, so the next apply sends the new one
    for (const k of [USB, "remote"]) {
      const c = (await t.api("GET", `/api/v1/nodes/${ids[k]}/config?secrets=1`)).json;
      expect(c.fetchError).toBeUndefined();
      expect(c.config.halow, k).toMatchObject({ ssid: "mesh-field", pass });
    }
    expect((await mesh()).plan!.units.every((u) => u.changes.includes("halow.pass"))).toBe(true);
  });

  it("deletes the mesh: its members keep their configuration", async () => {
    const { t, boards } = net;
    expect((await t.api("DELETE", `/api/v1/meshes/${meshId}`, undefined, "op")).status).toBe(403);
    expect((await t.api("DELETE", `/api/v1/meshes/${meshId}`)).status).toBe(200);
    expect((await t.api("GET", `/api/v1/meshes/${meshId}`, undefined, "view")).status).toBe(404);
    expect((await t.ctx.db.query("SELECT count(*)::int AS n FROM mesh_members")).rows[0].n).toBe(0);
    expect(boards()[USB].halow.mode).toBe("mesh_gw");
  });
});
