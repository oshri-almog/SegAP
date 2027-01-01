/*
 * The logins of HaLow boards for the devices they are plugged into (services/boardLogins.ts), end to end: an unmarked
 * device asks and an admin clicks (give, always, no), a marked one gets the login of a paired unit that signs through it,
 * and nobody gets one for claiming a serial: not with a wrong signature, not while the unit is on another device, not
 * past the limits. Also who holds which login, and what a removed device still knows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceSummary, LoginRequest, NodeSummary } from "@segap/shared";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { resetBoardLogins } from "../src/services/boardLogins.js";
import { openSocket, sleep, startServer, waitFor, type TestServer } from "./harness.js";

type J = Record<string, any>;
const USB = "0E5EA100DD60";
const WRONG = "wrong RC32 password: type the board's own admin password, or set a new one over USB (setup page)";
const PASS = "the-unit's-random-login";

let t: TestServer;
/** The phone the unit was prepared with. */
let phone: SimAgent;
let unitId = "";
const sims: SimAgent[] = [];

/** A SegAP board with the unit on its USB, which refuses its login until the server gives the right one. */
class Board {
  sim!: SimAgent;
  id = "";
  plugged = true;
  refuses = true;
  async start(name: string, caps: string[] = ["esp32", "rc32.login.ask"]) {
    const e = await t.api("POST", "/api/v1/enrollments", { name });
    this.sim = new SimAgent({ server: t.base, intervalS: 1, name, platform: "openwrt", fw: "1.9.0", scaleMs: 50 });
    sims.push(this.sim);
    this.sim.units[USB] = phone.units[USB]!;
    this.sim.helloHook = (h) => ({ ...h, caps: [...(h["caps"] as string[]), ...caps] });
    this.sim.opHook = (op) => (op === "rc32.login.none" ? { ok: {} } : null);
    this.sim.telHook = (snap) => {
      const got = this.sim.boardLogins[USB]?.pass === PASS && !this.refuses;
      const r = { ...(snap["rc32"] as J[])[0]!, serial: USB, up: true, status: null, clients: null, error: got ? null : WRONG };
      return { ...snap, rc32: this.plugged ? [r] : [] };
    };
    await this.sim.enroll(e.json.code);
    this.id = this.sim.opts.deviceId!;
    await this.sim.connect();
    return this;
  }
  ops(op: string): J[] {
    return this.sim.received.filter((m) => m["t"] === "req" && m["op"] === op).map((m) => m["args"] as J);
  }
  get logins() {
    return this.ops("rc32.login.set");
  }
  get told() {
    return this.ops("rc32.login.none").map((a) => a["code"]);
  }
  async reports(n = 2) {
    const from = this.sim.seq;
    await waitFor(() => this.sim.seq >= from + n, "reports");
    await sleep(150);
  }
}

const requests = async (): Promise<LoginRequest[]> => (await t.api("GET", "/api/v1/login-requests")).json.requests;
const requestOf = (b: Board) => waitFor(async () => (await requests()).find((r) => r.deviceId === b.id), "the login request");
const answer = (id: string, a: string, who = "admin") => t.api("POST", `/api/v1/login-requests/${id}`, { answer: a }, who);
const mark = (b: Board, on: boolean) => t.api("PUT", `/api/v1/devices/${b.id}/board-logins`, { on });
const rows = async (sql: string, p: unknown[] = []) => (await t.ctx.db.query(sql, p)).rows as J[];
const trust = async (b: Board) => (await rows("SELECT source FROM node_trust WHERE node_id = $1 AND device_id = $2", [unitId, b.id]))[0]?.["source"] ?? null;
const audits = async (action: string) => (await rows("SELECT summary, user_id, details FROM audit_log WHERE action = $1 ORDER BY id", [action]));
const settings = async (giveLogins: boolean) => {
  const s = (await t.api("GET", "/api/v1/settings")).json;
  expect((await t.api("PUT", "/api/v1/settings", { ...s, boards: { giveLogins } })).status).toBe(200);
};

beforeAll(async () => {
  t = await startServer("boardlogins");
  t.cookies["admin"] = (await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null)).sid!;
  await t.api("POST", "/api/v1/users", { username: "op", displayName: "op", role: "operator", password: "long-password-op" });
  t.cookies["op"] = (await t.api("POST", "/api/v1/auth/login", { username: "op", password: "long-password-op" }, null)).sid!;
  const e = await t.api("POST", "/api/v1/enrollments", { name: "Phone" });
  phone = new SimAgent({ server: t.base, intervalS: 1, name: "Phone", fw: "1.9.0", scaleMs: 50, rebootMs: 100 });
  sims.push(phone);
  await phone.enroll(e.json.code);
  await phone.connect();
  unitId = (await waitFor(async () => ((await t.api("GET", "/api/v1/nodes")).json.nodes as NodeSummary[]).find((n) => n.factoryMac === "0E:5E:A1:00:DD:60" && n.mgmt.capable), "the unit")).id;
  expect((await t.api("PATCH", `/api/v1/nodes/${unitId}`, { approveVia: true, viaDeviceId: phone.opts.deviceId })).status).toBe(200);
  expect((await t.api("POST", `/api/v1/nodes/${unitId}/pair`, { setLogin: false })).status).toBe(200);
  expect((await t.api("PATCH", `/api/v1/nodes/${unitId}`, { credentials: { user: "admin", pass: PASS } })).status).toBe(200);
  // the unit leaves the phone: its reports don't have it any more
  phone.telHook = (snap) => ({ ...snap, rc32: [] });
  await waitFor(async () => (await rows("SELECT 1 FROM nodes WHERE id = $1 AND via_serial IS NULL", [unitId])).length, "the unit unplugged");
});
afterAll(async () => {
  for (const s of sims) s.close();
  await t?.close();
});
beforeEach(() => resetBoardLogins());

describe("a device that isn't marked", () => {
  const b = new Board();
  beforeAll(async () => { await b.start("P4 A"); });
  afterAll(() => b.sim.close());

  it("asks an admin, and only admins see it", async () => {
    const r = await requestOf(b);
    expect(r).toMatchObject({ serial: USB, nodeId: unitId, paired: true });
    await b.reports();
    expect(b.logins).toEqual([]);
    expect(b.told).toEqual(["click"]);
    const seen = async (who: string) => ((await t.api("GET", "/api/v1/devices", undefined, who)).json.devices as DeviceSummary[]).find((d) => d.id === b.id)!.loginRequests;
    expect((await seen("admin")).map((x) => x.id)).toEqual([r.id]);
    expect(await seen("op")).toEqual([]);
    expect((await t.api("GET", "/api/v1/login-requests", undefined, "op")).status).toBe(403);
    expect((await answer(r.id, "give", "op")).status).toBe(403);
    expect((await t.api("PUT", `/api/v1/devices/${b.id}/board-logins`, { on: true }, "op")).status).toBe(403);
    // the live channel keeps to the same rule
    const live = async (who: string) => {
      const s = await openSocket(t.base.replace("http", "ws") + "/api/v1/live", { cookie: `segap_sid=${t.cookies[who]}`, origin: t.ctx.cfg.publicUrl });
      const d = (await waitFor(() => s.msgs.find((m) => m.type === "device" && m.device.id === b.id), "a live device")).device as DeviceSummary;
      s.ws.close();
      return d.loginRequests.length;
    };
    expect([await live("admin"), await live("op")]).toEqual([1, 0]);
  });

  it("no: nothing goes out and nobody is asked again until the board is plugged in again", async () => {
    const r = await requestOf(b);
    expect((await answer(r.id, "no")).status).toBe(200);
    expect(await requests()).toEqual([]);
    await b.reports();
    expect(await requests()).toEqual([]);
    expect(b.logins).toEqual([]);
    expect(b.told.at(-1)).toBe("off");
    b.plugged = false;
    await b.reports();
    b.plugged = true;
    expect((await requestOf(b)).id).not.toBe(r.id);
  });

  it("give: the login goes out once, the click approves the device for this unit", async () => {
    const r = await requestOf(b);
    b.refuses = false;
    expect((await answer(r.id, "give")).status).toBe(200);
    expect(b.logins).toEqual([{ serial: USB, user: "admin", pass: PASS }]);
    expect(await trust(b)).toBe("admin");
    expect(await rows("SELECT how, renewed_at FROM node_login_holders WHERE device_id = $1", [b.id])).toEqual([{ how: "click", renewed_at: null }]);
    const a = (await audits("node.login.given")).at(-1)!;
    expect(a["summary"]).toMatch(/^gave P4 A the login of /);
    expect(a["user_id"]).toBeTruthy();
    expect(JSON.stringify(a)).not.toContain(PASS);
    expect((await answer(r.id, "give")).status).toBe(404);
    await b.reports();
    expect(await requests()).toEqual([]);
    expect(b.logins).toHaveLength(1);
  });

  it("removed: the answer names the units and networks it still knows", async () => {
    const r = await t.api("DELETE", `/api/v1/devices/${b.id}`);
    expect(r.json.logins).toEqual([expect.objectContaining({ nodeId: unitId, paired: true })]);
    expect(r.json.networks.length).toBeGreaterThan(0);
  });
});

describe("a marked device", () => {
  const b = new Board();
  beforeAll(async () => {
    b.plugged = false;
    await b.start("P4 B");
    expect((await mark(b, true)).json.device.boardLogins).toBe(true);
  });
  afterAll(() => b.sim.close());

  it("waits while another device reports the unit, then gets the login of the paired unit by itself", async () => {
    phone.telHook = null;
    await waitFor(async () => (await rows("SELECT 1 FROM nodes WHERE id = $1 AND via_serial IS NOT NULL", [unitId])).length, "the unit on the phone");
    b.plugged = true;
    await b.reports(3);
    expect(b.logins).toEqual([]);
    expect(await requests()).toEqual([]);
    b.refuses = false;
    phone.telHook = (snap) => ({ ...snap, rc32: [] });
    await waitFor(() => b.logins.length, "the login");
    expect(b.logins).toEqual([{ serial: USB, user: "admin", pass: PASS }]);
    // no approval came with it: the server doesn't manage the unit through this device
    expect(await trust(b)).not.toBe("admin");
    expect(await rows("SELECT how FROM node_login_holders WHERE device_id = $1", [b.id])).toEqual([{ how: "marked" }]);
    expect((await audits("node.login.given")).at(-1)).toMatchObject({ user_id: null, details: { how: "marked" } });
  });

  it("the same login again only after 10 minutes, and never after two refusals", async () => {
    b.sim.boardLogins = {};
    b.refuses = true;
    b.sim.received = [];
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      await waitFor(() => b.logins.length === 1, "the first try");
      for (const [min, want] of [[5, 1], [11, 2], [22, 2], [33, 2]] as const) {
        vi.setSystemTime(start + min * 60_000);
        await b.sim.sendTel();
        await new Promise((r) => setTimeout(r, 1500));
        vi.setSystemTime(start + min * 60_000 + 1500);
        await b.sim.sendTel();
        await new Promise((r) => setTimeout(r, 500));
        expect([min, b.logins.length]).toEqual([min, want]);
      }
      expect(b.told.at(-1)).toBe("no-login");
      expect(await requests()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the event can come before the report it is checked against", async () => {
    b.plugged = false;
    await b.reports();
    // (a report may have had its login between the last test and the plug)
    resetBoardLogins();
    b.sim.received = [];
    b.sim.send({ t: "evt", kind: "rc32.login.wanted", data: { serial: USB, tried: "none" } });
    await b.reports();
    expect(b.logins).toEqual([]);
    b.plugged = true;
    await waitFor(() => b.logins.length, "the login");
  });

  it("a board the server doesn't know, and logins switched off", async () => {
    b.sim.received = [];
    b.sim.send({ t: "evt", kind: "rc32.login.wanted", data: { serial: "0E5EA1FFFFFF", tried: "default" } });
    await waitFor(() => b.told.includes("unknown"), "unknown");
    await settings(false);
    await b.reports();
    resetBoardLogins();
    b.sim.received = [];
    b.sim.send({ t: "evt", kind: "rc32.login.wanted", data: { serial: USB, tried: "stored" } });
    await waitFor(() => b.told.includes("off"), "off");
    expect(b.logins).toEqual([]);
    // a page that doesn't know the switch saves the settings: it stays
    const { boards: _b, ...old } = (await t.api("GET", "/api/v1/settings")).json;
    expect((await t.api("PUT", "/api/v1/settings", old)).json.boards).toEqual({ giveLogins: false });
    await settings(true);
  });

  it("at most 6 units an hour", async () => {
    await t.ctx.db.query(`WITH n AS (INSERT INTO nodes (hostname) SELECT 'limit-' || i FROM generate_series(1, 6) i RETURNING id)
      INSERT INTO node_login_holders (node_id, device_id, how) SELECT id, $1, 'marked' FROM n`, [b.id]);
    resetBoardLogins();
    b.sim.received = [];
    await waitFor(() => b.told.includes("limit"), "limit");
    expect(b.logins).toEqual([]);
    expect((await audits("node.login.limit")).length).toBe(1);
    await t.ctx.db.query("DELETE FROM nodes WHERE hostname LIKE 'limit-%'");
  });

  it("requests that come together count one after the other", async () => {
    const hook = b.sim.telHook;
    const serials = Array.from({ length: 8 }, (_, i) => `0E5EA1AA000${i}`);
    const login = (await rows("SELECT credentials_enc FROM nodes WHERE id = $1", [unitId]))[0]!["credentials_enc"];
    for (const s of serials) {
      await t.ctx.db.query(`WITH n AS (INSERT INTO nodes (hostname, factory_mac, credentials_enc) VALUES ($1, $2, $3) RETURNING id)
        INSERT INTO node_trust (node_id, device_id, source) SELECT id, $4, 'admin' FROM n`, [`many-${s}`, s.match(/../g)!.join(":"), login, b.id]);
    }
    await t.ctx.db.query("DELETE FROM node_login_holders WHERE device_id = $1", [b.id]);
    // the reports have them all, the events come at once
    b.sim.telHook = (snap) => ({ ...snap, rc32: serials.map((serial, i) => ({ linkId: `u${i}`, serial, up: true })) });
    await b.reports();
    resetBoardLogins();
    b.sim.received = [];
    const { onLoginWanted } = await import("../src/services/boardLogins.js");
    await Promise.all(serials.map((serial) => onLoginWanted(t.ctx, b.id, { serial, tried: "none" })));
    expect(b.logins).toHaveLength(6);
    await t.ctx.db.query("DELETE FROM nodes WHERE hostname LIKE 'many-%'");
    b.sim.telHook = hook;
  });

  it("an answer with a wrong signature ends the automatic way: an admin is asked", async () => {
    b.sim.httpHook = (args) => {
      if (args["path"] !== "/api/mgmt") return null;
      const unit = phone.units[USB]!;
      return { status: 200, body: JSON.stringify({ api: 1, paired: true, kid: unit.kid, fm: USB, nonce: "0".repeat(24) }), headers: { "X-HLR-RSig": "0".repeat(64) } };
    };
    await b.reports();
    resetBoardLogins();
    b.sim.received = [];
    await t.ctx.db.query("DELETE FROM audit_log WHERE action = 'node.login.forged'");
    const r = await requestOf(b);
    await b.reports();
    expect(b.logins).toEqual([]);
    expect((await audits("node.login.forged")).length).toBe(1);
    b.sim.httpHook = null;
    await b.reports();
    expect(b.logins).toEqual([]);
    expect((await answer(r.id, "always")).status).toBe(200);
    expect(b.logins).toHaveLength(1);
  });

  it("a new login makes the ones given before worthless", async () => {
    await t.ctx.db.query("UPDATE nodes SET via_device_id = NULL, via_serial = NULL WHERE id = $1", [unitId]);
    const { loginRenewed, loginsHeldBy } = await import("../src/services/loginHolders.js");
    expect(await loginsHeldBy(t.ctx.db, b.id)).toHaveLength(1);
    await loginRenewed(t.ctx.db, unitId);
    expect(await loginsHeldBy(t.ctx.db, b.id)).toEqual([]);
  });
});
