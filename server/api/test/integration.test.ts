/*
 * End to end against a real PostgreSQL + TimescaleDB + PostGIS (docker-compose.dev.yml) with the simulated
 * phone connected over a real WebSocket. TEST_DATABASE_URL overrides the dev database URL.
 */
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SECRET_MASK, type DeviceSummary, type NodeSummary, type Topology } from "@segap/shared";
import { AgentHub } from "../src/agents/hub.js";
import { buildApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { createPool, type Db } from "../src/db.js";
import { Ingestor } from "../src/ingest.js";
import { LiveHub } from "../src/live.js";
import { migrate } from "../src/migrate.js";
import { RemotePoller } from "../src/services/poller.js";
import { getSettings } from "../src/services/settings.js";
import { SIM_PHONE_USB_MAC, SimAgent } from "../../tools/agent-sim/src/sim.js";

const ADMIN_URL = process.env["TEST_DATABASE_URL"] ?? "postgres://segap:segap-dev@127.0.0.1:55432/segap";
const DB_NAME = `segap_test_${Date.now()}`;
const MIGRATIONS = new URL("../migrations", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

let db: Db;
let ctx: Ctx;
let base = "";
let close: () => Promise<void>;
let sim: SimAgent;
const cookies: Record<string, string> = {};

async function api(method: string, path: string, body?: unknown, who: string | null = "admin", extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extra };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && !("x-requested-with" in extra)) headers["x-requested-with"] = "segap-ui";
  if (who && cookies[who]) headers["cookie"] = `segap_sid=${cookies[who]}`;
  const res = await fetch(base + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  const sc = res.headers.get("set-cookie");
  const sid = sc ? /segap_sid=([^;]+)/.exec(sc)?.[1] : undefined;
  return { status: res.status, json, sid };
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();
  db = createPool(ADMIN_URL.replace(/\/[^/]+$/, `/${DB_NAME}`));
  await migrate(db, MIGRATIONS);
  const cfg: AppConfig = {
    databaseUrl: "", secretKey: { id: "t1", key: randomBytes(32) }, oldSecretKeys: [], host: "127.0.0.1", port: 0,
    publicUrl: "https://segap-mgmt.example.ts.net", serverName: "Test server", allowSources: "any", secureCookies: false,
    webDir: "", logLevel: "warn", sessionHours: 1, dbWatchdogS: 0,
  };
  const agents = new AgentHub();
  ctx = {
    db, cfg, agents, live: new LiveHub(db, agents), ingest: new Ingestor(db), ring: { current: cfg.secretKey, old: [] },
    setup: { token: "setup-token-123" }, log: { info() {}, warn() {}, error: console.error },
  };
  const app = await buildApp(ctx, { logger: false });
  await app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  close = async () => {
    sim?.close();
    agents.closeAll();
    await app.close();
    await db.end();
    const a = new pg.Client({ connectionString: ADMIN_URL });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await a.end();
  };
});

afterAll(async () => {
  await close?.();
});

describe("management server end to end", () => {
  it("migrations are idempotent", async () => {
    expect(await migrate(db, MIGRATIONS)).toEqual([]);
    const t = await db.query("SELECT count(*)::int AS n FROM timescaledb_information.hypertables");
    expect(t.rows[0].n).toBe(5);
  });

  it("first-run setup needs the token, then logs the admin in", async () => {
    expect((await api("GET", "/api/v1/setup/status", undefined, null)).json).toEqual({ needsSetup: true });
    const bad = await api("POST", "/api/v1/setup", { token: "wrong-token", username: "root", password: "long-password-1", displayName: "Root" }, null);
    expect(bad.status).toBe(403);
    const ok = await api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
    expect(ok.status).toBe(200);
    expect(ok.json.user.role).toBe("admin");
    cookies["admin"] = ok.sid!;
    expect((await api("GET", "/api/v1/setup/status", undefined, null)).json).toEqual({ needsSetup: false });
    // the token is single use
    expect((await api("POST", "/api/v1/setup", { token: "setup-token-123", username: "x2", password: "long-password-1", displayName: "X" }, null)).status).toBe(403);
  });

  it("refuses state changes without the CSRF header and unauthenticated reads", async () => {
    expect((await api("POST", "/api/v1/users", { username: "a", displayName: "a", role: "viewer", password: "long-password-2" }, "admin", { "x-requested-with": "nope" })).status).toBe(403);
    expect((await api("GET", "/api/v1/devices", undefined, null)).status).toBe(401);
  });

  it("creates users with roles and logs them in", async () => {
    for (const [u, role] of [["op", "operator"], ["view", "viewer"]] as const) {
      const r = await api("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` });
      expect(r.status).toBe(200);
      const l = await api("POST", "/api/v1/auth/login", { username: u.toUpperCase(), password: `long-password-${u}` }, null);
      expect(l.status).toBe(200);
      cookies[u] = l.sid!;
    }
    expect((await api("POST", "/api/v1/auth/login", { username: "op", password: "wrong-password" }, null)).status).toBe(401);
    expect((await api("GET", "/api/v1/users", undefined, "op")).status).toBe(403);
    expect((await api("GET", "/api/v1/auth/me", undefined, "view")).json.user.role).toBe("viewer");
  });

  it("enrolls a phone with a one-time code and connects it", async () => {
    const e = await api("POST", "/api/v1/enrollments", { name: "Field phone" });
    expect(e.status).toBe(200);
    expect(e.json.link).toContain("segap://mgmt/enroll?u=https%3A%2F%2Fsegap-mgmt.example.ts.net&c=");
    sim = new SimAgent({ server: base, intervalS: 1 });
    const r = await sim.enroll(e.json.code.toLowerCase().replace(/-/g, " "));
    expect(r.serverName).toBe("Test server");
    // the code is used up
    const again = await fetch(`${base}/agent/v1/enroll`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: e.json.code, device: {} }) });
    expect(again.status).toBe(403);
    // a wrong token is refused before the upgrade
    const bad = new SimAgent({ server: base, token: "x".repeat(43) });
    await expect(bad.connect()).rejects.toThrow(/401/);
    const w = await sim.connect();
    expect(w.name).toBe("Field phone");
    const d = await waitFor(async () => {
      const l = await api("GET", "/api/v1/devices", undefined, "view");
      const dev = (l.json.devices as DeviceSummary[])[0];
      return dev?.online && dev.engine && dev.configRev ? dev : null;
    }, "telemetry");
    expect(d.engine!.state).toBe("RUNNING");
    expect(d.engine!.profileName).toBe("Default");
    expect(d.clientCount).toBe(2);
    expect(d.rc32Count).toBe(1);
    expect(d.location?.lat).toBeCloseTo(32.0853, 3);
  });

  it("turns the boards' JSON into nodes with links and positions", async () => {
    const nodes = await waitFor(async () => {
      const l = await api("GET", "/api/v1/nodes", undefined, "view");
      const ns = l.json.nodes as NodeSummary[];
      return ns.length === 2 && ns.find((n) => n.link) ? ns : null;
    }, "nodes");
    const ap = nodes.find((n) => n.name === "halow-router-dd60")!;
    const sta = nodes.find((n) => n.name === "halow-router-ddc4")!;
    expect(ap.factoryMac).toBe("0E:5E:A1:00:DD:60");
    expect(ap.usbAttached).toBe(true);
    expect(ap.manageable).toBe(true);
    expect(ap.position?.source).toBe("gps");
    expect(sta.parentId).toBe(ap.id);
    expect(sta.link?.kind).toBe("halow");
    expect(sta.link?.upRssi).toBeTypeOf("number");
    expect(sta.link?.apRssi).toBeTypeOf("number");
    expect(sta.ip).toBe("192.168.150.100");
    // the USB board keeps the HaLow address of its status, not the USB-side one of its own entry in the list
    expect(ap.ip).toBe("192.168.150.1");
    const detail = await api("GET", `/api/v1/nodes/${sta.id}`, undefined, "view");
    expect(detail.json.devices.map((d: { name: string }) => d.name).sort()).toEqual(["camera", "tablet"]);
    const links = await db.query("SELECT count(*)::int AS n FROM link_samples WHERE child_id = $1", [sta.id]);
    expect(links.rows[0].n).toBeGreaterThan(0);
  });

  let deviceId = "";
  it("edits the phone's config with masked secrets, history, conflicts, validation and rollback", async () => {
    deviceId = ((await api("GET", "/api/v1/devices")).json.devices as DeviceSummary[])[0]!.id;
    const cur = await waitFor(async () => {
      const r = await api("GET", `/api/v1/devices/${deviceId}/config`, undefined, "view");
      return r.status === 200 ? r.json : null;
    }, "config sync");
    expect(cur.source).toBe("device");
    expect(cur.config.groups[0].password).toBe(SECRET_MASK);
    // viewers cannot see secrets or change anything
    expect((await api("GET", `/api/v1/devices/${deviceId}/config?secrets=1`, undefined, "view")).status).toBe(403);
    expect((await api("PUT", `/api/v1/devices/${deviceId}/config`, { config: cur.config, baseRev: cur.rev }, "view")).status).toBe(403);

    const edited = structuredClone(cur.config);
    edited.ssid = "EditedNet";
    delete edited.groups[1].leaseHours; // the phone fills it in: the server must store what the phone saved
    edited.groups.reverse(); // order changes must keep each password with its network
    const put = await api("PUT", `/api/v1/devices/${deviceId}/config`, { config: edited, baseRev: cur.rev, comment: "rename" }, "op");
    expect(put.status).toBe(200);
    expect(sim.config["ssid"]).toBe("EditedNet");
    const g = sim.config["groups"] as { id: string; password: string }[];
    expect(g.find((x) => x.id === "g1")!.password).toBe("home-pass-1");
    expect(g.find((x) => x.id === "g2")!.password).toBe("guest-pass-2");

    // stale base revision
    const stale = await api("PUT", `/api/v1/devices/${deviceId}/config`, { config: edited, baseRev: cur.rev }, "op");
    expect(stale.status).toBe(409);
    expect(stale.json.error.details.rev).toBe(put.json.rev);

    // the phone refuses a bad password
    const bad = structuredClone(edited);
    bad.groups[0].password = "short";
    const inv = await api("PUT", `/api/v1/devices/${deviceId}/config`, { config: bad, baseRev: put.json.rev }, "op");
    expect(inv.status).toBe(400);
    expect(inv.json.error.message).toMatch(/8-63/);

    const hist = await api("GET", `/api/v1/devices/${deviceId}/config/history`, undefined, "view");
    expect(hist.json.revisions.map((r: { source: string }) => r.source)).toEqual(["server", "device"]);
    expect(hist.json.revisions[0].summary).toContain("ssid");
    expect(hist.json.revisions[0].user.username).toBe("op");

    const saved = await api("GET", `/api/v1/devices/${deviceId}/config`);
    expect(saved.json.config.groups.every((x: { leaseHours?: number }) => typeof x.leaseHours === "number")).toBe(true);
    expect(saved.json.rev).toBe(put.json.rev);
    const secrets = await api("GET", `/api/v1/devices/${deviceId}/config?secrets=1`);
    expect(secrets.json.config.groups.find((x: { id: string }) => x.id === "g1").password).toBe("home-pass-1");

    const rb = await api("POST", `/api/v1/devices/${deviceId}/config/rollback`, { rev: cur.rev }, "op");
    expect(rb.status).toBe(200);
    expect(sim.config["ssid"]).toBe("SimNet");
    const stored = await db.query("SELECT config::text AS c FROM device_configs WHERE device_id = $1", [deviceId]);
    for (const r of stored.rows) expect(r.c).not.toContain("home-pass-1");
  });

  it("runs actions and diagnostics on the phone", async () => {
    expect((await api("POST", `/api/v1/devices/${deviceId}/hotspot`, { action: "stop" }, "op")).json).toEqual({ state: "STOPPED" });
    expect(sim.state.engine).toBe("STOPPED");
    expect((await api("POST", `/api/v1/devices/${deviceId}/hotspot`, { action: "start" }, "op")).json).toEqual({ state: "RUNNING" });
    const before = (await api("GET", `/api/v1/devices/${deviceId}/config/history`)).json.revisions.length;
    expect((await api("POST", `/api/v1/devices/${deviceId}/profile`, { profileId: "p2" }, "op")).status).toBe(200);
    expect(sim.state.profileId).toBe("p2");
    const hist = (await api("GET", `/api/v1/devices/${deviceId}/config/history`)).json.revisions;
    expect(hist.length).toBe(before + 1);
    expect(hist[0]).toMatchObject({ source: "server", comment: "profile p2" });
    expect(hist[0].user.username).toBe("op");
    expect((await api("POST", `/api/v1/devices/${deviceId}/profile`, { profileId: "nope" }, "op")).status).toBe(400);
    const ping = await api("POST", `/api/v1/devices/${deviceId}/ping`, { target: "1.1.1.1", count: 3 }, "op");
    expect(ping.json).toMatchObject({ sent: 3, received: 3, lossPct: 0 });
    expect((await api("GET", `/api/v1/devices/${deviceId}/logs?kind=radio`, undefined, "op")).json.text).toContain("radio");
    expect((await api("POST", `/api/v1/devices/${deviceId}/ping`, { target: "1.1.1.1; rm -rf /" }, "op")).status).toBe(400);
  });

  it("keeps a watched phone in watch mode through the live socket", async () => {
    const ws = new WebSocket(base.replace("http", "ws") + "/api/v1/live", { headers: { cookie: `segap_sid=${cookies["view"]}`, origin: ctx.cfg.publicUrl } });
    const msgs: any[] = [];
    ws.on("message", (m) => msgs.push(JSON.parse(m.toString())));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ watch: { deviceId } }));
    await waitFor(async () => sim.watchUntil > Date.now(), "watch on");
    await waitFor(async () => msgs.some((m) => m.type === "device" && m.device.id === deviceId), "live device update");
    // viewers do not get audit entries
    expect(msgs.some((m) => m.type === "audit")).toBe(false);
    ws.close();
    await waitFor(async () => sim.watchUntil === 0, "watch off");
    // without a session the live socket is refused
    const anon = new WebSocket(base.replace("http", "ws") + "/api/v1/live", { headers: { origin: ctx.cfg.publicUrl } });
    await expect(new Promise((res, rej) => { anon.on("open", res); anon.on("unexpected-response", (_q, r) => rej(new Error(String(r.statusCode)))); })).rejects.toThrow("401");
  });

  it("reads and writes unit configs through the phone, also for a unit beyond the USB board", async () => {
    const nodes = (await api("GET", "/api/v1/nodes")).json.nodes as NodeSummary[];
    const ap = nodes.find((n) => n.name === "halow-router-dd60")!;
    const sta = nodes.find((n) => n.name === "halow-router-ddc4")!;
    const c = await api("GET", `/api/v1/nodes/${ap.id}/config`, undefined, "view");
    expect(c.status).toBe(200);
    expect(c.json.config.halow.pass).toBe(SECRET_MASK);
    const edited = structuredClone(c.json.config);
    edited.halow.channel = 12;
    const put = await api("PUT", `/api/v1/nodes/${ap.id}/config`, { config: edited, baseRev: c.json.rev, apply: false, acknowledge: ["halow-radio"] }, "op");
    expect(put.status).toBe(200);
    expect(put.json.message).toContain("next reboot");
    const board = (sim as unknown as { boardConfigs: Record<string, any> }).boardConfigs["0E5EA100DD60"];
    expect(board.halow.channel).toBe(12);
    expect(board.halow.pass).toBe("halow-secret");
    const bad = structuredClone(edited);
    bad.halow.channel = 999;
    const refused = await api("PUT", `/api/v1/nodes/${ap.id}/config`, { config: bad, baseRev: put.json.rev, acknowledge: ["halow-radio"] }, "op");
    expect(refused.status).toBe(400);
    expect(refused.json.error.message).toContain("halow.channel out of range");
    // the station is reached by its IP through the phone
    const sc = await api("GET", `/api/v1/nodes/${sta.id}/config`, undefined, "op");
    expect(sc.status).toBe(200);
    expect(sc.json.config.halow.mode).toBe("sta");
    const act = await api("POST", `/api/v1/nodes/${sta.id}/action`, { action: "ping", args: { host: "192.168.150.1" } }, "op");
    expect(act.json.received).toBe(3);
    expect((await api("POST", `/api/v1/nodes/${sta.id}/action`, { action: "ping" }, "op")).status).toBe(400);
    const pos = await api("PATCH", `/api/v1/nodes/${ap.id}`, { fixedPosition: { lat: 32.1, lon: 34.8 } }, "op");
    expect(pos.json.node.fixedPosition).toEqual({ lat: 32.1, lon: 34.8 });
    expect((await api("PATCH", `/api/v1/nodes/${ap.id}`, { credentials: { user: "admin", pass: "x" } }, "op")).status).toBe(403);
  });

  it("a fixed position leaves a unit's live GPS fix in place: one taken within the report window, which follows the telemetry interval", async () => {
    const id = (await db.query("INSERT INTO nodes (hostname) VALUES ('gps-fixed-test') RETURNING id")).rows[0].id as string;
    /** The unit's own GPS fix, taken [ageS] seconds ago, and no fixed position. */
    const gpsFixAgo = (ageS: number) =>
      db.query(`UPDATE nodes SET fixed_position = NULL, position = ST_SetSRID(ST_MakePoint(34.7, 32.0), 4326)::geography,
                       position_source = 'gps', position_at = now() - make_interval(secs => $2) WHERE id = $1`, [id, ageS]);
    const setFixed = async () => {
      const r = await api("PATCH", `/api/v1/nodes/${id}`, { fixedPosition: { lat: 32.1, lon: 34.8 } }, "op");
      expect(r.status).toBe(200);
      return r.json.node.position as NonNullable<NodeSummary["position"]>;
    };
    // the telemetry interval, written straight to the table (PUT /settings would make the phone reconnect)
    const saved = (await db.query("SELECT value FROM settings WHERE key = 'main'")).rows[0]?.value ?? null;
    const s = await getSettings(db);
    const store = (v: unknown) =>
      db.query("INSERT INTO settings (key, value) VALUES ('main', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(v)]);
    try {
      // the default interval (60 s): a fix 6 minutes old is not live, the fixed position takes its place
      await store({ ...s, telemetry: { ...s.telemetry, intervalS: 60 } });
      await gpsFixAgo(360);
      expect(await setFixed()).toMatchObject({ source: "fixed", lat: 32.1, lon: 34.8 });
      // telemetry every 10 minutes: the same fix is live (the unit reports every 10 minutes), and stays the unit's position
      await store({ ...s, telemetry: { ...s.telemetry, intervalS: 600 } });
      await gpsFixAgo(360);
      const kept = await setFixed();
      expect(kept.source).toBe("gps");
      expect(kept.lat).toBeCloseTo(32.0, 6);
      // past 3 intervals it is not
      await gpsFixAgo(1810);
      expect(await setFixed()).toMatchObject({ source: "fixed", lat: 32.1, lon: 34.8 });
    } finally {
      // also when it fails: the tests after it count the units
      if (saved === null) await db.query("DELETE FROM settings WHERE key = 'main'");
      else await store(saved);
      await db.query("DELETE FROM nodes WHERE id = $1", [id]);
    }
  });

  it("does not count a board's last answer, sent again after it stopped answering, as new readings", async () => {
    const ap = ((await api("GET", "/api/v1/nodes")).json.nodes as NodeSummary[]).find((n) => n.name === "halow-router-dd60")!;
    sim.boardFrozenAt = Date.now() - 10 * 60_000;
    await new Promise((r) => setTimeout(r, 1500)); // a telemetry tick or two
    const n0 = (await db.query("SELECT count(*)::int AS n FROM node_samples WHERE node_id = $1", [ap.id])).rows[0].n;
    const l0 = (await db.query("SELECT count(*)::int AS n FROM link_samples")).rows[0].n;
    await new Promise((r) => setTimeout(r, 2500));
    expect((await db.query("SELECT count(*)::int AS n FROM node_samples WHERE node_id = $1", [ap.id])).rows[0].n).toBe(n0);
    expect((await db.query("SELECT count(*)::int AS n FROM link_samples")).rows[0].n).toBe(l0);
    const node = (await api("GET", `/api/v1/nodes/${ap.id}`)).json;
    expect(node.node.usbAttached).toBe(true);
    expect(Date.now() - new Date(node.statusAt).getTime()).toBeLessThan(120_000); // the last fresh status is kept
    sim.boardFrozenAt = null;
    await waitFor(async () => (await db.query("SELECT count(*)::int AS n FROM node_samples WHERE node_id = $1", [ap.id])).rows[0].n > n0, "fresh samples again");
  });

  it("serves chart series, topology and the overview", async () => {
    const s = await api("GET", `/api/v1/devices/${deviceId}/series?metric=clients&from=${Date.now() - 3600_000}`, undefined, "view");
    expect(s.status).toBe(200);
    expect(s.json.points.length).toBeGreaterThan(0);
    expect(s.json.points[0]).toHaveProperty("clients");
    const long = await api("GET", `/api/v1/devices/${deviceId}/series?metric=rate&from=${Date.now() - 7 * 86400_000}`, undefined, "view");
    expect(long.status).toBe(200);
    const sta = ((await api("GET", "/api/v1/nodes")).json.nodes as NodeSummary[]).find((n) => n.name === "halow-router-ddc4")!;
    const l = await api("GET", `/api/v1/nodes/${sta.id}/series?metric=link&from=${Date.now() - 3600_000}`, undefined, "view");
    expect(l.json.points[0]).toHaveProperty("upRssi");
    expect((await api("GET", `/api/v1/nodes/${sta.id}/series?metric=bogus`, undefined, "view")).status).toBe(400);
    const topo = (await api("GET", "/api/v1/topology", undefined, "view")).json as Topology;
    const kinds = topo.nodes.map((n) => n.kind);
    expect(kinds.filter((k: string) => k === "unit")).toHaveLength(2);
    const halow = topo.edges.find((e) => e.kind === "halow" && e.upRssi !== null)!;
    expect(halow.to).toBe(`node:${sta.id}`);
    expect(Date.parse(halow.at!)).toBeGreaterThan(Date.now() - 120_000);
    // the board on the USB measures its uplink, the USB (1.8.1: its interfaces say so)
    expect(topo.edges.find((e) => e.kind === "usb")).toMatchObject({ from: `phone:${deviceId}`, rttMs: 2, loss: 0, at: expect.any(String) });
    const ph = topo.nodes.find((n) => n.kind === "phone")!;
    expect(ph).toMatchObject({ online: true, viaPhone: null, unit: null, device: null, phone: { appVersion: "1.5-sim", model: "SIM-1" } });
    expect(ph.phone!.batteryPct).toBeTypeOf("number");
    // what each 1.8.1 unit says of itself
    const apNode = topo.nodes.find((n) => n.refId && n.label === "halow-router-dd60")!;
    expect(apNode).toMatchObject({ online: true, ip: "192.168.150.1", mac: "0E:5E:A1:00:DD:60", viaPhone: ph.label,
      unit: { halowMode: "ap", fw: "1.8.1", board: "rc32", usbAttached: true, batteryPct: 70, hasPosition: true,
        details: { ifs: [{ iface: "halow", role: "ap", up: true }, { iface: "usb", role: "wan", up: true }], batteryPct: 70, gps: { state: "fix", sats: 9 } } } });
    expect(topo.nodes.find((n) => n.refId === sta.id)!.unit).toMatchObject({ halowMode: "sta", usbAttached: false,
      details: { ifs: [{ iface: "halow", role: "sta", up: true }, { iface: "wifi", role: "ap", up: true }, { iface: "eth", role: "lan", up: true }],
        batteryPct: 95, uptimeS: 7203 } });
    // the end devices: not the station (a router), not the phone's own end of its USB link
    const devs = topo.nodes.filter((n) => n.kind === "device" && n.id.startsWith("dev:"));
    expect(devs.map((n) => [n.label, n.device!.iface, n.device!.on]).sort()).toEqual([["camera", "eth", "halow-router-ddc4"],
      ["tablet", "wifi", "halow-router-ddc4"]]);
    expect(topo.nodes.some((n) => n.mac === SIM_PHONE_USB_MAC)).toBe(false);
    const ov = await api("GET", "/api/v1/overview");
    expect(ov.json.devices).toEqual({ total: 1, online: 1 });
    expect(ov.json.nodes.total).toBe(2);
    expect(ov.json.recentEvents.length).toBeGreaterThan(0);
    expect((await api("GET", "/api/v1/overview", undefined, "view")).json.recentEvents).toEqual([]);
  });

  it("audits changes and keeps retention settings consistent", async () => {
    const a = await api("GET", `/api/v1/audit?targetType=device&targetId=${deviceId}`);
    const actions = a.json.entries.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["device.enroll", "device.config.put", "device.config.rollback", "device.hotspot.stop"]));
    const s = await api("GET", "/api/v1/settings");
    expect(s.json.retention.rawDays).toBe(30);
    expect((await api("PUT", "/api/v1/settings", { ...s.json, retention: { rawDays: 400, fiveMinDays: 180, hourDays: 1095 } })).status).toBe(400);
    const ok = await api("PUT", "/api/v1/settings", { ...s.json, retention: { rawDays: 14, fiveMinDays: 90, hourDays: 730 } });
    expect(ok.status).toBe(200);
    const jobs = await db.query("SELECT count(*)::int AS n FROM timescaledb_information.jobs WHERE proc_name = 'policy_retention'");
    expect(jobs.rows[0].n).toBe(11);
  });

  it("serves the map, tracks and recommendations, and reorders a remote's BASEs through the phone", async () => {
    const nodes = (await api("GET", "/api/v1/nodes")).json.nodes as NodeSummary[];
    const sta = nodes.find((n) => n.name === "halow-router-ddc4")!;
    // the remote unit's own status (and GPS) comes from the poller, through the phone
    const poller = new RemotePoller(db, ctx.ring, ctx.agents, ctx.ingest, () => {}, { warn() {} });
    expect(await poller.pollOnce(true)).toEqual([sta.id]);
    const staNode = (await api("GET", `/api/v1/nodes/${sta.id}`, undefined, "view")).json.node as NodeSummary;
    expect(staNode.factoryMac).toBe("0E:5E:A1:00:DD:C4");
    expect(staNode.position?.source).toBe("gps");
    expect(staNode.battery?.pct).toBe(95);
    await waitFor(async () => (await db.query("SELECT count(*)::int AS n FROM link_samples WHERE child_id = $1 AND location IS NOT NULL", [sta.id])).rows[0].n > 0, "located link samples");
    const map = await api("GET", "/api/v1/geo/map", undefined, "view");
    expect(map.json.nodes.length).toBe(2);
    expect(map.json.phones[0].name).toBe("Field phone");
    const tr = await api("GET", `/api/v1/nodes/${sta.id}/track`, undefined, "view");
    expect(tr.json.points.length).toBeGreaterThan(0);
    expect(tr.json.points[0]).toHaveProperty("upRssi");
    // the telemetry interval goes with it (a viewer cannot read Settings): the UI tells a gap from the time between reports
    expect(tr.json.telemetryIntervalS).toBe((await getSettings(db)).telemetry.intervalS);
    const cov = await api("GET", "/api/v1/geo/coverage?cellM=50", undefined, "view");
    expect(cov.json.cells.length).toBeGreaterThan(0);
    const recs = await api("GET", "/api/v1/geo/recommendations?minSamples=1", undefined, "view");
    // whether the UI may offer to apply the order: the unit answers admin calls through a connected phone, and is online
    expect(recs.json.recommendations.find((r: { nodeId: string }) => r.nodeId === sta.id)).toMatchObject({ manageable: true, online: true });
    expect((await api("POST", `/api/v1/nodes/${sta.id}/bases`, { bases: ["0E:5E:A1:00:DD:61"] }, "view")).status).toBe(403);
    expect((await api("POST", `/api/v1/nodes/${sta.id}/bases`, { bases: ["nope"] }, "op")).status).toBe(400);
    // made from a configuration the unit no longer has: 409 with the current one
    const cur = (await api("GET", `/api/v1/nodes/${sta.id}/config`, undefined, "view")).json;
    const stale = await api("POST", `/api/v1/nodes/${sta.id}/bases`, { bases: ["0E:5E:A1:00:DD:61"], baseRev: "f".repeat(64) }, "op");
    expect(stale.status).toBe(409);
    expect(stale.json.error.details.rev).toBe(cur.rev);
    const r = await api("POST", `/api/v1/nodes/${sta.id}/bases`, { bases: ["0e:5e:a1:00:dd:61", "0E:5E:A1:00:DD:60"], apply: false, baseRev: cur.rev }, "op");
    expect(r.status).toBe(200);
    const board = (sim as unknown as { boardConfigs: Record<string, any> }).boardConfigs["remote"];
    expect(board.halow.bases).toEqual(["0E:5E:A1:00:DD:61", "0E:5E:A1:00:DD:60"]);
    expect(board.halow.pass).toBe("halow-secret");
    // a scan from the unit lands in scan_samples
    await api("POST", `/api/v1/nodes/${sta.id}/action`, { action: "scan" }, "op");
    const sc = await db.query("SELECT count(*)::int AS n FROM scan_samples WHERE node_id = $1", [sta.id]);
    expect(sc.rows[0].n).toBe(1);
  });

  it("stores telemetry buffered while offline (tel.batch) at the positions of its own time", async () => {
    const nodes = (await api("GET", "/api/v1/nodes")).json.nodes as NodeSummary[];
    const ap = nodes.find((n) => n.name === "halow-router-dd60")!;
    const sta = nodes.find((n) => n.name === "halow-router-ddc4")!;
    // the station has a fresh GPS position now (from the poll): samples of hours ago must not take it
    expect(sta.position?.source).toBe("gps");
    const away = { lat: 32.2, lon: 34.9 };
    const times = [Date.now() - 3 * 3600_000, Date.now() - 3 * 3600_000 + 5 * 60_000];
    sim.sendBatch(times, away);
    const at = (table: string, col: string, id: string, t: number) =>
      db.query(`SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon FROM ${table} WHERE ${col} = $1 AND time = $2`, [id, new Date(t)]);
    // items are ingested in turn, each one's board sample first and its network list's link samples after it: wait
    // for the last item's link sample, not only its board sample, before reading what the items stored
    await waitFor(async () => (await at("node_samples", "node_id", ap.id, times[1]!)).rows.length > 0
      && (await at("link_samples", "child_id", sta.id, times[1]!)).rows.length > 0, "buffered samples");
    for (const t of times) {
      // the RC32 on the phone's USB: its GPS fix of then (ahead of its fixed position)
      const n = (await at("node_samples", "node_id", ap.id, t)).rows[0];
      expect(n.lat).toBeCloseTo(away.lat, 6);
      expect(n.lon).toBeCloseTo(away.lon, 6);
      // a unit beyond it without a fixed position: no location rather than today's
      const l = (await at("link_samples", "child_id", sta.id, t)).rows;
      expect(l).toHaveLength(1);
      expect(l[0].lat).toBeNull();
    }
    const live = (await api("GET", `/api/v1/nodes/${ap.id}`, undefined, "view")).json.node as NodeSummary;
    expect(live.position?.lat).toBeCloseTo(32.0853, 4);
  });

  it("revokes a phone: its socket closes and its token stops working", async () => {
    const closed = new Promise<number>((r) => sim.ws!.on("close", (code) => r(code)));
    expect((await api("DELETE", `/api/v1/devices/${deviceId}`, undefined, "op")).status).toBe(403);
    expect((await api("DELETE", `/api/v1/devices/${deviceId}`)).status).toBe(200);
    expect(await closed).toBe(4001);
    await expect(sim.connect()).rejects.toThrow(/401/);
    expect((await api("GET", "/api/v1/devices")).json.devices).toEqual([]);
    expect((await api("POST", `/api/v1/devices/${deviceId}/hotspot`, { action: "stop" }, "op")).status).toBe(404);
  });
});
