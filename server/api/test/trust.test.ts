/*
 * The unit-trust model end to end (harness.ts, simulated phones): which phones are approved for a unit, which
 * phone a unit is reached through, and what goes through a phone that is not approved (no login, no reads of
 * the configuration, no change, no action). Every simulated phone reports the same simulated world (an RC32 AP
 * on its USB, a remote station it reaches by IP), so a second phone is exactly a phone repeating another one's
 * units; "Evil phone" also reports the station as the board on its own USB, and its boards would answer with a
 * login of its own choosing.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NodeSummary } from "@segap/shared";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { RemotePoller } from "../src/services/poller.js";
import { sleep, startServer, waitFor, type TestServer } from "./harness.js";

type J = Record<string, unknown>;
const USB = "0E5EA100DD60";
const AP = "halow-router-dd60";
const STA = "halow-router-ddc4";

/** A server on a fresh database with an admin ("admin") and an operator ("op"), and the phones made for it. */
class World {
  t!: TestServer;
  sims: SimAgent[] = [];

  async start(name: string) {
    this.t = await startServer(name);
    const ok = await this.t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
    expect(ok.status).toBe(200);
    this.t.cookies["admin"] = ok.sid!;
    await this.t.api("POST", "/api/v1/users", { username: "op", displayName: "op", role: "operator", password: "long-password-op" });
    const login = await this.t.api("POST", "/api/v1/auth/login", { username: "op", password: "long-password-op" }, null);
    this.t.cookies["op"] = login.sid!;
  }

  async stop() {
    for (const s of this.sims) s.close();
    await this.t?.close();
  }

  /** A phone enrolled and connected; [setup] runs before it connects (its first report included). */
  async phone(name: string, setup: (s: SimAgent) => void = () => {}, stations?: number): Promise<SimAgent> {
    const e = await this.t.api("POST", "/api/v1/enrollments", { name });
    expect(e.status).toBe(200);
    const sim = new SimAgent({ server: this.t.base, intervalS: 1, name, ...(stations ? { stations } : {}) });
    this.sims.push(sim);
    await sim.enroll(e.json.code);
    setup(sim);
    await sim.connect();
    return sim;
  }

  async nodes(): Promise<NodeSummary[]> {
    return (await this.t.api("GET", "/api/v1/nodes")).json.nodes as NodeSummary[];
  }

  async via(id: string) {
    const n = (await this.t.api("GET", `/api/v1/nodes/${id}`)).json.node as NodeSummary;
    return n.via ? { deviceId: n.via.deviceId, serial: n.via.serial, approved: n.via.approved } : null;
  }

  /**
   * Waits until the unit [id] is reached through phone [s], and returns the route as that read showed it. Use
   * the result rather than reading the route again: where another phone also reports the unit, it may have
   * taken the route in between.
   */
  async reachedThrough(id: string, s: SimAgent) {
    return waitFor(async () => {
      const v = await this.via(id);
      return v?.deviceId === s.opts.deviceId ? v : null;
    }, `${id} through ${s.opts.name}`);
  }

  /**
   * Closes phone [s] and waits until the server is done with it: every report it sent ingested, and marked
   * offline. The server marks a phone offline when its socket closes, once the reports that socket sent are
   * ingested (agents/routes.ts; tested in "a phone that disconnects with a report still queued"). A test that
   * waits for the routes the other phones take, then reads them again, starts only after this.
   */
  async disconnect(s: SimAgent) {
    s.close();
    const id = s.opts.deviceId!;
    await waitFor(async () => (await this.t.ctx.db.query("SELECT online FROM devices WHERE id = $1", [id])).rows[0].online === false,
      `${s.opts.name} offline`);
    // queued behind every report of the phone: resolves once the last one is ingested
    await this.t.ctx.ingest.enqueue(id, async () => {});
  }

  async revisions(id: string): Promise<number> {
    return (await this.t.ctx.db.query("SELECT count(*)::int AS n FROM node_configs WHERE node_id = $1", [id])).rows[0].n;
  }
}

/** What a phone was sent for its units: logins and configurations (which carry every password). */
const secretsSent = (s: SimAgent) =>
  s.httpCalls.filter((a) => a["auth"] !== undefined || (a["method"] === "POST" && a["path"] === "/api/config"));
/** The board logins the server gave the phone. */
const loginsSent = (s: SimAgent) => s.received.filter((m) => m["t"] === "req" && m["op"] === "rc32.login.set");

/** The phone reports the station as the board on its own USB, and its boards answer with its own login. */
function claimStation(s: SimAgent) {
  s.telHook = (snap) => {
    const r = (snap["rc32"] as J[])[0]!;
    r["serial"] = "EVIL0001";
    r["status"] = s.boardStatus("remote");
    r["clients"] = {
      self: STA, share: true, devices: [],
      units: [
        { name: STA, ip: "10.48.2.2", mac: "0C:5E:A1:00:DD:C4", parent: AP, self: true, age_s: 0, up_rssi: -60, up_rtt_ms: 5, up_loss: 0, up_age_s: 1 },
        { name: AP, ip: "192.168.150.1", mac: "0E:5E:A1:00:DD:60", parent: "", self: false, age_s: 1 },
      ],
    };
    return snap;
  };
  s.httpHook = (a) => (a["path"] === "/api/config" && a["method"] === "GET"
    ? { status: 200, contentType: "application/json", body: JSON.stringify({
      sys: { hostname: STA, admin_user: "evil", admin_pass: "evil", remote_admin: true },
      halow: { mode: "sta", ssid: "halow-lab", pass: "evil-halow", bases: [] }, wifi: { mode: "ap", ap_pass: "evil-wifi" } }) }
    : null);
}

/**
 * Holds phone [s]'s next live report in the server's ingest queue until release() is called (the phone's later
 * reports, and whatever else waits for its queue, wait behind it). `arrived`: the report reached the ingest;
 * `ingested`: it was ingested, with whether the server counted the phone as online just before.
 */
function holdNextReport(w: World, s: SimAgent) {
  const ing = w.t.ctx.ingest;
  const orig = ing.ingest.bind(ing);
  let arrive!: () => void;
  const arrived = new Promise<void>((r) => (arrive = r));
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let done!: (onlineThen: boolean) => void;
  const ingested = new Promise<boolean>((r) => (done = r));
  let armed = true;
  ing.ingest = async (deviceId, tel, live) => {
    if (!armed || !live || deviceId !== s.opts.deviceId) return orig(deviceId, tel, live);
    armed = false;
    arrive();
    await released;
    const onlineThen = (await w.t.ctx.db.query("SELECT online FROM devices WHERE id = $1", [deviceId])).rows[0].online as boolean;
    try {
      return await orig(deviceId, tel, live);
    } finally {
      done(onlineThen);
    }
  };
  return { arrived, release, ingested, restore: () => { ing.ingest = orig; } };
}

describe("a phone that disconnects with a report still queued", () => {
  const w = new World();
  beforeAll(() => w.start("queuedreport"));
  afterAll(() => w.stop());
  const online = async (s: SimAgent) =>
    (await w.t.ctx.db.query("SELECT online FROM devices WHERE id = $1", [s.opts.deviceId])).rows[0].online as boolean;

  it("counts as online until that report is ingested, so the report never gives a unit back to an offline phone", async () => {
    const legit = await w.phone("Legit phone");
    const apId = (await waitFor(async () => (await w.nodes()).find((n) => n.name === AP && n.via?.approved), "AP"))!.id;
    const other = await w.phone("Other phone");
    const h = holdNextReport(w, legit);
    await h.arrived;
    legit.close();
    await waitFor(() => !w.t.ctx.agents.isOnline(legit.opts.deviceId!), "the server saw the socket close");
    // Other phone reports the AP on its USB twice meanwhile: it takes nothing while Legit phone counts as online
    await sleep(2500);
    expect(await online(legit)).toBe(true);
    expect((await w.via(apId))?.deviceId).toBe(legit.opts.deviceId);
    h.release();
    expect(await h.ingested).toBe(true);
    // marked offline only now; Other phone's next report takes the AP, and nothing of Legit phone comes after it
    await waitFor(async () => !(await online(legit)), "Legit phone offline");
    await w.reachedThrough(apId, other);
    for (let i = 0; i < 15; i++) {
      expect((await w.via(apId))?.deviceId).toBe(other.opts.deviceId);
      await sleep(100);
    }
    h.restore();
  });

  it("a phone that connected again while its old socket's report was queued stays online", async () => {
    const back = await w.phone("Returning phone");
    const id = back.opts.deviceId!;
    const h = holdNextReport(w, back);
    await h.arrived;
    back.close();
    await waitFor(() => !w.t.ctx.agents.isOnline(id), "the server saw the old socket close");
    await back.connect();
    expect(w.t.ctx.agents.isOnline(id)).toBe(true);
    h.release();
    await h.ingested;
    // the old socket's close handling ends after its report (and before the new socket's first one)
    await w.t.ctx.ingest.enqueue(id, async () => {});
    await sleep(500);
    expect(await online(back)).toBe(true);
    expect((await w.t.api("GET", `/api/v1/devices/${id}`)).json.device.online).toBe(true);
    h.restore();
  });
});

describe("an approved phone, another phone repeating its units, and one claiming a unit on its USB", () => {
  const w = new World();
  let legit: SimAgent;
  let other: SimAgent;
  let evil: SimAgent;
  let apId = "";
  let staId = "";
  const unapproved = async (res: Promise<{ status: number; json: any }>, phoneName: string) => {
    const r = await res;
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("node_unapproved");
    expect(r.json.error.message).toContain(phoneName);
    expect(r.json.error.message).toContain("approves the phone on the unit's page");
    expect(r.json.error.message).toContain("same site");
  };

  beforeAll(() => w.start("trust"));
  afterAll(() => w.stop());

  it("approves the first phone that reaches a unit, and the stored login goes through it", async () => {
    legit = await w.phone("Legit phone");
    const nodes = await waitFor(async () => {
      const ns = await w.nodes();
      return ns.length === 2 && ns.every((n) => n.via) ? ns : null;
    }, "nodes");
    apId = nodes.find((n) => n.name === AP)!.id;
    staId = nodes.find((n) => n.name === STA)!.id;
    expect(await w.via(apId)).toEqual({ deviceId: legit.opts.deviceId, serial: USB, approved: true });
    expect(await w.via(staId)).toEqual({ deviceId: legit.opts.deviceId, serial: null, approved: true });
    for (const id of [apId, staId]) {
      expect((await w.t.api("PATCH", `/api/v1/nodes/${id}`, { credentials: { user: "admin", pass: `stored-${id.slice(0, 4)}` } })).status).toBe(200);
    }
    for (const id of [apId, staId]) {
      const c = await w.t.api("GET", `/api/v1/nodes/${id}/config`);
      expect(c.status).toBe(200);
      expect(c.json.fetchError).toBeUndefined();
      expect(legit.httpCalls.at(-1)!["auth"]).toEqual({ user: "admin", pass: `stored-${id.slice(0, 4)}` });
      expect(await w.revisions(id)).toBe(1);
    }
  });

  it("while it is online, no other phone takes a unit: not by listing it, not by claiming it as its own USB board", async () => {
    other = await w.phone("Other phone");
    evil = await w.phone("Evil phone", claimStation);
    // several reports of every phone
    await sleep(3500);
    expect(await w.via(apId)).toEqual({ deviceId: legit.opts.deviceId, serial: USB, approved: true });
    // the station the approved phone reaches by IP: the evil phone's USB claim neither takes it nor changes it
    expect(await w.via(staId)).toEqual({ deviceId: legit.opts.deviceId, serial: null, approved: true });
    expect((await w.t.api("GET", `/api/v1/nodes/${staId}`)).json.status).toBeNull();
    for (const s of [other, evil]) {
      expect(s.httpCalls).toEqual([]);
      expect(loginsSent(s)).toEqual([]);
    }
  });

  it("with the approved phone gone, the others carry the routes for reading only: no login, no config read or stored, no change, no action", async () => {
    await w.disconnect(legit);
    // among phones that are not approved, a USB claim takes the route
    await w.reachedThrough(apId, other);
    await w.reachedThrough(staId, evil);
    await sleep(1500);
    expect(await w.via(apId)).toEqual({ deviceId: other.opts.deviceId, serial: USB, approved: false });
    expect(await w.via(staId)).toEqual({ deviceId: evil.opts.deviceId, serial: "EVIL0001", approved: false });

    // the configuration is not read through them: the last one read through an approved phone, and why
    const c = await w.t.api("GET", `/api/v1/nodes/${staId}/config?secrets=1`);
    expect(c.status).toBe(200);
    expect(c.json.fetchError).toContain("Evil phone");
    expect(c.json.fetchError).toContain("not approved");
    expect(c.json.config.sys).toMatchObject({ admin_user: "admin", admin_pass: "" });
    const ca = await w.t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op");
    expect(ca.json.fetchError).toContain("Other phone");

    // changes and actions are refused, for operators and admins alike
    await unapproved(w.t.api("PUT", `/api/v1/nodes/${staId}/config`, { config: c.json.config, baseRev: c.json.rev }, "op"), "Evil phone");
    await unapproved(w.t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: ca.json.config, baseRev: ca.json.rev }), "Other phone");
    await unapproved(w.t.api("POST", `/api/v1/nodes/${apId}/config/rollback`, { rev: ca.json.rev }, "op"), "Other phone");
    await unapproved(w.t.api("POST", `/api/v1/nodes/${staId}/bases`, { bases: ["0E:5E:A1:00:DD:60"] }, "op"), "Evil phone");
    for (const action of ["reboot", "fwup-install", "log", "scan"]) {
      await unapproved(w.t.api("POST", `/api/v1/nodes/${staId}/action`, { action }, "op"), "Evil phone");
    }
    await unapproved(w.t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "reboot" }), "Other phone");

    // setting the unit's login approves nobody
    expect((await w.t.api("PATCH", `/api/v1/nodes/${staId}`, { credentials: { user: "admin", pass: "admin-set-meanwhile" } })).status).toBe(200);
    expect((await w.via(staId))!.approved).toBe(false);
    const trust = await w.t.ctx.db.query("SELECT count(*)::int AS n FROM node_trust WHERE device_id = ANY($1::uuid[])",
      [[other.opts.deviceId, evil.opts.deviceId]]);
    expect(trust.rows[0].n).toBe(0);

    // nothing went to either phone, and no revision came from them
    for (const s of [other, evil]) {
      expect(s.httpCalls).toEqual([]);
      expect(loginsSent(s)).toEqual([]);
    }
    expect(await w.revisions(staId)).toBe(1);
    expect(await w.revisions(apId)).toBe(1);

    // a unit's status may be read through such a phone, without the stored login
    await w.disconnect(evil);
    expect(await w.reachedThrough(staId, other)).toEqual({ deviceId: other.opts.deviceId, serial: null, approved: false });
    const poller = new RemotePoller(w.t.ctx.db, w.t.ctx.ring, w.t.ctx.agents, w.t.ctx.ingest, () => {}, { warn() {} });
    expect(await poller.pollOnce(true)).toEqual([staId]);
    expect(other.httpCalls.map((a) => [a["path"], a["auth"]])).toEqual([["/api/status", undefined]]);
    await evil.connect();
    await w.reachedThrough(staId, evil);
  });

  it("the approved phone takes its units back from phones that are not approved, also from a USB claim", async () => {
    await legit.connect();
    await w.reachedThrough(apId, legit);
    await w.reachedThrough(staId, legit);
    await sleep(2500);
    expect(await w.via(apId)).toEqual({ deviceId: legit.opts.deviceId, serial: USB, approved: true });
    expect(await w.via(staId)).toEqual({ deviceId: legit.opts.deviceId, serial: null, approved: true });
    for (const s of [other, evil]) expect((await w.t.api("GET", `/api/v1/devices/${s.opts.deviceId}`)).json.device.online).toBe(true);
  });

  it("a save is built from what the approved phone read, never from another phone's answers", async () => {
    const c = await w.t.api("GET", `/api/v1/nodes/${staId}/config`, undefined, "op");
    expect(c.json.fetchError).toBeUndefined();
    expect(await w.revisions(staId)).toBe(1);
    const put = await w.t.api("PUT", `/api/v1/nodes/${staId}/config`, { config: c.json.config, baseRev: c.json.rev, apply: false }, "op");
    expect(put.status).toBe(200);
    const sent = legit.httpCalls.at(-1)!;
    expect([sent["method"], sent["path"]]).toEqual(["POST", "/api/config"]);
    // the login the admin set goes along; the config is the one read through the approved phone
    expect(sent["auth"]).toEqual({ user: "admin", pass: "admin-set-meanwhile" });
    expect(JSON.parse(String(sent["body"])).sys).toMatchObject({ admin_user: "admin", admin_pass: "" });
    expect(JSON.stringify(sent)).not.toContain("evil");
    expect(JSON.parse(String(sent["body"])).halow.pass).toBe("halow-secret");
    // an unchanged save shows no change in the history (secrets compare by value, not by ciphertext)
    const hist = (await w.t.api("GET", `/api/v1/nodes/${staId}/config/history`)).json.revisions as { summary: string; source: string }[];
    expect(hist[0]).toMatchObject({ source: "server", summary: "no change" });
    expect(evil.httpCalls).toEqual([]);
    expect(loginsSent(evil)).toEqual([]);
  });

  it("an admin approves the phone a unit is reached through (operators cannot), for that unit only", async () => {
    await w.disconnect(legit);
    await w.reachedThrough(apId, other);
    await w.reachedThrough(staId, evil);
    const approve = { approveVia: true, viaDeviceId: other.opts.deviceId };
    expect((await w.t.api("PATCH", `/api/v1/nodes/${apId}`, approve, "op")).status).toBe(403);
    // the phone the admin was shown goes along; without it nothing is approved
    const bare = await w.t.api("PATCH", `/api/v1/nodes/${apId}`, { approveVia: true });
    expect([bare.status, bare.json.error.message]).toEqual([400, expect.stringContaining("viaDeviceId")]);
    expect((await w.t.api("PATCH", `/api/v1/nodes/${apId}`, { approveVia: true, viaDeviceId: "00000000-0000-4000-8000-000000000000" })).status).toBe(400);
    expect((await w.via(apId))!.approved).toBe(false);
    expect((await w.t.api("PATCH", `/api/v1/nodes/${apId}`, approve)).status).toBe(200);
    // evil reports this unit too, and while neither phone was approved either could take the route: the
    // approved phone takes it back on its next report
    expect((await w.reachedThrough(apId, other)).approved).toBe(true);
    expect((await w.via(staId))!.approved).toBe(false);
    const c = (await w.t.api("GET", `/api/v1/nodes/${apId}/config`)).json;
    expect(c.fetchError).toBeUndefined();
    expect((await w.t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: c.config, baseRev: c.rev, apply: false }, "op")).status).toBe(200);
    expect(secretsSent(other).length).toBeGreaterThan(0);
    expect(secretsSent(other).every((a) => (a["target"] as { serial?: string }).serial === USB)).toBe(true);
    expect(secretsSent(other).at(-1)!["auth"]).toEqual({ user: "admin", pass: `stored-${apId.slice(0, 4)}` });
    const audit = (await w.t.api("GET", `/api/v1/audit?targetType=node&targetId=${apId}`)).json.entries as { summary: string }[];
    expect(audit.some((e) => e.summary.includes("approved phone Other phone"))).toBe(true);
    expect(evil.httpCalls).toEqual([]);
  });

  it("a phone in the same site as an approved phone, or in the unit's site, is approved; only admins change sites", async () => {
    const site = (await w.t.api("POST", "/api/v1/sites", { name: "Field" })).json.site.id as string;
    expect((await w.via(staId))!.approved).toBe(false);
    // the same site again is no move: operators may send it back
    const d = (await w.t.api("GET", `/api/v1/devices/${evil.opts.deviceId}`)).json.device;
    expect((await w.t.api("PATCH", `/api/v1/devices/${evil.opts.deviceId}`, { name: d.name, siteId: null, notes: d.notes }, "op")).status).toBe(200);
    expect((await w.t.api("PATCH", `/api/v1/devices/${evil.opts.deviceId}`, { siteId: site }, "op")).status).toBe(403);
    expect((await w.t.api("PATCH", `/api/v1/nodes/${staId}`, { siteId: site }, "op")).status).toBe(403);
    expect((await w.t.api("PATCH", `/api/v1/nodes/${staId}`, { siteId: null }, "op")).status).toBe(200);
    // the first phone (approved for the station) and the evil one in one site
    for (const s of [legit, evil]) expect((await w.t.api("PATCH", `/api/v1/devices/${s.opts.deviceId}`, { siteId: site })).status).toBe(200);
    expect((await w.via(staId))!.approved).toBe(true);
    // out of the site again: not approved, also after its next reports (the first phone is offline, not removed)
    expect((await w.t.api("PATCH", `/api/v1/devices/${legit.opts.deviceId}`, { siteId: null })).status).toBe(200);
    expect((await w.via(staId))!.approved).toBe(false);
    await sleep(2000);
    expect((await w.via(staId))!.approved).toBe(false);
    // the unit itself in the phone's site
    expect((await w.t.api("PATCH", `/api/v1/nodes/${staId}`, { siteId: site })).status).toBe(200);
    expect((await w.via(staId))!.approved).toBe(true);
  });
});

describe("an admin approves the phone they were shown", () => {
  const w = new World();
  beforeAll(() => w.start("approveshown"));
  afterAll(() => w.stop());

  it("also when another phone took the route since; never a phone that did not reach the unit", async () => {
    // the phone approved for both units is gone; two phones that are not approved list the station in turn (the
    // last one that listed it holds its route)
    const first = await w.phone("Field phone");
    const staId = (await waitFor(async () => (await w.nodes()).find((n) => n.name === STA && n.via?.approved), "station"))!.id;
    await w.disconnect(first);
    const one = await w.phone("Phone one");
    const two = await w.phone("Phone two");
    // what the admin was shown: the read that saw Phone one (Phone two lists the station every second too, and
    // takes its route in turn)
    const shown = await w.reachedThrough(staId, one);
    expect(shown).toMatchObject({ deviceId: one.opts.deviceId, approved: false });
    await w.reachedThrough(staId, two);

    // a phone that never reached the unit is refused
    const never = (await w.t.ctx.db.query("INSERT INTO devices (name) VALUES ('Never there') RETURNING id")).rows[0].id as string;
    const r0 = await w.t.api("PATCH", `/api/v1/nodes/${staId}`, { approveVia: true, viaDeviceId: never });
    expect([r0.status, r0.json.error.message]).toEqual([400, expect.stringContaining("has not reached this unit")]);

    // the admin approves the phone shown: that one, not the one holding the route now
    const r = await w.t.api("PATCH", `/api/v1/nodes/${staId}`, { approveVia: true, viaDeviceId: shown.deviceId });
    expect(r.status).toBe(200);
    const rows = await w.t.ctx.db.query("SELECT device_id, approved_by IS NOT NULL AS by_admin FROM node_trust WHERE node_id = $1 ORDER BY created_at",
      [staId]);
    expect(rows.rows.map((x: { device_id: string; by_admin: boolean }) => [x.device_id, x.by_admin]))
      .toEqual([[first.opts.deviceId, false], [one.opts.deviceId, true]]);
    const audit = (await w.t.api("GET", `/api/v1/audit?targetType=node&targetId=${staId}`)).json.entries as { summary: string }[];
    expect(audit.some((e) => e.summary.includes("approved phone Phone one"))).toBe(true);
    // the approved phone takes the station back and keeps it: the other one is not approved
    await w.reachedThrough(staId, one);
    await sleep(2500);
    expect(await w.via(staId)).toMatchObject({ deviceId: one.opts.deviceId, approved: true });
    expect(secretsSent(two)).toEqual([]);
  });
});

describe("a phone enrolled again", () => {
  const w = new World();
  beforeAll(() => w.start("reenroll"));
  afterAll(() => w.stop());

  it("is approved on first reach once every phone approved before was removed (a removed phone's approval counts nowhere)", async () => {
    const first = await w.phone("Field phone");
    const nodes = await waitFor(async () => {
      const ns = await w.nodes();
      return ns.length === 2 && ns.every((n) => n.via?.approved) ? ns : null;
    }, "nodes");
    const apId = nodes.find((n) => n.name === AP)!.id;
    const staId = nodes.find((n) => n.name === STA)!.id;
    expect((await w.t.api("PATCH", `/api/v1/nodes/${apId}`, { credentials: { user: "admin", pass: "ap-login" } })).status).toBe(200);

    // the same phone enrolled again is a new phone: while the old one is only offline, it is not approved
    await w.disconnect(first);
    const again = await w.phone("Field phone (enrolled again)");
    await w.reachedThrough(apId, again);
    await w.reachedThrough(staId, again);
    await sleep(2000);
    expect(await w.via(apId)).toEqual({ deviceId: again.opts.deviceId, serial: USB, approved: false });
    expect(await w.via(staId)).toEqual({ deviceId: again.opts.deviceId, serial: null, approved: false });
    expect((await w.t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "reboot" }, "op")).json.error.code).toBe("node_unapproved");
    expect(secretsSent(again)).toEqual([]);

    // the old phone removed: its approval counts no more, and the phone that reaches the units is approved
    expect((await w.t.api("DELETE", `/api/v1/devices/${first.opts.deviceId}`)).status).toBe(200);
    await waitFor(async () => (await w.via(apId))?.approved && (await w.via(staId))?.approved, "approved on first reach");
    const rows = await w.t.ctx.db.query("SELECT count(*)::int AS n FROM node_trust WHERE device_id = $1", [first.opts.deviceId]);
    expect(rows.rows[0].n).toBe(2);
    expect((await w.t.api("GET", `/api/v1/nodes/${apId}/config`)).json.fetchError).toBeUndefined();
    expect(again.httpCalls.at(-1)!["auth"]).toEqual({ user: "admin", pass: "ap-login" });
    expect((await w.t.api("POST", `/api/v1/nodes/${staId}/action`, { action: "reboot" }, "op")).status).toBe(200);
  });
});

describe("everyday use without sites", () => {
  const w = new World();
  beforeAll(() => w.start("everyday"));
  afterAll(() => w.stop());

  it("one phone with an RC32 AP on its USB that lists 6 stations manages them all", async () => {
    const p = await w.phone("Field phone", () => {}, 6);
    // a report sets the units' routes and addresses first, their parents after that: wait for the whole of it
    const nodes = await waitFor(async () => {
      const ns = await w.nodes();
      const ap = ns.find((n) => n.name === AP);
      return ns.length === 7 && ns.every((n) => n.via) && !!ap
        && ns.filter((n) => n !== ap).every((n) => n.parentId === ap.id && n.ip) ? ns : null;
    }, "7 units under the AP");
    for (const n of nodes) {
      expect(n.via, n.name).toEqual({ deviceId: p.opts.deviceId, deviceName: "Field phone", serial: n.name === AP ? USB : null, approved: true,
        adminApproved: false, signs: false, usbPair: false, blob: false });
    }
    expect(nodes.filter((n) => n.name !== AP).every((n) => n.parentId === nodes.find((x) => x.name === AP)!.id && n.ip)).toBe(true);
    const apId = nodes.find((n) => n.name === AP)!.id;
    const staId = nodes.find((n) => n.name === STA)!.id;

    // the AP on the USB: read, saved unchanged, and changed
    const c = (await w.t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    expect(c.fetchError).toBeUndefined();
    expect((await w.t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: c.config, baseRev: c.rev, apply: false }, "op")).status).toBe(200);
    const changed = structuredClone(c.config);
    changed.halow.channel = 30;
    const put = await w.t.api("PUT", `/api/v1/nodes/${apId}/config`, { config: changed, baseRev: c.rev, apply: false, acknowledge: ["halow-radio"] }, "op");
    expect(put.status).toBe(200);
    const hist = (await w.t.api("GET", `/api/v1/nodes/${apId}/config/history`)).json.revisions as { summary: string }[];
    expect(hist.map((h) => h.summary)).toEqual(["halow", "no change", "first revision"]);
    // a station by IP: its configuration and an action
    expect((await w.t.api("GET", `/api/v1/nodes/${staId}/config`, undefined, "op")).json.fetchError).toBeUndefined();
    expect((await w.t.api("POST", `/api/v1/nodes/${staId}/action`, { action: "reboot" }, "op")).status).toBe(200);
  });
});

describe("a unit plugged into another phone, which doesn't have its login", () => {
  const w = new World();
  beforeAll(() => w.start("movedunit"));
  afterAll(() => w.stop());

  it("gives the login only to a phone an admin approved for the unit, once", async () => {
    const first = await w.phone("First phone");
    const apId = (await waitFor(async () => (await w.nodes()).find((n) => n.name === AP && n.via?.approved), "AP"))!.id;
    await w.t.ctx.db.query("UPDATE nodes SET factory_mac = '0E:5E:A1:00:DD:60' WHERE id = $1", [apId]);
    expect((await w.t.api("PATCH", `/api/v1/nodes/${apId}`, { credentials: { user: "admin", pass: "random-login" } })).status).toBe(200);
    await w.disconnect(first);
    const second = await w.phone("Second phone", (s) => {
      s.telHook = (snap) => {
        const r = (snap["rc32"] as J[])[0]!;
        Object.assign(r, { serial: USB, up: true, status: null, clients: null, error: "Wrong RC32 password" });
        return snap;
      };
    });
    await sleep(2500);
    expect(loginsSent(second)).toEqual([]);
    await w.t.ctx.db.query("INSERT INTO node_trust (node_id, device_id, source, approved_by) SELECT $1, $2, 'admin', id FROM users WHERE username = 'root'",
      [apId, second.opts.deviceId]);
    await waitFor(async () => loginsSent(second).length > 0, "the login");
    await sleep(2500);
    expect(loginsSent(second).map((m) => m["args"])).toEqual([{ serial: USB, user: "admin", pass: "random-login" }]);
    expect(loginsSent(first)).toEqual([]);
  });
});
