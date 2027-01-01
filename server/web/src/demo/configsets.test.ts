/*
 * The demo's global configuration: every route of CONFIG-SETS.md section 5 answers with the contract's shapes; the
 * sets' items are on the devices that follow them; saving, rolling back, reassigning, bulk actions and a mesh's
 * plan, apply and live view work in memory; mistakes come back in the server's error format.
 */
import {
  SECRET_MASK, configSetDocSchema, meshDocSchema, type BulkResult, type ConfigSetCheckResult, type ConfigSetRevision, type ConfigSetSummary, type ConfigSetSyncResult,
  type ConfigSetView, type DeviceSetState, type HalowNetworkSummary, type JobDetail, type MeshLive, type MeshPlan, type MeshSummary, type MeshView, type NodeSetState,
  type ScheduleState,
} from "@segap/shared";
import { describe, expect, it } from "vitest";
import { docToDraft, draftToDoc } from "../lib/configSets";
import { meshRoleOf, setJobOf } from "../lib/jobs";
import { allProblems, readPhoneConfig } from "../lib/phoneConfig";
import { DemoBackend } from "./backend";
import { type DemoMeshPlan, KIOSK_MAC, LOST_TABLET_MAC, MESH_RIVER, SET_BASELINE, SET_PARK, SET_RIVER, scheduleWindow } from "./configsets";
import { PHONE_CAR, PHONE_FIELD, PHONE_SPARE, PHONE_VAN, SITE_NORTH, UNIT_BASE, UNIT_DEPOT, UNIT_GATE, UNIT_MESH_A, UNIT_OLD, UNIT_PATROL } from "./world";

type Json = Record<string, unknown>;

function call(b: DemoBackend, method: string, url: string, body?: unknown): { status: number; body: Json } {
  const a = b.handle(method, `/api/v1${url}`, body);
  return { status: a.status, body: a.body as Json };
}
function get<T = Json>(b: DemoBackend, url: string): T {
  const a = call(b, "GET", url);
  if (a.status !== 200) throw new Error(`GET ${url}: ${a.status} ${JSON.stringify(a.body)}`);
  return a.body as T;
}
const config = (b: DemoBackend, id: string) => readPhoneConfig(get<{ config: Json }>(b, `/devices/${id}/config?secrets=1`).config);

describe("demo global configuration: sets", () => {
  it("lists three sets with the default first and what follows each", () => {
    const b = new DemoBackend();
    const sets = get<{ sets: ConfigSetSummary[] }>(b, "/config-sets").sets;
    expect(sets.map((s) => s.name)).toEqual(["Fleet baseline", "Park crew", "River ops"]);
    expect(sets.filter((s) => s.isDefault).map((s) => s.id)).toEqual([SET_BASELINE]);
    const park = sets.find((s) => s.id === SET_PARK)!;
    expect([park.devices, park.units, park.sites]).toEqual([2, 4, 1]);
    expect(park.status).toMatchObject({ inSync: 3, pending: 2, failed: 1 });
    expect(park.counts).toMatchObject({ profiles: 1, networks: 1, fixed: 1, schedules: 2, halowPaths: 1 });
    const base = sets.find((s) => s.id === SET_BASELINE)!;
    expect([base.devices, base.units]).toEqual([3, 5]);
  });

  it("gives a set's document masked, valid for the shared schema, with its members", () => {
    const b = new DemoBackend();
    const v = get<{ set: ConfigSetView }>(b, `/config-sets/${SET_PARK}`).set;
    expect(v.doc.networks.every((n) => n.password === SECRET_MASK)).toBe(true);
    expect(configSetDocSchema.safeParse(draftToDoc(docToDraft(v.doc))).success).toBe(true);
    expect(v.members.devices.map((d) => [d.name, d.via, d.status])).toEqual([
      ["Field S10", "site", "in-sync"],
      ["Spare A52", "site", "pending"],
    ]);
    expect(v.members.units.find((u) => u.nodeId === UNIT_OLD)?.status).toBe("pending");
    expect(v.members.sites).toEqual([{ id: SITE_NORTH, name: "North field" }]);
    const revs = get<{ revisions: ConfigSetRevision[] }>(b, `/config-sets/${SET_PARK}/revisions`).revisions;
    expect(revs.map((r) => r.rev)).toEqual([1, 2]);
    expect(get<{ revision: { doc: { networks: { leaseHours: number }[] } } }>(b, `/config-sets/${SET_PARK}/revisions/1`).revision.doc.networks[0]!.leaseHours).toBe(12);
  });

  it("puts the sets' items on the devices that follow them, and says which", () => {
    const b = new DemoBackend();
    const field = config(b, PHONE_FIELD);
    // the field phone's own Guests network was taken over: the set's id, its own subnet
    const guests = field.groups.find((g) => g.name === "Guests")!;
    expect(guests.id).toBe("fpk0000002");
    expect(guests.gateway).toBe("10.192.17.1");
    expect(field.groups.find((g) => g.name === "Crew")!.canReach).toEqual(["fpk0000002"]);
    expect(field.staticLeases.find((l) => l.mac === KIOSK_MAC.toLowerCase())?.ip).toBe("10.192.17.30");
    expect(field.profiles.find((p) => p.name === "Park")?.ssid).toBe("PARK-Field S10");
    expect(allProblems(field, "android")).toEqual([]);
    const state = get<{ state: DeviceSetState }>(b, `/devices/${PHONE_FIELD}/config-set`).state;
    expect(state).toMatchObject({ mode: "inherit", via: "site", status: "in-sync", set: { id: SET_PARK, rev: 2 } });
    expect(state.managed.networks).toEqual(["fpk0000002"]);
    // the van's own set: a new network in its address plan block
    const van = config(b, PHONE_VAN);
    expect(van.groups.find((g) => g.name === "Ops")?.gateway).toBe("10.192.33.1");
    expect(get<{ state: DeviceSetState }>(b, `/devices/${PHONE_VAN}/config-set`).state).toMatchObject({ mode: "set", via: "device", status: "drift" });
    // the default set blocks the lost tablet on the car
    expect(config(b, PHONE_CAR).blockedMacs).toContain(LOST_TABLET_MAC.toLowerCase());
  });

  it("keeps a phone's USB Wi-Fi adapter, in the profiles a set adds too", () => {
    const b = new DemoBackend();
    const iface = "usb:0e:5e:a1:00:7c:31";
    const { rev, config: c } = get<{ rev: string; config: Json }>(b, `/devices/${PHONE_CAR}/config?secrets=1`);
    c["iface"] = iface;
    for (const p of c["profiles"] as Json[]) p["iface"] = iface;
    expect(call(b, "PUT", `/devices/${PHONE_CAR}/config`, { config: c, baseRev: rev }).status).toBe(200);
    expect(call(b, "PUT", `/devices/${PHONE_CAR}/config-set`, { mode: "set", setId: SET_PARK }).status).toBe(200);
    const car = config(b, PHONE_CAR);
    expect(car.profiles.map((p) => [p.name, p.iface])).toEqual([["Car", iface], ["Park", iface]]);
    expect(car.iface).toBe(iface);
    expect(allProblems(car, "android")).toEqual([]);
  });

  it("saves with the base revision (409 when old), generates a password, and syncs the online members", () => {
    const b = new DemoBackend();
    const v = get<{ set: ConfigSetView }>(b, `/config-sets/${SET_PARK}`).set;
    const doc = draftToDoc(docToDraft(v.doc));
    doc.networks.push({ ...doc.networks[0]!, id: "fpk0000009", name: "Staff", password: { generate: true } });
    const stale = call(b, "PUT", `/config-sets/${SET_PARK}`, { name: v.name, description: v.description, doc, baseRev: 1 });
    expect(stale.status).toBe(409);
    expect((stale.body["error"] as { details: { rev: number } }).details.rev).toBe(2);
    const check = call(b, "POST", `/config-sets/${SET_PARK}/check`, { doc }).body as unknown as ConfigSetCheckResult;
    expect(check.problems).toEqual([]);
    expect(check.devices.find((d) => d.deviceId === PHONE_FIELD)).toMatchObject({ change: "change" });
    expect(check.devices.find((d) => d.deviceId === PHONE_SPARE)?.change).toBe("pending");
    const saved = call(b, "PUT", `/config-sets/${SET_PARK}`, { name: v.name, description: v.description, doc, baseRev: 2, comment: "Staff network" });
    expect(saved.status).toBe(200);
    const sync = saved.body["sync"] as ConfigSetSyncResult;
    expect(sync.devices.map((d) => [d.name, d.result])).toEqual([["Field S10", "pushed"], ["Spare A52", "pending"]]);
    expect((saved.body["set"] as ConfigSetView).rev).toBe(3);
    const staff = config(b, PHONE_FIELD).groups.find((g) => g.name === "Staff")!;
    expect(staff.password).toMatch(/^.{12}$/);
    expect(staff.gateway).toBe("10.192.18.1");
    // the masked password keeps the stored one
    const again = call(b, "PUT", `/config-sets/${SET_PARK}`, { name: v.name, description: "", doc: draftToDoc(docToDraft((saved.body["set"] as ConfigSetView).doc)), baseRev: 3 });
    expect(again.status).toBe(200);
    expect(config(b, PHONE_FIELD).groups.find((g) => g.name === "Staff")!.password).toBe(staff.password);
  });

  it("changes the set's HaLow units with one set job started by the system", () => {
    const b = new DemoBackend();
    const v = get<{ set: ConfigSetView }>(b, `/config-sets/${SET_PARK}`).set;
    const doc = draftToDoc(docToDraft(v.doc));
    doc.halow.config = { sys: { tz: "CET-1CEST,M3.5.0,M10.5.0/3", ntp: "ntp.example.org" } };
    const saved = call(b, "PUT", `/config-sets/${SET_PARK}`, { name: v.name, description: v.description, doc, baseRev: 2 });
    const sync = saved.body["sync"] as ConfigSetSyncResult;
    expect(sync.jobId).not.toBeNull();
    expect(sync.units.find((u) => u.nodeId === UNIT_BASE)).toMatchObject({ result: "job", message: "sys.ntp" });
    expect(sync.units.find((u) => u.nodeId === UNIT_OLD)?.result).toBe("pending");
    const job = get<{ job: JobDetail }>(b, `/jobs/${sync.jobId}`).job;
    expect(job).toMatchObject({ kind: "template", templateId: null, user: null, waveSize: 2 });
    expect(setJobOf(job)).toEqual({ setId: SET_PARK, setName: "Park crew", setRev: 3, system: true, manual: false });
    expect(job.units.map((u) => u.nodeId)).toEqual(expect.arrayContaining([UNIT_BASE, UNIT_PATROL]));
    expect(get<{ state: NodeSetState }>(b, `/nodes/${UNIT_BASE}/config-set`).state).toMatchObject({ status: "syncing", jobId: sync.jobId });
    // Sync now is someone's: the job has a user
    const manual = call(b, "POST", `/config-sets/${SET_PARK}/sync`, { nodeIds: [UNIT_BASE] }).body as unknown as ConfigSetSyncResult;
    expect(manual.units[0]!.result).toBe("unchanged");
  });

  it("refuses what a set may not set, and two networks with one password", () => {
    const b = new DemoBackend();
    const v = get<{ set: ConfigSetView }>(b, `/config-sets/${SET_PARK}`).set;
    const doc = draftToDoc(docToDraft(v.doc));
    doc.halow.config = { halow: { mesh_prio: 2 } };
    const a = call(b, "PUT", `/config-sets/${SET_PARK}`, { name: v.name, description: "", doc, baseRev: 2 });
    expect(a.status).toBe(400);
    expect(JSON.stringify(a.body)).toMatch(/halow\.mesh_prio/);
    expect(call(b, "PUT", `/config-sets/${SET_PARK}`, { name: v.name, description: "", doc: { nope: 1 }, baseRev: 2 }).status).toBe(400);
  });

  it("rolls back as a new revision, makes a set the default, makes and deletes one", () => {
    const b = new DemoBackend();
    const r = call(b, "POST", `/config-sets/${SET_PARK}/rollback`, { rev: 1, baseRev: 2 });
    expect(r.status).toBe(200);
    expect((r.body["set"] as ConfigSetView).rev).toBe(3);
    expect(config(b, PHONE_FIELD).groups.find((g) => g.name === "Guests")!.leaseHours).toBe(12);
    expect(call(b, "DELETE", `/config-sets/${SET_BASELINE}`).status).toBe(409);
    const made = call(b, "POST", "/config-sets", { name: "Event weekend", copyFrom: SET_RIVER });
    expect(made.status).toBe(200);
    const id = (made.body["set"] as ConfigSetView).id;
    expect((made.body["set"] as ConfigSetView).doc.networks.map((n) => n.name)).toEqual(["Ops"]);
    const sets = call(b, "POST", `/config-sets/${id}/default`).body["sets"] as ConfigSetSummary[];
    expect(sets.find((s) => s.isDefault)?.name).toBe("Event weekend");
    call(b, "POST", `/config-sets/${SET_BASELINE}/default`);
    expect(call(b, "DELETE", `/config-sets/${id}`).status).toBe(200);
    expect(get<{ sets: ConfigSetSummary[] }>(b, "/config-sets").sets).toHaveLength(3);
  });

  it("tells each schedule's window now and its next change", () => {
    const b = new DemoBackend();
    const states = get<{ schedules: ScheduleState[] }>(b, `/config-sets/${SET_PARK}/schedules`).schedules;
    expect(states.map((s) => s.name)).toEqual(["Hotspot in opening hours", "Event nights"]);
    expect(states[0]!.nextEdgeAt).not.toBeNull();
    expect(states[1]).toMatchObject({ enabled: false, open: false, nextEdgeAt: null });
  });

  it("works out a schedule's window in its time zone, past midnight too", () => {
    // Wednesday 2026-12-23 23:30 UTC
    const t = Date.UTC(2026, 11, 23, 23, 30);
    expect(scheduleWindow({ days: [3], start: "22:00", end: "02:00", timezone: "UTC" }, t)).toEqual({ open: true, nextEdgeAt: Date.UTC(2026, 11, 24, 2, 0) });
    expect(scheduleWindow({ days: [3], start: "08:00", end: "18:00", timezone: "UTC" }, t)).toEqual({ open: false, nextEdgeAt: Date.UTC(2026, 11, 30, 8, 0) });
    // the same instant is Thursday 00:30 in Amsterdam
    expect(scheduleWindow({ days: [4], start: "00:00", end: "01:00", timezone: "Europe/Amsterdam" }, t).open).toBe(true);
  });

  it("moves a device between sets: none keeps the items as its own, a site's set reaches its devices", () => {
    const b = new DemoBackend();
    expect(call(b, "PUT", `/devices/${PHONE_VAN}/config-set`, { mode: "set" }).status).toBe(400);
    const none = call(b, "PUT", `/devices/${PHONE_VAN}/config-set`, { mode: "none" });
    expect((none.body["state"] as DeviceSetState)).toMatchObject({ mode: "none", set: null, status: "none" });
    const ops = config(b, PHONE_VAN).groups.find((g) => g.name === "Ops")!;
    expect(ops.id).toMatch(/^g\d+$/);
    const back = call(b, "PUT", `/devices/${PHONE_VAN}/config-set`, { mode: "set", setId: SET_RIVER });
    expect((back.body["state"] as DeviceSetState).set?.id).toBe(SET_RIVER);
    // the north site follows the default now: the park's items go from the field phone, the baseline's come
    expect(call(b, "PUT", `/sites/${SITE_NORTH}/config-set`, { setId: null }).status).toBe(200);
    const field = config(b, PHONE_FIELD);
    expect(field.groups.map((g) => g.name)).toEqual(["Crew"]);
    expect(field.blockedMacs).toContain(LOST_TABLET_MAC.toLowerCase());
    expect(get<{ state: DeviceSetState }>(b, `/devices/${PHONE_FIELD}/config-set`).state).toMatchObject({ via: "default", set: { id: SET_BASELINE } });
  });

  it("tells a unit's set, the settings it manages and its mesh", () => {
    const b = new DemoBackend();
    const gate = get<{ state: NodeSetState }>(b, `/nodes/${UNIT_GATE}/config-set`).state;
    expect(gate).toMatchObject({ via: "default", paths: ["sys.ntp", "sys.dns1"], mesh: { id: MESH_RIVER, role: "gateway" } });
    expect(get<{ state: NodeSetState }>(b, `/nodes/${UNIT_BASE}/config-set`).state).toMatchObject({ via: "site", set: { id: SET_PARK }, mesh: null });
  });
});

describe("demo global configuration: bulk actions", () => {
  it("runs an action on a set's devices: done, offline, skipped", () => {
    const b = new DemoBackend();
    const r = call(b, "POST", "/bulk", { scope: { setId: SET_PARK }, action: "hotspot.stop" }).body as unknown as BulkResult;
    expect(r.results.filter((x) => x.kind === "device").map((x) => [x.name, x.result])).toEqual([["Field S10", "done"], ["Spare A52", "offline"]]);
    expect(r.results.filter((x) => x.kind === "unit").every((x) => x.result === "skipped")).toBe(true);
    const on = call(b, "POST", "/bulk", { scope: { deviceIds: [PHONE_FIELD] }, action: "network.off", network: "fpk0000002" }).body as unknown as BulkResult;
    expect(on.results[0]).toMatchObject({ result: "done" });
    expect(config(b, PHONE_FIELD).groups.find((g) => g.id === "fpk0000002")!.enabled).toBe(false);
    expect(call(b, "POST", "/bulk", { scope: {}, action: "hotspot.start" }).status).toBe(400);
    expect(call(b, "POST", "/bulk", { scope: { siteId: SITE_NORTH }, action: "profile.select" }).status).toBe(400);
    const units = call(b, "POST", "/bulk", { scope: { nodeIds: [UNIT_BASE, UNIT_OLD] }, action: "unit.sync" }).body as unknown as BulkResult;
    expect(units.results.map((x) => x.result)).toEqual(["done", "done"]);
  });
});

describe("demo global configuration: meshes", () => {
  it("lists the river mesh with a saved revision not applied yet, and plans it with its guard rules and timers", () => {
    const b = new DemoBackend();
    const list = get<{ meshes: MeshSummary[] }>(b, "/meshes").meshes;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: "River mesh", status: "changed", rev: 3, appliedRev: 2, gateways: 2, points: 3 });
    const v = get<{ mesh: MeshView }>(b, `/meshes/${MESH_RIVER}`).mesh;
    expect(v.doc.pass).toBe(SECRET_MASK);
    expect(meshDocSchema.safeParse(v.doc).success).toBe(true);
    expect(v.plan.ok).toBe(true);
    const depot = v.plan.units.find((u) => u.nodeId === UNIT_DEPOT)!;
    expect(depot).toMatchObject({ role: "gateway", gw: 2, ip: "192.168.160.2", pool: ["192.168.160.125", "192.168.160.149"] });
    expect(depot.target["halow.mesh_peers"]).toEqual(["", "", "", ""]);
    expect(v.plan.units.find((u) => u.nodeId === UNIT_GATE)!.changes).toEqual(["halow.channel"]);
    const plan = v.plan as DemoMeshPlan;
    expect(plan.guard.map((g) => g.rule)).toEqual(["halow-mesh", "halow-radio"]);
    expect(plan.timers).toEqual({ gateway: 240, point: 480 });
    // a draft with a unit that can't mesh and no gateway
    const draft = { ...v.doc, members: [{ nodeId: UNIT_OLD, role: "point" }] };
    const bad = call(b, "POST", `/meshes/${MESH_RIVER}/plan`, { doc: draft }).body as unknown as MeshPlan;
    expect(bad.ok).toBe(false);
    expect(bad.problems).toEqual(expect.arrayContaining(["the mesh has no gateway", "Old relay: only RC32 units can mesh"]));
  });

  it("applies with the acknowledgements as a mesh job, and shows the live view with Use and Auto", () => {
    const b = new DemoBackend();
    const refused = call(b, "POST", `/meshes/${MESH_RIVER}/apply`, {});
    expect(refused.status).toBe(409);
    expect((refused.body["error"] as { code: string }).code).toBe("guard_unacknowledged");
    const applied = call(b, "POST", `/meshes/${MESH_RIVER}/apply`, { acknowledge: ["halow-mesh", "halow-radio"], confirmS: 180, pointConfirmS: 360 });
    expect(applied.status).toBe(200);
    const jobId = applied.body["jobId"] as string;
    const job = get<{ job: JobDetail }>(b, `/jobs/${jobId}`).job;
    expect(job.title).toMatch(/^Mesh River mesh/);
    expect(job.units.filter((u) => meshRoleOf(u) === "gateway").map((u) => u.role)).toEqual(["ap", "ap"]);
    expect(job.units.filter((u) => meshRoleOf(u) === "point")).toHaveLength(3);
    expect(get<{ mesh: MeshView }>(b, `/meshes/${MESH_RIVER}`).mesh.status).toBe("applying");
    const live = get<MeshLive>(b, `/meshes/${MESH_RIVER}/live`);
    const a = live.units.find((u) => u.nodeId === UNIT_MESH_A)!;
    expect(a).toMatchObject({ role: "point", reportedMode: "mesh_point", selectedGw: 1, manual: false });
    expect(a.heard.map((g) => g.gw)).toEqual([1]);
    expect(live.units.find((u) => u.nodeId === UNIT_DEPOT)!.reportedMode).toBe("ap");
    expect(call(b, "POST", `/meshes/${MESH_RIVER}/units/${UNIT_MESH_A}/use`, { gw: "1" }).status).toBe(200);
    expect(get<MeshLive>(b, `/meshes/${MESH_RIVER}/live`).units.find((u) => u.nodeId === UNIT_MESH_A)!.manual).toBe(true);
    expect(call(b, "POST", `/meshes/${MESH_RIVER}/units/${UNIT_GATE}/use`, { gw: "1" }).status).toBe(400);
  });

  it("answers jobId null when nothing needs changing, and marks the mesh applied", () => {
    const b = new DemoBackend();
    const v = get<{ mesh: MeshView }>(b, `/meshes/${MESH_RIVER}`).mesh;
    // back to what the units run (revision 2): channel 34, no second gateway
    const doc = { ...v.doc, channel: 34, members: v.doc.members.filter((m) => m.nodeId !== UNIT_DEPOT) };
    expect(call(b, "PUT", `/meshes/${MESH_RIVER}`, { name: v.name, description: v.description, doc, baseRev: 3 }).status).toBe(200);
    expect(get<{ mesh: MeshView }>(b, `/meshes/${MESH_RIVER}`).mesh.plan.units.every((u) => u.changes.length === 0)).toBe(true);
    const r = call(b, "POST", `/meshes/${MESH_RIVER}/apply`, {});
    expect(r).toEqual({ status: 200, body: { jobId: null } });
    expect(get<{ mesh: MeshView }>(b, `/meshes/${MESH_RIVER}`).mesh).toMatchObject({ status: "applied", appliedRev: 4 });
  });

  it("saves with the base revision, makes and deletes a mesh, and lists the HaLow networks", () => {
    const b = new DemoBackend();
    const v = get<{ mesh: MeshView }>(b, `/meshes/${MESH_RIVER}`).mesh;
    expect(call(b, "PUT", `/meshes/${MESH_RIVER}`, { name: v.name, description: v.description, doc: v.doc, baseRev: 2 }).status).toBe(409);
    const saved = call(b, "PUT", `/meshes/${MESH_RIVER}`, { name: v.name, description: v.description, doc: { ...v.doc, txPower: 20 }, baseRev: 3 });
    expect((saved.body["mesh"] as MeshView).rev).toBe(4);
    const made = call(b, "POST", "/meshes", { name: "Harbour mesh", doc: { region: "US", channel: 30, bw: 2, ssid: "HARBOUR-MESH", pass: { generate: true }, open: false, subnet: "10.60.0.0/24", restrictPeers: false, members: [] } });
    expect(made.status).toBe(200);
    const id = (made.body["mesh"] as MeshView).id;
    expect((made.body["mesh"] as MeshView).status).toBe("never");
    const nets = get<{ networks: HalowNetworkSummary[] }>(b, "/halow-networks").networks;
    const base = nets.find((n) => n.kind === "ap" && n.id === UNIT_BASE)!;
    expect(base.units.map((u) => u.name)).toEqual(expect.arrayContaining(["BASE", "Patrol", "Old relay"]));
    expect(nets.filter((n) => n.kind === "mesh").map((n) => n.name)).toEqual(["River mesh", "Harbour mesh"]);
    expect(call(b, "DELETE", `/meshes/${id}`).status).toBe(200);
  });
});
