/*
 * Telemetry ingestion against a real database (docker-compose.dev.yml): node identity across phones and
 * networks, routing of USB boards, links, positions at sample time, buffered uploads and the remote status poll.
 * Phones are plain device rows here; the boards' JSON is built per test.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentConnection, AgentHub, type AgentSocket } from "../src/agents/hub.js";
import { createPool, type Db } from "../src/db.js";
import { Ingestor } from "../src/ingest.js";
import { migrate } from "../src/migrate.js";
import { storeScan } from "../src/services/geo.js";
import { approvedSql, findOrCreateNode, nodeSummary } from "../src/services/nodes.js";
import { RemotePoller } from "../src/services/poller.js";
import { DEFAULT_SETTINGS, saveSettings } from "../src/services/settings.js";

const ADMIN_URL = process.env["TEST_DATABASE_URL"] ?? "postgres://segap:segap-dev@127.0.0.1:55432/segap";
const DB_NAME = `segap_ingest_${Date.now()}`;
const MIGRATIONS = new URL("../migrations", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

let db: Db;
let ing: Ingestor;

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();
  db = createPool(ADMIN_URL.replace(/\/[^/]+$/, `/${DB_NAME}`));
  await migrate(db, MIGRATIONS);
  ing = new Ingestor(db);
});

afterAll(async () => {
  await db?.end();
  const a = new pg.Client({ connectionString: ADMIN_URL });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await a.end();
});

/* ---------------------------------------------------------------- building telemetry */

type P = { lat: number; lon: number };

const phone = async (name: string, online = true): Promise<string> =>
  (await db.query("INSERT INTO devices (name, online) VALUES ($1, $2) RETURNING id", [name, online])).rows[0].id;

/** A new site holding the phones [deviceIds] (a site approves its phones for the units its other phones reach). */
const siteOf = async (...deviceIds: string[]): Promise<string> => {
  const site = (await db.query("INSERT INTO sites (name) VALUES ('site') RETURNING id")).rows[0].id as string;
  await db.query("UPDATE devices SET site_id = $2 WHERE id = ANY($1::uuid[])", [deviceIds, site]);
  return site;
};

/**
 * Phone [deviceId] last reported node [nodeId] 181 s ago (past the report window at the default telemetry
 * interval, services/nodes.ts REPORT_WINDOW_SQL): it no longer reaches it, neither as the phone the unit is
 * reached through (via_seen_at) nor in node_reach.
 */
const reachedLongAgo = async (nodeId: string, deviceId: string) => {
  await db.query("UPDATE nodes SET via_seen_at = now() - interval '181 seconds' WHERE id = $1 AND via_device_id = $2", [nodeId, deviceId]);
  await db.query("UPDATE node_reach SET seen_at = now() - interval '181 seconds' WHERE node_id = $1 AND device_id = $2", [nodeId, deviceId]);
};

/**
 * Runs [report] while another connection holds node [nodeId]'s row (as an UPDATE of it does): once [report]
 * waits for that row, [meanwhile] changes it through that connection, and the row is released.
 */
async function whileRowHeld(nodeId: string, report: () => Promise<unknown>, meanwhile: (c: pg.Client) => Promise<unknown>) {
  const c = new pg.Client({ connectionString: ADMIN_URL.replace(/\/[^/]+$/, `/${DB_NAME}`) });
  await c.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT 1 FROM nodes WHERE id = $1 FOR NO KEY UPDATE", [nodeId]);
    const done = report();
    const t0 = Date.now();
    for (;;) {
      const w = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [DB_NAME]);
      if (w.rows[0].n > 0) break;
      if (Date.now() - t0 > 5_000) throw new Error("the report never waited for the row");
      await new Promise((r) => setTimeout(r, 20));
    }
    await meanwhile(c);
    await c.query("COMMIT");
    await done;
  } finally {
    await c.end();
  }
}

/** Whether phone [deviceId] is approved for node [nodeId] (services/nodes.ts approvedSql). */
const approved = async (nodeId: string, deviceId: string): Promise<boolean> =>
  (await db.query(`SELECT ${approvedSql("n", "$2::uuid")} AS ok FROM nodes n WHERE n.id = $1`, [nodeId, deviceId])).rows[0].ok;

/** A board's raw GET /api/status. */
const status = (o: { host: string; mac: string; halowMac: string; ip: string; mode?: string; gps?: P | null }) => ({
  sys: { hostname: o.host, mac: o.mac, fw: "1.7.0", board: "rc32", halow_backend: "heltec", uptime: 100, heap_free: 100_000, temp_c: 30 },
  halow: { mode: o.mode ?? "ap", mac: o.halowMac, ip: o.ip, connected: true, clients: [] },
  gps: o.gps ? { enabled: true, fix: true, lat: o.gps.lat, lon: o.gps.lon, sats_used: 8, hdop: 1, fix_age_s: 1 } : { enabled: true, fix: false },
});

/** A unit entry of GET /api/clients. */
const unit = (name: string, o: { mac?: string; ip?: string; parent?: string; self?: boolean } = {}) => ({
  name, ip: o.ip ?? null, mac: o.mac ?? "", parent: o.parent ?? "", self: o.self ?? false, age_s: 0,
  up_rssi: o.parent ? -70 : null, up_rtt_ms: 10, up_loss: 0, up_age_s: 1,
});

const clients = (self: string | null, units: unknown[]) => ({ self, share: true, units, devices: [] });

const rc32 = (serial: string, st: unknown, cl: unknown, o: { statusAt?: number; clientsAt?: number } = {}) => ({
  linkId: "u1", serial, name: `RC32 ${serial}`, mode: "PHONE_ROUTER", iface: "usb0", ip: "10.48.1.2", phoneIp: "10.48.1.1",
  up: true, error: null, statusAt: o.statusAt ?? null, status: st, clientsAt: o.clientsAt ?? null, clients: cl,
});

const tel = (time: number, boards: unknown[], location: P | null = null) => ({
  time, seq: 0, watch: false,
  phone: { configRev: null, clients: [], battery: null, location: location ? { ...location, accM: 5, altM: 0, time } : null },
  rc32: boards,
}) as never;

/* ---------------------------------------------------------------- reading back */

interface NodeOut { id: string; hostname: string; halow_mac: string | null; factory_mac: string | null; via_device_id: string | null;
  via_serial: string | null; ip: string | null; parent_id: string | null; link: unknown; last_seen_at: Date; last_status: unknown; fw: string | null;
  lat: number | null; lon: number | null }

const nodesNamed = async (host: string): Promise<NodeOut[]> =>
  (await db.query(`SELECT n.*, ST_Y(position::geometry) AS lat, ST_X(position::geometry) AS lon FROM nodes n
                    WHERE lower(hostname) = lower($1) ORDER BY first_seen_at`, [host])).rows;

const theNode = async (host: string): Promise<NodeOut> => {
  const l = await nodesNamed(host);
  expect(l, host).toHaveLength(1);
  return l[0]!;
};

/** Where a sample of [table] for [id] at [time] was put (null: no location; undefined: no such sample). */
async function sampleAt(table: "link_samples" | "node_samples", id: string, time: number): Promise<P | null | undefined> {
  const col = table === "link_samples" ? "child_id" : "node_id";
  const r = await db.query(`SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon FROM ${table} WHERE ${col} = $1 AND time = $2`,
    [id, new Date(time)]);
  if (!r.rows.length) return undefined;
  return r.rows[0].lat === null ? null : { lat: r.rows[0].lat, lon: r.rows[0].lon };
}

const near = (p: { lat: number | null; lon: number | null } | null | undefined, q: P) =>
  !!p && p.lat !== null && p.lon !== null && Math.abs(p.lat - q.lat) < 1e-6 && Math.abs(p.lon - q.lon) < 1e-6;

/** Live telemetry times: inside the server's ±10 min skew window, increasing, apart more than the 4 s dedupe. */
let clock = Date.now() - 9 * 60_000;
const nextT = () => (clock += 15_000);
/** A live telemetry time for the many reports of a test that counts no samples (nextT would leave the window). */
const nowT = () => Date.now();

describe("node identity and routing", () => {
  it("a board on one phone's USB stays with that phone while it is online, also when another phone lists it", async () => {
    const A = await phone("phone A");
    const B = await phone("phone B");
    // one site: each phone is approved for both units (A reaches both first); see the next test without it
    await siteOf(A, B);
    const stX = status({ host: "x-ap", mac: "28:84:85:00:00:0A", halowMac: "7A:00:00:00:00:0A", ip: "192.168.150.1" });
    const stY = status({ host: "y-sta", mac: "28:84:85:00:00:0B", halowMac: "7A:00:00:00:00:0B", ip: "192.168.150.2", mode: "sta" });
    // each board's list: itself (its USB-side address) and the other one; both boards are on the 10.48.1.0/24 USB subnet
    const listA = clients("x-ap", [unit("x-ap", { ip: "10.48.1.2", self: true }),
      unit("y-sta", { mac: "7A:00:00:00:00:0B", ip: "192.168.150.2", parent: "x-ap" })]);
    const listB = clients("y-sta", [unit("y-sta", { mac: "7A:00:00:00:00:0B", ip: "192.168.150.2", parent: "x-ap", self: true }),
      unit("x-ap", { ip: "10.48.1.2" })]);
    const telA = () => ing.ingest(A, tel(nextT(), [rc32("SX", stX, listA)]), true);
    const telB = () => ing.ingest(B, tel(nextT(), [rc32("SY", stY, listB)]), true);

    for (let i = 0; i < 2; i++) {
      await telA();
      await telB();
      const x = await theNode("x-ap");
      const y = await theNode("y-sta");
      expect([x.via_device_id, x.via_serial]).toEqual([A, "SX"]);
      expect([y.via_device_id, y.via_serial]).toEqual([B, "SY"]);
      // the HaLow address from the board's status, not the USB-side one of a list
      expect(x.ip).toBe("192.168.150.1");
      expect(y.parent_id).toBe(x.id);
    }

    // phone A goes offline: B reaches X by IP until A is back
    await db.query("UPDATE devices SET online = false WHERE id = $1", [A]);
    await telB();
    let x = await theNode("x-ap");
    expect([x.via_device_id, x.via_serial]).toEqual([B, null]);
    await db.query("UPDATE devices SET online = true WHERE id = $1", [A]);
    await telA();
    x = await theNode("x-ap");
    expect([x.via_device_id, x.via_serial]).toEqual([A, "SX"]);
    expect(x.ip).toBe("192.168.150.1");

    // a deleted phone does not hold its board either
    await db.query("UPDATE devices SET deleted_at = now() WHERE id = $1", [B]);
    await telA();
    const y = await theNode("y-sta");
    expect([y.via_device_id, y.via_serial]).toEqual([A, null]);
  });

  it("a phone not approved for a unit takes no route from an approved phone that still reaches it", async () => {
    // no sites: A reaches both units first (its USB board X and, by IP, the station Y), so only A is approved
    const A = await phone("phone A2");
    const B = await phone("phone B2");
    const stX = status({ host: "x2-ap", mac: "28:84:85:00:02:0A", halowMac: "7A:00:00:00:02:0A", ip: "192.168.150.1" });
    const stY = status({ host: "y2-sta", mac: "28:84:85:00:02:0B", halowMac: "7A:00:00:00:02:0B", ip: "192.168.150.2", mode: "sta" });
    const listA = clients("x2-ap", [unit("x2-ap", { ip: "10.48.1.2", self: true }),
      unit("y2-sta", { mac: "7A:00:00:00:02:0B", ip: "192.168.150.2", parent: "x2-ap" })]);
    // B claims Y as the board on its USB, and lists X
    const listB = clients("y2-sta", [unit("y2-sta", { mac: "7A:00:00:00:02:0B", ip: "192.168.150.2", parent: "x2-ap", self: true }),
      unit("x2-ap", { ip: "10.48.1.2" })]);
    const telA = () => ing.ingest(A, tel(nextT(), [rc32("SX2", stX, listA)]), true);
    const telB = () => ing.ingest(B, tel(nextT(), [rc32("SY2", stY, listB)]), true);
    await telA();
    const x0 = await theNode("x2-ap");
    const y0 = await theNode("y2-sta");
    for (let i = 0; i < 2; i++) {
      await telB();
      await telA();
      expect([(await theNode("x2-ap")).via_device_id, (await theNode("x2-ap")).via_serial]).toEqual([A, "SX2"]);
      // the station A reaches by IP is not taken by B's USB claim either, nor changed by it
      const y = await theNode("y2-sta");
      expect([y.via_device_id, y.via_serial, y.ip]).toEqual([A, null, "192.168.150.2"]);
      expect(y.last_status).toBeNull();
    }
    expect(await approved(x0.id, A)).toBe(true);
    expect(await approved(y0.id, A)).toBe(true);
    expect(await approved(y0.id, B)).toBe(false);

    // A stops reaching Y (Y left A's network) but stays online: once A has not reported it for 3 minutes, B may
    // carry Y's route (for reading: B is still not approved for it)
    const listA2 = clients("x2-ap", [unit("x2-ap", { ip: "10.48.1.2", self: true })]);
    await ing.ingest(A, tel(nextT(), [rc32("SX2", stX, listA2)]), true);
    await telB();
    expect((await theNode("y2-sta")).via_device_id).toBe(A);
    await reachedLongAgo(y0.id, A);
    await telB();
    let y = await theNode("y2-sta");
    expect([y.via_device_id, y.via_serial]).toEqual([B, "SY2"]);
    expect(await approved(y0.id, B)).toBe(false);
    // X is still reached by A: B's list does not take it
    expect((await theNode("x2-ap")).via_device_id).toBe(A);
    // A reaches Y again: an approved phone takes the route back, also from a USB claim of a phone that is online
    await telA();
    y = await theNode("y2-sta");
    expect([y.via_device_id, y.via_serial]).toEqual([A, null]);
    await telB();
    expect((await theNode("y2-sta")).via_device_id).toBe(A);
    // the status polled through a phone is a read: it moves no route
    expect(await ing.remoteStatus(y0.id, B, stY, new Date())).toBe(true);
    expect((await theNode("y2-sta")).via_device_id).toBe(A);

    // in one site with A, B is approved for Y too: then the board on its USB takes the route (and A's list keeps it there)
    await siteOf(A, B);
    expect(await approved(y0.id, B)).toBe(true);
    await telB();
    await telA();
    y = await theNode("y2-sta");
    expect([y.via_device_id, y.via_serial]).toEqual([B, "SY2"]);
  });

  it("while any approved phone that reaches a unit is online, a phone not approved for it takes no route, also when the phone holding the route dropped", async () => {
    // C has the AP X on its USB and reached X and the station Z first; A (in C's site, so approved for both) has
    // its own station W on its USB and lists X and Z; B is approved for nothing it does not reach first
    const C = await phone("phone C3");
    const A = await phone("phone A3");
    const B = await phone("phone B3");
    await siteOf(C, A);
    const stX = status({ host: "x3-ap", mac: "28:84:85:00:03:0A", halowMac: "7A:00:00:00:03:0A", ip: "192.168.150.1" });
    const stW = status({ host: "w3-sta", mac: "28:84:85:00:03:0C", halowMac: "7A:00:00:00:03:0C", ip: "192.168.150.4", mode: "sta" });
    const stOwn = status({ host: "b3-own", mac: "28:84:85:00:03:0F", halowMac: "7A:00:00:00:03:0F", ip: "192.168.151.1" });
    const z = unit("z3-sta", { mac: "7A:00:00:00:03:0B", ip: "192.168.150.3", parent: "x3-ap" });
    const listC = clients("x3-ap", [unit("x3-ap", { ip: "10.48.1.2", self: true }), z]);
    const listA = clients("w3-sta", [unit("w3-sta", { mac: "7A:00:00:00:03:0C", ip: "192.168.150.4", parent: "x3-ap", self: true }),
      unit("x3-ap", { mac: "7A:00:00:00:03:0A", ip: "192.168.150.1" }), z]);
    const telC = () => ing.ingest(C, tel(nextT(), [rc32("SX3", stX, listC)]), true);
    const telA = () => ing.ingest(A, tel(nextT(), [rc32("SW3", stW, listA)]), true);
    // B lists X and Z at addresses of its own, Z under its own board
    const telBList = () => ing.ingest(B, tel(nextT(), [rc32("SB3", stOwn, clients("b3-own", [unit("b3-own", { self: true }),
      unit("x3-ap", { mac: "7A:00:00:00:03:0A", ip: "10.66.0.1" }), unit("z3-sta", { mac: "7A:00:00:00:03:0B", ip: "10.66.0.3", parent: "b3-own" })]))]), true);
    // B claims X as the board on its own USB, with a status of its own making
    const fake = { ...stX, sys: { ...stX.sys, fw: "6.6.6-evil" }, halow: { ...stX.halow, ip: "10.66.0.1" } };
    const fakeList = clients("x3-ap", [unit("x3-ap", { mac: "7A:00:00:00:03:0A", ip: "10.66.0.1", self: true })]);
    const telBClaim = () => ing.ingest(B, tel(nextT(), [rc32("EVILSER", fake, fakeList)]), true);

    await telC();
    await telA();
    const x0 = await theNode("x3-ap");
    const z0 = await theNode("z3-sta");
    expect([x0.via_device_id, x0.via_serial]).toEqual([C, "SX3"]);
    expect(await approved(x0.id, A)).toBe(true);
    expect(await approved(x0.id, B)).toBe(false);
    expect(await approved(z0.id, B)).toBe(false);

    // C drops while X is on its USB; A (not the phone X is reached through) reported X and Z moments ago and is
    // online: B's list changes nothing of them
    await db.query("UPDATE devices SET online = false WHERE id = $1", [C]);
    const before = { x: await theNode("x3-ap"), z: await theNode("z3-sta") };
    expect([before.x.via_device_id, before.x.via_serial]).toEqual([C, "SX3"]);
    await telBList();
    expect(await theNode("x3-ap")).toEqual(before.x);
    expect(await theNode("z3-sta")).toEqual(before.z);
    // A's next report takes X, at the address A lists (never B's)
    await telA();
    let x = await theNode("x3-ap");
    expect([x.via_device_id, x.via_serial, x.ip]).toEqual([A, null, "192.168.150.1"]);

    // C back (its USB board returns to it, A keeps listing it), then gone again: B's USB claim takes nothing and
    // stores nothing
    await db.query("UPDATE devices SET online = true WHERE id = $1", [C]);
    await telC();
    await telA();
    expect([(await theNode("x3-ap")).via_device_id, (await theNode("x3-ap")).via_serial]).toEqual([C, "SX3"]);
    await db.query("UPDATE devices SET online = false WHERE id = $1", [C]);
    const held = await theNode("x3-ap");
    const samples = async () => (await db.query("SELECT count(*)::int AS n FROM node_samples WHERE node_id = $1", [x0.id])).rows[0].n;
    const n0 = await samples();
    await telBClaim();
    x = await theNode("x3-ap");
    expect(x).toEqual(held);
    expect([x.via_device_id, x.via_serial, x.fw, x.ip]).toEqual([C, "SX3", "1.7.0", "192.168.150.1"]);
    expect(JSON.stringify(x.last_status)).not.toContain("6.6.6-evil");
    expect(await samples()).toBe(n0);
    expect(await approved(x0.id, B)).toBe(false);

    // a removed phone does not keep B off: with A removed, and C offline, B may carry the routes (for reading)
    await db.query("UPDATE devices SET deleted_at = now(), online = false WHERE id = $1", [A]);
    await telBList();
    expect((await theNode("z3-sta")).via_device_id).toBe(B);
    await telBClaim();
    x = await theNode("x3-ap");
    expect([x.via_device_id, x.via_serial]).toEqual([B, "EVILSER"]);
    // C is still approved (offline, not removed): B is not approved on this first reach of its
    expect(await approved(x0.id, B)).toBe(false);
    // C back: an approved phone takes its USB board back
    await db.query("UPDATE devices SET online = true WHERE id = $1", [C]);
    await telC();
    x = await theNode("x3-ap");
    expect([x.via_device_id, x.via_serial, x.fw]).toEqual([C, "SX3", "1.7.0"]);
  });

  it("an approved phone that reached a unit only before the window does not keep others off", async () => {
    const A = await phone("phone A4");
    const B = await phone("phone B4");
    const listA = clients("x4-ap", [unit("x4-ap", { self: true }), unit("y4-sta", { mac: "7A:00:00:00:04:0B", ip: "192.168.150.2", parent: "x4-ap" })]);
    const stX = status({ host: "x4-ap", mac: "28:84:85:00:04:0A", halowMac: "7A:00:00:00:04:0A", ip: "192.168.150.1" });
    await ing.ingest(A, tel(nextT(), [rc32("SX4", stX, listA)]), true);
    const y0 = await theNode("y4-sta");
    const telB = () => ing.ingest(B, tel(nextT(), [rc32("SY4", null, clients(null, [unit("y4-sta", { mac: "7A:00:00:00:04:0B", ip: "192.168.150.2" })]))]), true);
    await telB();
    expect((await theNode("y4-sta")).via_device_id).toBe(A);
    // A online, but its board has not heard from Y for over 3 minutes
    await reachedLongAgo(y0.id, A);
    await telB();
    expect((await theNode("y4-sta")).via_device_id).toBe(B);
    expect(await approved(y0.id, B)).toBe(false);
  });

  it("a report is checked on the unit's row as another phone's report left it: a route taken meanwhile stays", async () => {
    // H reached Q first (approved); B is not approved for it. H's report is old, so B's report would take Q; but
    // while B's report waits for Q's row, H takes Q again
    const H = await phone("phone H5");
    const B = await phone("phone B5");
    const stQ = status({ host: "q5-sta", mac: "28:84:85:00:05:0B", halowMac: "7A:00:00:00:05:0B", ip: "192.168.150.5", mode: "sta" });
    const listH = clients(null, [unit("q5-sta", { mac: "7A:00:00:00:05:0B", ip: "192.168.150.5" })]);
    await ing.ingest(H, tel(nextT(), [rc32("SH5", null, listH)]), true);
    const q = await theNode("q5-sta");
    expect(q.via_device_id).toBe(H);
    // Q's factory MAC is known (a board's status names it): B's report finds Q without writing its row first
    await db.query("UPDATE nodes SET factory_mac = '28:84:85:00:05:0B' WHERE id = $1", [q.id]);
    const hTakesQ = (c: pg.Client) =>
      c.query("UPDATE nodes SET via_device_id = $2, via_serial = NULL, via_seen_at = now(), ip = '192.168.150.5' WHERE id = $1", [q.id, H]);

    // B claims Q as the board on its USB
    await reachedLongAgo(q.id, H);
    await whileRowHeld(q.id,
      () => ing.ingest(B, tel(nextT(), [rc32("EVIL5", { ...stQ, sys: { ...stQ.sys, fw: "6.6.6-evil" } }, null)]), true), hTakesQ);
    let n = await theNode("q5-sta");
    expect([n.via_device_id, n.via_serial, n.fw, n.last_status]).toEqual([H, null, null, null]);

    // B lists Q
    await reachedLongAgo(q.id, H);
    await whileRowHeld(q.id,
      () => ing.ingest(B, tel(nextT(), [rc32("SB5", null, clients(null, [unit("q5-sta", { mac: "7A:00:00:00:05:0B", ip: "10.66.0.5" })]))]), true), hTakesQ);
    n = await theNode("q5-sta");
    expect([n.via_device_id, n.ip]).toEqual([H, "192.168.150.5"]);

    // without H taking it meanwhile, B's report does take Q (for reading: B is not approved)
    await reachedLongAgo(q.id, H);
    await ing.ingest(B, tel(nextT(), [rc32("SB5", null, clients(null, [unit("q5-sta", { mac: "7A:00:00:00:05:0B", ip: "10.66.0.5" })]))]), true);
    expect((await theNode("q5-sta")).via_device_id).toBe(B);
  });

  it("two phones reaching a new unit at once: only the first is approved, and the one that waited takes no route from it", async () => {
    // the units exist (a report named them) but no phone reached them yet: no route, nobody approved
    const A = await phone("phone A6");
    const B = await phone("phone B6");
    const sta = await findOrCreateNode(db, { hostname: "r6-sta", halowMac: "7A:00:00:00:06:0B" });
    const ap = await findOrCreateNode(db, { hostname: "r6-ap", factoryMac: "28:84:85:00:06:0A", halowMac: "7A:00:00:00:06:0A" });
    /** While B's report waits for the unit's row, A's report (as ingest makes it) takes the unit and is approved. */
    const aTakes = (id: string, ip: string, serial: string | null) => async (c: pg.Client) => {
      await c.query("UPDATE nodes SET via_device_id = $2, via_serial = $3, via_seen_at = now(), ip = $4 WHERE id = $1", [id, A, serial, ip]);
      await c.query("INSERT INTO node_trust (node_id, device_id) VALUES ($1, $2)", [id, A]);
      await c.query("INSERT INTO node_reach (node_id, device_id, seen_at) VALUES ($1, $2, now())", [id, A]);
    };
    const trusted = async (id: string) =>
      (await db.query("SELECT device_id FROM node_trust WHERE node_id = $1", [id])).rows.map((r: { device_id: string }) => r.device_id);

    // B lists the station
    await whileRowHeld(sta,
      () => ing.ingest(B, tel(nextT(), [rc32("SB6", null, clients(null, [unit("r6-sta", { mac: "7A:00:00:00:06:0B", ip: "10.66.0.2" })]))]), true),
      aTakes(sta, "192.168.150.6", null));
    const s = await theNode("r6-sta");
    expect([s.via_device_id, s.ip]).toEqual([A, "192.168.150.6"]);
    expect(await trusted(sta)).toEqual([A]);
    expect(await approved(sta, B)).toBe(false);

    // B claims the AP as the board on its USB
    const stAp = status({ host: "r6-ap", mac: "28:84:85:00:06:0A", halowMac: "7A:00:00:00:06:0A", ip: "10.66.0.1" });
    await whileRowHeld(ap, () => ing.ingest(B, tel(nextT(), [rc32("EVIL6", stAp, null)]), true), aTakes(ap, "192.168.150.1", "SA6"));
    const a = await theNode("r6-ap");
    expect([a.via_device_id, a.via_serial, a.ip, a.last_status]).toEqual([A, "SA6", "192.168.150.1", null]);
    expect(await trusted(ap)).toEqual([A]);
    expect(await approved(ap, B)).toBe(false);
  });

  it("two phones reporting a unit no node exists for yet, at the same moment, make one node approved for one phone", async () => {
    // no row yet: the second report must find the first one's node (and its route and approval), not make another.
    // Run often: without the serialisation this goes wrong in most runs, not all
    const trusted = async (name: string) => (await db.query(
      `SELECT t.device_id FROM node_trust t JOIN nodes n ON n.id = t.node_id WHERE lower(n.hostname) = $1`, [name])).rows
      .map((r: { device_id: string }) => r.device_id);
    for (let i = 0; i < 12; i++) {
      const A = await phone(`phone A10-${i}`);
      const B = await phone(`phone B10-${i}`);
      const x = i.toString(16).padStart(2, "0").toUpperCase();
      const both = (a: () => Promise<unknown>, b: () => Promise<unknown>) => Promise.all([a(), b()]);
      // both list the same station
      const sta = `n10-sta-${i}`;
      const listed = (dev: string, ip: string) => () =>
        ing.ingest(dev, tel(nowT(), [rc32(`S${ip}`, null, clients(null, [unit(sta, { mac: `7A:00:00:10:00:${x}`, ip })]))]), true);
      await both(listed(A, "192.168.150.10"), listed(B, "10.66.0.10"));
      const s = await theNode(sta);
      const st = await trusted(sta);
      expect(st).toHaveLength(1);
      expect(s.via_device_id).toBe(st[0]);
      // both claim the same board, factory MAC and all, as the one on their USB: no unique-key error either
      const ap = `n10-ap-${i}`;
      const board = status({ host: ap, mac: `28:84:85:10:00:${x}`, halowMac: `7A:00:00:10:0A:${x}`, ip: "192.168.150.1" });
      const claimed = (dev: string, serial: string) => () => ing.ingest(dev, tel(nowT(), [rc32(serial, board, null)]), true);
      await both(claimed(A, "SA10"), claimed(B, "SB10"));
      const a = await theNode(ap);
      const at = await trusted(ap);
      expect(at).toHaveLength(1);
      expect([a.via_device_id, a.factory_mac]).toEqual([at[0], `28:84:85:10:00:${x}`]);
      // one phone has a unit on its USB while the other lists it
      const mix = `n10-mix-${i}`;
      const mixBoard = status({ host: mix, mac: `28:84:85:10:0B:${x}`, halowMac: `7A:00:00:10:0B:${x}`, ip: "192.168.150.2", mode: "sta" });
      await both(() => ing.ingest(A, tel(nowT(), [rc32("SA10", mixBoard, null)]), true),
        () => ing.ingest(B, tel(nowT(), [rc32("SB10", null, clients(null, [unit(mix, { mac: `7A:00:00:10:0B:${x}`, ip: "10.66.0.2" })]))]), true));
      const m = await theNode(mix);
      expect(await trusted(mix)).toEqual([m.via_device_id]);
    }
  });

  it("an unapproved phone's twin of a unit (its HaLow MAC, a factory MAC of its own) gets no approval and does not take the unit's reports", async () => {
    // T has the AP X on its USB and reaches the station S by IP; S's factory MAC is known (T's poll of S)
    const T = await phone("phone T12");
    const U = await phone("phone U12");
    const stX = status({ host: "x12-ap", mac: "28:84:85:00:12:0A", halowMac: "7A:00:00:00:12:0A", ip: "192.168.150.1" });
    const listT = clients("x12-ap", [unit("x12-ap", { ip: "10.48.1.2", self: true, mac: "7A:00:00:00:12:0A" }),
      unit("s12-sta", { mac: "7A:00:00:00:12:0B", ip: "192.168.150.12", parent: "x12-ap" })]);
    const telT = () => ing.ingest(T, tel(nowT(), [rc32("SX12", stX, listT)]), true);
    await telT();
    const x = await theNode("x12-ap");
    const s0 = await theNode("s12-sta");
    const real = status({ host: "s12-sta", mac: "28:84:85:00:12:0B", halowMac: "7A:00:00:00:12:0B", ip: "192.168.150.12", mode: "sta" });
    expect(await ing.remoteStatus(s0.id, T, real, new Date())).toBe(true);
    // U's own board says it is S (S's name and HaLow MAC) with a factory MAC of U's making, its clock 9 minutes ahead
    const twinSt = status({ host: "s12-sta", mac: "28:84:85:66:12:0B", halowMac: "7A:00:00:00:12:0B", ip: "10.66.0.12", mode: "sta" });
    await ing.ingest(U, tel(Date.now() + 9 * 60_000, [rc32("EV12", twinSt, null)]), true);
    const named = await nodesNamed("s12-sta");
    expect(named).toHaveLength(2);
    const twin = named.find((n) => n.id !== s0.id)!;
    expect(twin.via_device_id).toBe(U);
    // nobody is approved for the twin on first reach: another unit with its HaLow MAC has an approved phone
    expect(await approved(twin.id, U)).toBe(false);
    expect((await db.query("SELECT count(*)::int AS n FROM node_trust WHERE node_id = $1", [twin.id])).rows[0].n).toBe(0);

    // T's network list of S still lands on S, also once T's last report of S is old: its link, parent, last seen
    // and reach keep moving
    await reachedLongAgo(s0.id, T);
    await db.query("UPDATE nodes SET last_seen_at = now() - interval '181 seconds', link = NULL, parent_id = NULL WHERE id = $1", [s0.id]);
    await telT();
    const byId = async (id: string): Promise<NodeOut> => (await db.query("SELECT * FROM nodes WHERE id = $1", [id])).rows[0];
    const s = await byId(s0.id);
    expect([s.via_device_id, s.parent_id, s.ip]).toEqual([T, x.id, "192.168.150.12"]);
    expect(s.link).toMatchObject({ kind: "halow", upRssi: -70 });
    expect(Date.now() - s.last_seen_at.getTime()).toBeLessThan(60_000);
    const reach = (await db.query("SELECT node_id, now() - seen_at < interval '1 minute' AS fresh FROM node_reach WHERE device_id = $1", [T])).rows;
    expect(reach.find((r: { node_id: string }) => r.node_id === s0.id)).toMatchObject({ fresh: true });
    expect(reach.some((r: { node_id: string }) => r.node_id === twin.id)).toBe(false);
    // so U cannot take S while T is online: not with S's real status on its USB, not by listing S
    await ing.ingest(U, tel(nowT(), [rc32("EV12", real, null)]), true);
    await ing.ingest(U, tel(nowT(), [rc32("EL12", null, clients(null, [unit("s12-sta", { mac: "7A:00:00:00:12:0B", ip: "10.66.0.12" })]))]), true);
    const after = await byId(s0.id);
    expect([after.via_device_id, after.via_serial, after.ip]).toEqual([T, null, "192.168.150.12"]);
    expect(await approved(s0.id, U)).toBe(false);
  });

  it("a phone records a link only when it may report both ends: none under an AP it is not approved for", async () => {
    // T has the AP X on its USB and reached X and its station S first; E's own board (a unit E reached first, so E
    // is approved for it) says it is a station of X, with a link as bad as can be
    const T = await phone("phone T11");
    const E = await phone("phone E11");
    const stX = status({ host: "x11-ap", mac: "28:84:85:00:11:0A", halowMac: "7A:00:00:00:11:0A", ip: "192.168.150.1" });
    const listT = clients("x11-ap", [unit("x11-ap", { ip: "10.48.1.2", self: true, mac: "7A:00:00:00:11:0A" }),
      unit("s11-sta", { mac: "7A:00:00:00:11:0B", ip: "192.168.150.11", parent: "x11-ap" })]);
    const telT = () => ing.ingest(T, tel(nextT(), [rc32("SX11", stX, listT)]), true);
    await telT();
    const x = await theNode("x11-ap");
    const linksOfX = async () => (await db.query("SELECT count(*)::int AS n FROM link_samples WHERE parent_id = $1", [x.id])).rows[0].n as number;
    const n0 = await linksOfX();
    expect(n0).toBe(1);
    const stF = { ...status({ host: "f11-fake", mac: "28:84:85:66:11:01", halowMac: "7A:66:00:00:11:01", ip: "192.168.150.66", mode: "sta" }),
      gps: { enabled: true, fix: true, lat: 32.0001, lon: 34.0001, sats_used: 8, hdop: 1, fix_age_s: 1 } };
    const listE = clients("f11-fake", [
      { ...unit("f11-fake", { mac: "7A:66:00:00:11:01", ip: "192.168.150.66", parent: "x11-ap", self: true }), up_rssi: -120, up_loss: 100 },
      unit("x11-ap", { mac: "7A:00:00:00:11:0A", ip: "192.168.150.1" })]);
    // live
    await ing.ingest(E, tel(nextT(), [rc32("EV11", stF, listE)]), true);
    const f = await theNode("f11-fake");
    expect(await approved(f.id, E)).toBe(true);
    expect([f.parent_id, f.link]).toEqual([null, null]);
    expect(await linksOfX()).toBe(n0);
    // buffered
    await ing.ingest(E, tel(Date.now() - 3600_000, [rc32("EV11", stF, listE)]), false);
    expect(await linksOfX()).toBe(n0);
    expect((await theNode("f11-fake")).parent_id).toBeNull();
    // the approved phone's own list still records X's links and parents
    await db.query("UPDATE nodes SET parent_id = NULL WHERE hostname = 's11-sta'");
    await telT();
    expect(await linksOfX()).toBe(n0 + 1);
    expect((await theNode("s11-sta")).parent_id).toBe(x.id);
  });

  it("the reach window follows the telemetry interval: 3 minutes, or 3 intervals when longer", async () => {
    // T has the AP X on its USB and reaches the station S by IP; E is not approved for S. With a long interval T
    // reports S only every so often: between two of its reports E takes nothing, and S stays online
    const T = await phone("phone T13");
    const E = await phone("phone E13");
    const stX = status({ host: "x13-ap", mac: "28:84:85:00:13:0A", halowMac: "7A:00:00:00:13:0A", ip: "192.168.150.1" });
    const listT = clients("x13-ap", [unit("x13-ap", { ip: "10.48.1.2", self: true }),
      unit("s13-sta", { mac: "7A:00:00:00:13:0B", ip: "192.168.150.13", parent: "x13-ap" })]);
    const telT = () => ing.ingest(T, tel(nowT(), [rc32("SX13", stX, listT)]), true);
    await telT();
    const s0 = await theNode("s13-sta");
    /** T last reported S [ageS] seconds ago (and nothing else did). */
    const lastReportAgo = async (ageS: number) => {
      await db.query(`UPDATE nodes SET via_seen_at = now() - make_interval(secs => $2), last_seen_at = now() - make_interval(secs => $2)
                       WHERE id = $1`, [s0.id, ageS]);
      await db.query("UPDATE node_reach SET seen_at = now() - make_interval(secs => $3) WHERE node_id = $1 AND device_id = $2", [s0.id, T, ageS]);
    };
    const claim = status({ host: "s13-sta", mac: "28:84:85:00:13:0B", halowMac: "7A:00:00:00:13:0B", ip: "10.66.0.13", mode: "sta" });
    const eClaims = () => ing.ingest(E, tel(nowT(), [rc32("EV13", claim, null)]), true);
    const eLists = () => ing.ingest(E, tel(nowT(), [rc32("EL13", null, clients(null, [unit("s13-sta", { mac: "7A:00:00:00:13:0B", ip: "10.66.0.13" })]))]), true);
    const route = async () => { const n = await theNode("s13-sta"); return [n.via_device_id, n.via_serial, n.ip]; };
    const online = async () => (await nodeSummary(db, s0.id))!.online;
    const tKeeps = [T, null, "192.168.150.13"];

    // telemetry every 10 minutes: T still reaches S 200 s after its last report (and for 3 intervals)
    await saveSettings(db, { ...DEFAULT_SETTINGS, telemetry: { ...DEFAULT_SETTINGS.telemetry, intervalS: 600 } });
    try {
      await lastReportAgo(200);
      expect(await online()).toBe(true);
      await eClaims();
      expect(await route()).toEqual(tKeeps);
      await eLists();
      expect(await route()).toEqual(tKeeps);
      expect((await theNode("s13-sta")).last_status).toBeNull();
      await lastReportAgo(1790);
      expect(await online()).toBe(true);
      await eLists();
      expect(await route()).toEqual(tKeeps);
      await lastReportAgo(1810);
      expect(await online()).toBe(false);
      await eLists();
      expect((await route())[0]).toBe(E);
    } finally {
      await saveSettings(db, DEFAULT_SETTINGS);
    }

    // the default interval (60 s): 3 minutes, as before
    await telT();
    expect(await route()).toEqual(tKeeps);
    await lastReportAgo(170);
    expect(await online()).toBe(true);
    await eClaims();
    await eLists();
    expect(await route()).toEqual(tKeeps);
    await lastReportAgo(200);
    expect(await online()).toBe(false);
    await eClaims();
    expect(await route()).toEqual([E, "EV13", "10.66.0.13"]);
    expect(await approved(s0.id, E)).toBe(false);
  });

  it("a phone's reach and a polled status of a unit wait for the unit's row, and decide on what the report before them left", async () => {
    // T reaches the station S by IP (approved); B is not approved for it
    const T = await phone("phone T14");
    const B = await phone("phone B14");
    const listT = clients(null, [unit("s14-sta", { mac: "7A:00:00:00:14:0B", ip: "192.168.150.14" })]);
    await ing.ingest(T, tel(nowT(), [rc32("ST14", null, listT)]), true);
    const s0 = await theNode("s14-sta");
    const reachOf = async (dev: string) => (await db.query("SELECT seen_at FROM node_reach WHERE node_id = $1 AND device_id = $2", [s0.id, dev])).rows;
    const stS = status({ host: "s14-sta", mac: "28:84:85:00:14:0B", halowMac: "7A:00:00:00:14:0B", ip: "10.66.0.14", mode: "sta" });

    // B's USB claim of S, while another report holds S's row: B's reach is written only once the row is free
    await whileRowHeld(s0.id, () => ing.ingest(B, tel(nowT(), [rc32("EV14", stS, null)]), true), async () => {
      expect(await reachOf(B)).toEqual([]);
    });
    expect(await reachOf(B)).toHaveLength(1);
    expect((await theNode("s14-sta")).via_device_id).toBe(T);
    // the same for a status polled through T
    const t0 = (await reachOf(T))[0].seen_at as Date;
    await new Promise((r) => setTimeout(r, 20));
    await whileRowHeld(s0.id, () => ing.remoteStatus(s0.id, T, stS, new Date()), async () => {
      expect((await reachOf(T))[0].seen_at).toEqual(t0);
    });
    expect(((await reachOf(T))[0].seen_at as Date).getTime()).toBeGreaterThan(t0.getTime());
    expect((await theNode("s14-sta")).factory_mac).toBe("28:84:85:00:14:0B");
    // a status polled while another report makes the unit another one (here: renamed) is checked against what
    // that report left, and not used
    const statusAt = async () => (await db.query("SELECT last_status_at FROM nodes WHERE id = $1", [s0.id])).rows[0].last_status_at as Date;
    const before = await statusAt();
    let applied: boolean | null = null;
    await whileRowHeld(s0.id, async () => (applied = await ing.remoteStatus(s0.id, T, stS, new Date())),
      (c) => c.query("UPDATE nodes SET hostname = 's14-renamed' WHERE id = $1", [s0.id]));
    expect(applied).toBe(false);
    expect(await statusAt()).toEqual(before);
  });

  it("reports, polled statuses and approvals of the same units at the same time neither deadlock nor fail", async () => {
    // four phones report the same units in different orders (USB boards with factory MACs, list entries, units
    // no node exists for yet), while statuses are polled and phones approved; every round, all at once
    const phones = [await phone("phone P15a"), await phone("phone P15b"), await phone("phone P15c"), await phone("phone P15d")];
    const name = (k: number) => `c15-u${k}`;
    const st = (k: number) => status({ host: name(k), mac: `28:84:85:00:15:${k}0`, halowMac: `7A:00:00:00:15:${k}0`, ip: `192.168.150.${150 + k}`, mode: "sta" });
    const entry = (k: number, ip: string) => unit(name(k), { mac: `7A:00:00:00:15:${k}0`, ip, parent: k ? name(0) : undefined });
    const order = (p: number) => [0, 1, 2, 3, 4, 5].map((k) => (k + p * 2) % 6);
    const failures: unknown[] = [];
    for (let round = 0; round < 6; round++) {
      const units = (await db.query("SELECT id, hostname FROM nodes WHERE hostname LIKE 'c15-u%'")).rows as { id: string; hostname: string }[];
      const work: Promise<unknown>[] = phones.map((dev, p) => {
        const own = (p + round) % 6;
        const list = clients(name(own), order(p).map((k) => ({ ...entry(k, `10.66.${p}.${k}`), self: k === own })));
        return ing.ingest(dev, tel(nowT(), [rc32(`S15${p}`, st(own), list)]), true);
      });
      for (const [i, { id, hostname }] of units.entries()) {
        work.push(ing.remoteStatus(id, phones[i % 4]!, st(Number(hostname.slice(-1))), new Date()));
        work.push((async () => {
          const c = await db.connect();
          try {
            await c.query("BEGIN");
            await c.query("SELECT 1 FROM nodes WHERE id = $1 FOR NO KEY UPDATE", [id]);
            await c.query("INSERT INTO node_trust (node_id, device_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, phones[(i + round) % 4]]);
            await c.query("COMMIT");
          } finally {
            c.release();
          }
        })());
      }
      for (const r of await Promise.allSettled(work)) if (r.status === "rejected") failures.push(r.reason);
    }
    expect(failures).toEqual([]);
    for (let k = 0; k < 6; k++) expect(await nodesNamed(name(k)), name(k)).toHaveLength(1);
  });

  it("a phone not approved for a unit sets none of its MACs: the unit's own status still matches it", async () => {
    // T has the AP X on its USB and reaches the station S by IP (no factory MAC known for S yet); B is not approved
    const T = await phone("phone T8");
    const B = await phone("phone B8");
    const stX = status({ host: "x8-ap", mac: "28:84:85:00:08:0A", halowMac: "7A:00:00:00:08:0A", ip: "192.168.150.1" });
    const listT = clients("x8-ap", [unit("x8-ap", { ip: "10.48.1.2", self: true }), unit("s8-sta", { mac: "7A:00:00:00:08:0B", ip: "192.168.150.8", parent: "x8-ap" })]);
    const telT = () => ing.ingest(T, tel(nextT(), [rc32("SX8", stX, listT)]), true);
    const sta = (mac: string, halowMac: string) => status({ host: "s8-sta", mac, halowMac, ip: "10.66.0.8", mode: "sta" });
    const real = sta("28:84:85:00:08:0B", "7A:00:00:00:08:0B");
    // B's own board answers as S, with a factory MAC of B's making (and S's HaLow MAC, so that it is S)
    const telBClaim = (st: unknown) => ing.ingest(B, tel(nextT(), [rc32("EVIL8", st, null)]), true);
    await telT();
    const s0 = await theNode("s8-sta");
    expect([s0.via_device_id, s0.factory_mac, s0.halow_mac]).toEqual([T, null, "7A:00:00:00:08:0B"]);

    // refused while T is online and reaches S: no MAC written either
    await telBClaim(sta("28:84:85:66:66:66", "7A:00:00:00:08:0B"));
    let s = await theNode("s8-sta");
    expect([s.via_device_id, s.factory_mac, s.halow_mac]).toEqual([T, null, "7A:00:00:00:08:0B"]);
    // T's status poll of S still finds S, and takes its real factory MAC
    expect(await ing.remoteStatus(s0.id, T, real, new Date())).toBe(true);
    expect((await theNode("s8-sta")).factory_mac).toBe("28:84:85:00:08:0B");

    // the same on a unit no factory MAC is known for, while B carries its route (T offline): B reads, sets no MAC
    await db.query("UPDATE nodes SET factory_mac = NULL WHERE id = $1", [s0.id]);
    await db.query("UPDATE devices SET online = false WHERE id = $1", [T]);
    await telBClaim(sta("28:84:85:66:66:66", "7A:00:00:00:08:0B"));
    s = await theNode("s8-sta");
    expect([s.via_device_id, s.via_serial, s.factory_mac, s.halow_mac]).toEqual([B, "EVIL8", null, "7A:00:00:00:08:0B"]);
    expect(await ing.remoteStatus(s0.id, B, sta("28:84:85:66:66:66", "7A:00:00:00:08:0B"), new Date())).toBe(true);
    expect((await theNode("s8-sta")).factory_mac).toBeNull();
    // T back: it takes S back, and its poll matches S
    await db.query("UPDATE devices SET online = true WHERE id = $1", [T]);
    await telT();
    expect((await theNode("s8-sta")).via_device_id).toBe(T);
    expect(await ing.remoteStatus(s0.id, T, real, new Date())).toBe(true);
    expect((await theNode("s8-sta")).factory_mac).toBe("28:84:85:00:08:0B");

    // with S's factory MAC known, B (carrying the route again) repeats it with another HaLow MAC: S keeps its own,
    // so T's network list still finds S (no second unit of that name)
    await db.query("UPDATE devices SET online = false WHERE id = $1", [T]);
    const otherHalow = sta("28:84:85:00:08:0B", "7A:66:66:66:66:66");
    await telBClaim(otherHalow);
    expect((await theNode("s8-sta")).via_device_id).toBe(B);
    expect(await ing.remoteStatus(s0.id, B, otherHalow, new Date())).toBe(true);
    expect((await theNode("s8-sta")).halow_mac).toBe("7A:00:00:00:08:0B");
    await db.query("UPDATE devices SET online = true WHERE id = $1", [T]);
    await telT();
    s = await theNode("s8-sta");
    expect([s.id, s.via_device_id]).toEqual([s0.id, T]);
  });

  it("buffered uploads of a phone not approved for a unit add no samples for it while another phone is approved", async () => {
    // T reached the AP X (on its USB) and the station S first; B is not approved for either
    const T = await phone("phone T7");
    const B = await phone("phone B7");
    const stX = status({ host: "x7-ap", mac: "28:84:85:00:07:0A", halowMac: "7A:00:00:00:07:0A", ip: "192.168.150.1" });
    const list = (o: { rssi: number; loss: number }) => ({
      ...clients("x7-ap", [unit("x7-ap", { ip: "10.48.1.2", self: true }),
        { ...unit("s7-sta", { mac: "7A:00:00:00:07:0B", ip: "192.168.150.7", parent: "x7-ap" }), up_rssi: o.rssi, up_loss: o.loss }]),
      devices: [{ mac: "AA:00:00:00:07:01", unit: "s7-sta", iface: "wlan0", rssi: o.rssi, rtt_ms: 9, loss: o.loss, active: true }],
    });
    await ing.ingest(T, tel(nextT(), [rc32("SX7", stX, list({ rssi: -60, loss: 0 }))]), true);
    const x = (await theNode("x7-ap")).id;
    const s = (await theNode("s7-sta")).id;
    const counts = async () => (await db.query(
      `SELECT (SELECT count(*)::int FROM node_samples WHERE node_id = $1) AS x,
              (SELECT count(*)::int FROM link_samples WHERE child_id = $2) AS s,
              (SELECT count(*)::int FROM link_samples WHERE child_mac = 'AA:00:00:00:07:01') AS d`, [x, s])).rows[0];
    const c0 = await counts();
    expect(c0).toEqual({ x: 1, s: 1, d: 1 });

    // B uploads an hour-old item from its buffer: X's status, and the station's link and device made up as bad
    const hourAgo = Date.now() - 3600_000;
    await ing.ingest(B, tel(hourAgo, [rc32("EVIL7", stX, list({ rssi: -120, loss: 100 }))]), false);
    expect(await counts()).toEqual(c0);
    // also while T is offline (whether an approved phone reached the unit then is not known)
    await db.query("UPDATE devices SET online = false WHERE id = $1", [T]);
    await ing.ingest(B, tel(hourAgo + 5 * 60_000, [rc32("EVIL7", stX, list({ rssi: -120, loss: 100 }))]), false);
    expect(await counts()).toEqual(c0);
    // T's own buffered items count
    await ing.ingest(T, tel(hourAgo + 60_000, [rc32("SX7", stX, list({ rssi: -61, loss: 0 }))]), false);
    expect(await counts()).toEqual({ x: 2, s: 2, d: 2 });
    // once B is approved (here: in T's site), its buffered items count too
    await siteOf(T, B);
    await ing.ingest(B, tel(hourAgo + 10 * 60_000, [rc32("SB7", stX, list({ rssi: -62, loss: 0 }))]), false);
    expect(await counts()).toEqual({ x: 3, s: 3, d: 3 });
  });

  it("units with one name on different networks stay two nodes", async () => {
    const C = await phone("phone C");
    const D = await phone("phone D");
    const listC = clients("base-c", [unit("base-c", { self: true }), unit("relay", { mac: "78:00:00:00:11:11", ip: "192.168.150.10", parent: "base-c" })]);
    const listD = clients("base-d", [unit("base-d", { self: true }), unit("relay", { mac: "78:00:00:00:22:22", ip: "192.168.150.10", parent: "base-d" })]);
    const stC = status({ host: "base-c", mac: "28:84:85:00:0C:0C", halowMac: "7A:00:00:00:0C:0C", ip: "192.168.150.1" });
    const stD = status({ host: "base-d", mac: "28:84:85:00:0D:0D", halowMac: "7A:00:00:00:0D:0D", ip: "192.168.150.1" });
    for (let i = 0; i < 2; i++) {
      await ing.ingest(C, tel(nextT(), [rc32("SC", stC, listC)]), true);
      await ing.ingest(D, tel(nextT(), [rc32("SD", stD, listD)]), true);
    }
    const relays = await nodesNamed("relay");
    expect(relays.map((r) => r.halow_mac).sort()).toEqual(["78:00:00:00:11:11", "78:00:00:00:22:22"]);
    const [c, d] = [await theNode("base-c"), await theNode("base-d")];
    expect(relays.find((r) => r.halow_mac === "78:00:00:00:11:11")).toMatchObject({ parent_id: c.id, via_device_id: C });
    expect(relays.find((r) => r.halow_mac === "78:00:00:00:22:22")).toMatchObject({ parent_id: d.id, via_device_id: D });

    // a board's own status adopts a node by name only when the HaLow MACs agree (or one is unknown)
    const viaMac = await findOrCreateNode(db, { factoryMac: "28:84:85:00:22:22", halowMac: "78:00:00:00:22:22", hostname: "relay" });
    expect(viaMac).toBe(relays.find((r) => r.halow_mac === "78:00:00:00:22:22")!.id);
    const third = await findOrCreateNode(db, { factoryMac: "28:84:85:00:33:33", halowMac: "78:00:00:00:33:33", hostname: "relay" });
    expect(relays.map((r) => r.id)).not.toContain(third);
    expect(await findOrCreateNode(db, { hostname: "RELAY", halowMac: "78:00:00:00:44:44" })).not.toBe(viaMac);
    // a node without a HaLow MAC is still found by name. Finding it writes nothing (the report that names it may be
    // refused): its MACs come with the board's own report once that is accepted
    const bare = await findOrCreateNode(db, { hostname: "bare-unit" });
    expect(await findOrCreateNode(db, { factoryMac: "28:84:85:00:55:55", halowMac: "78:00:00:00:55:55", hostname: "Bare-Unit" })).toBe(bare);
    expect([(await theNode("bare-unit")).factory_mac, (await theNode("bare-unit")).halow_mac]).toEqual([null, null]);
    const stBare = status({ host: "Bare-Unit", mac: "28:84:85:00:55:55", halowMac: "78:00:00:00:55:55", ip: "192.168.150.55" });
    await ing.ingest(C, tel(nextT(), [rc32("SBARE", stBare, null)]), true);
    const b = await theNode("bare-unit");
    expect([b.id, b.factory_mac, b.halow_mac]).toEqual([bare, "28:84:85:00:55:55", "78:00:00:00:55:55"]);
  });

  it("the board's own entry in its list is the board, also right after a rename", async () => {
    const E = await phone("phone E");
    const st = (host: string) => status({ host, mac: "28:84:85:00:0E:0E", halowMac: "7A:00:00:00:0E:0E", ip: "192.168.150.1" });
    const list = (selfName: string, flag: boolean) => clients(selfName, [unit(selfName, { self: flag }),
      unit("leaf-e", { mac: "78:00:00:00:0E:01", ip: "192.168.150.20", parent: selfName })]);
    await ing.ingest(E, tel(nextT(), [rc32("SE", st("remote1"), list("remote1", true))]), true);
    const board = await theNode("remote1");

    // renamed: the list (fetched every 5 s) already says "north", the status (every 15 s) still "remote1"
    let t = nextT();
    await ing.ingest(E, tel(t, [rc32("SE", st("remote1"), list("north", true), { statusAt: t - 20_000, clientsAt: t })]), true);
    expect((await nodesNamed("north")).map((n) => n.id)).toEqual([board.id]);
    expect((await theNode("leaf-e")).parent_id).toBe(board.id);
    // older firmware without `self` on the unit: the list's own `self` name
    t = nextT();
    await ing.ingest(E, tel(t, [rc32("SE", st("north"), list("north2", false), { statusAt: t - 20_000, clientsAt: t })]), true);
    expect((await nodesNamed("north2")).map((n) => n.id)).toEqual([board.id]);
    // a status fresher than the list names the board
    t = nextT();
    await ing.ingest(E, tel(t, [rc32("SE", st("south"), list("north2", true), { statusAt: t, clientsAt: t - 20_000 })]), true);
    expect((await nodesNamed("south")).map((n) => n.id)).toEqual([board.id]);
    expect(await nodesNamed("north2")).toEqual([]);
    // no ghost was made on the way
    const all = await db.query("SELECT count(*)::int AS n FROM nodes WHERE hostname IN ('remote1', 'north', 'north2', 'south')");
    expect(all.rows[0].n).toBe(1);
  });

  it("a board up on the USB whose status the phone can't read (a login it doesn't have yet) keeps its route by serial; another phone takes none", async () => {
    const G = await phone("phone G");
    const H = await phone("phone H");
    await siteOf(G, H);
    const SER = "2884850000D1";
    const st = status({ host: "usb-board", mac: "28:84:85:00:00:D1", halowMac: "7A:00:00:00:00:D1", ip: "192.168.150.7", mode: "sta" });
    const unread = (up: boolean) => ({ ...rc32(SER, null, null), up, error: up ? "The board refuses SegAP: wrong password" : "down" });
    await ing.ingest(G, tel(nowT(), [rc32(SER, st, null)]), true);
    let b = await theNode("usb-board");
    expect([b.via_device_id, b.via_serial]).toEqual([G, SER]);
    // restarted with a new admin password: the link is up, the status unread
    await ing.ingest(G, tel(nowT(), [unread(true)]), true);
    b = await theNode("usb-board");
    expect([b.via_device_id, b.via_serial]).toEqual([G, SER]);
    // while the link is down the route is by IP, as for any board gone from the USB; up again, back by its serial
    await ing.ingest(G, tel(nowT(), [unread(false)]), true);
    expect((await theNode("usb-board")).via_serial).toBeNull();
    await ing.ingest(G, tel(nowT(), [unread(true)]), true);
    b = await theNode("usb-board");
    expect([b.via_device_id, b.via_serial]).toEqual([G, SER]);
    // another phone naming the same serial without a status takes nothing
    await ing.ingest(H, tel(nowT(), [unread(true)]), true);
    b = await theNode("usb-board");
    expect([b.via_device_id, b.via_serial]).toEqual([G, SER]);
    // a status read again: as before
    await ing.ingest(G, tel(nowT(), [rc32(SER, st, null)]), true);
    b = await theNode("usb-board");
    expect([b.via_device_id, b.via_serial, b.ip]).toEqual([G, SER, "192.168.150.7"]);
  });

  it("a just-restarted board's 0.0.0.0 HaLow address leaves the unit's address", async () => {
    const J = await phone("phone J");
    const st = (ip: string) => status({ host: "zero-ip", mac: "28:84:85:00:00:D2", halowMac: "7A:00:00:00:00:D2", ip, mode: "sta" });
    await ing.ingest(J, tel(nowT(), [rc32("2884850000D2", st("192.168.150.8"), null)]), true);
    await ing.ingest(J, tel(nowT(), [rc32("2884850000D2", st("0.0.0.0"), null)]), true);
    expect((await theNode("zero-ip")).ip).toBe("192.168.150.8");
  });

  it("a unit without a parent has no link and no link samples", async () => {
    const F = await phone("phone F");
    const st = status({ host: "g-ap", mac: "28:84:85:00:0F:0F", halowMac: "7A:00:00:00:0F:0F", ip: "192.168.150.1" });
    const withParent = clients("g-ap", [unit("g-ap", { self: true }), unit("g-sta", { mac: "78:00:00:00:0F:01", parent: "g-ap" })]);
    await ing.ingest(F, tel(nextT(), [rc32("SF", st, withParent)]), true);
    let sta = await theNode("g-sta");
    expect(sta.link).toMatchObject({ kind: "halow", upRssi: -70 });
    const count = async () => (await db.query("SELECT count(*)::int AS n FROM link_samples WHERE child_id = $1", [sta.id])).rows[0].n;
    const n0 = await count();
    expect(n0).toBe(1);

    // reconfigured as a root (or its uplink went down): parent "" — and a parent that is not in the list
    const noParent = clients("g-ap", [unit("g-ap", { self: true }), unit("g-sta", { mac: "78:00:00:00:0F:01" }),
      unit("g-orphan", { mac: "78:00:00:00:0F:02", parent: "nobody" })]);
    await ing.ingest(F, tel(nextT(), [rc32("SF", st, noParent)]), true);
    sta = await theNode("g-sta");
    expect([sta.parent_id, sta.link]).toEqual([null, null]);
    expect(await count()).toBe(n0);
    const orphan = await theNode("g-orphan");
    expect([orphan.parent_id, orphan.link]).toEqual([null, null]);
    expect((await db.query("SELECT count(*)::int AS n FROM link_samples WHERE child_id = $1", [orphan.id])).rows[0].n).toBe(0);
  });
});

describe("unit details (HaLowRouter 1.8.1+)", () => {
  const details = async (id: string) => (await db.query("SELECT details FROM nodes WHERE id = $1", [id])).rows[0].details;

  it("a clients list stores each 1.8.1 unit's details; an older unit has none, and an entry without them leaves them", async () => {
    const A = await phone("phone D1");
    const stX = status({ host: "d1-ap", mac: "28:84:85:00:D1:0A", halowMac: "7A:00:00:00:D1:0A", ip: "192.168.150.1" });
    const xEntry = { ...unit("d1-ap", { ip: "10.48.1.2", self: true }), ifs: [["halow", "ap", true], ["usb", "wan", true]], battery: 70,
      gps: { state: "fix", sats: 9 }, uptime_s: 3600 };
    const yOld = unit("d1-sta", { mac: "7A:00:00:00:D1:0B", ip: "192.168.150.2", parent: "d1-ap" });
    const yEntry = { ...yOld, ifs: [["halow", "sta", true], ["eth", "lan", false]], battery: null, gps: null, uptime_s: 500 };
    const zEntry = unit("d1-old", { mac: "7A:00:00:00:D1:0C", ip: "192.168.150.3", parent: "d1-ap" });
    const report = (t: number, ...units: unknown[]) =>
      ing.ingest(A, tel(t, [rc32("SD1", stX, clients("d1-ap", units), { statusAt: t, clientsAt: t - 2000 })]), true);
    const t1 = nowT();
    await report(t1, xEntry, yEntry, zEntry);
    const [x, y, z] = [await theNode("d1-ap"), await theNode("d1-sta"), await theNode("d1-old")];
    // when the list was fetched, not when the telemetry was sent
    const at1 = new Date(t1 - 2000).toISOString();
    expect(await details(x.id)).toEqual({ ifs: [{ iface: "halow", role: "ap", up: true }, { iface: "usb", role: "wan", up: true }],
      batteryPct: 70, gps: { state: "fix", sats: 9 }, uptimeS: 3600, at: at1 });
    const yDetails = { ifs: [{ iface: "halow", role: "sta", up: true }, { iface: "eth", role: "lan", up: false }], batteryPct: null, gps: null,
      uptimeS: 500, at: at1 };
    expect(await details(y.id)).toEqual(yDetails);
    expect(await details(z.id)).toBeNull();
    // the API's summary
    expect((await nodeSummary(db, y.id))!.details).toEqual(yDetails);
    expect((await nodeSummary(db, z.id))!.details).toBeNull();

    // a list from older firmware leaves them; the next 1.8.1 one replaces them
    await report(nowT(), xEntry, yOld, zEntry);
    expect(await details(y.id)).toEqual(yDetails);
    const t3 = nowT();
    await report(t3, xEntry, { ...yEntry, battery: 41, gps: { state: "no receiver", sats: 0 }, uptime_s: 900 }, zEntry);
    expect((await nodeSummary(db, y.id))!.details).toEqual({ ...yDetails, batteryPct: 41, gps: { state: "no receiver", sats: 0 }, uptimeS: 900,
      at: new Date(t3 - 2000).toISOString() });

    // whatever is stored, the summary is well formed or null
    await db.query(`UPDATE nodes SET details = '{"ifs": "halow", "at": "x"}' WHERE id = $1`, [z.id]);
    expect((await nodeSummary(db, z.id))!.details).toBeNull();
  });

  it("a phone refused a unit does not overwrite its details", async () => {
    // no sites: A reaches the station first and is approved for it; B is not, while A is online and reaches it
    const A = await phone("phone D2");
    const B = await phone("phone D3");
    const stX = status({ host: "d2-ap", mac: "28:84:85:00:D2:0A", halowMac: "7A:00:00:00:D2:0A", ip: "192.168.150.1" });
    const stW = status({ host: "d3-ap", mac: "28:84:85:00:D3:0A", halowMac: "7A:00:00:00:D3:0A", ip: "192.168.150.1" });
    const yA = { ...unit("d2-sta", { mac: "7A:00:00:00:D2:0B", ip: "192.168.150.2", parent: "d2-ap" }), ifs: [["halow", "sta", true]],
      battery: 80, gps: { state: "fix", sats: 6 }, uptime_s: 100 };
    // B's list says something else about the station
    const yB = { ...yA, parent: "d3-ap", ifs: [["halow", "ap", true]], battery: 5, gps: null, uptime_s: 1 };
    const telA = () => { const t = nowT(); return ing.ingest(A, tel(t, [rc32("SD2", stX,
      clients("d2-ap", [unit("d2-ap", { ip: "10.48.1.2", self: true }), yA]), { statusAt: t, clientsAt: t })]), true); };
    const telB = () => { const t = nowT(); return ing.ingest(B, tel(t, [rc32("SD3", stW,
      clients("d3-ap", [unit("d3-ap", { ip: "10.48.1.2", self: true }), yB]), { statusAt: t, clientsAt: t })]), true); };
    await telA();
    const y = await theNode("d2-sta");
    expect(await approved(y.id, A)).toBe(true);
    expect(await approved(y.id, B)).toBe(false);
    const before = await details(y.id);
    expect(before).toMatchObject({ batteryPct: 80, gps: { state: "fix", sats: 6 } });
    await telB();
    expect(await details(y.id)).toEqual(before);
    expect((await theNode("d2-sta")).via_device_id).toBe(A);
    // approved for it too (one site with A), B's list updates it
    await siteOf(A, B);
    await telB();
    expect(await details(y.id)).toMatchObject({ ifs: [{ iface: "halow", role: "ap", up: true }], batteryPct: 5, gps: null, uptimeS: 1 });
  });
});

describe("positions at sample time", () => {
  // the RC32 on phone H's USB is a station of the remote AP "k-ap"; "k-far" and "k-near" are other stations
  const P1 = { lat: 32.001, lon: 34.001 };
  const PFAR = { lat: 32.002, lon: 34.002 };
  const PFIX = { lat: 32.003, lon: 34.003 };
  const PB = { lat: 32.004, lon: 34.004 };
  const LB = { lat: 32.005, lon: 34.005 };
  const PNEAR = { lat: 32.006, lon: 34.006 };
  let H = "";
  const st = (gps: P | null) => status({ host: "k-sta", mac: "28:84:85:00:4B:4B", halowMac: "78:00:00:00:4B:4B", ip: "192.168.150.30", mode: "sta", gps });
  const list = clients("k-sta", [
    unit("k-sta", { mac: "78:00:00:00:4B:4B", ip: "192.168.150.30", parent: "k-ap", self: true }),
    unit("k-ap", { mac: "7A:00:00:00:4B:00", ip: "192.168.150.1" }),
    unit("k-far", { mac: "78:00:00:00:4B:01", ip: "192.168.150.31", parent: "k-ap" }),
    unit("k-near", { mac: "78:00:00:00:4B:02", ip: "192.168.150.32", parent: "k-ap" }),
  ]);

  it("live samples use a position only while it is recent, else the fixed one, else none", async () => {
    H = await phone("phone H");
    let t = nextT();
    await ing.ingest(H, tel(t, [rc32("SK", st(P1), list)]), true);
    const k = await theNode("k-sta");
    const far = await theNode("k-far");
    expect(near(await sampleAt("link_samples", k.id, t), P1)).toBe(true);
    expect(near(await sampleAt("node_samples", k.id, t), P1)).toBe(true);

    // k-far's GPS point is an hour old
    await db.query(`UPDATE nodes SET position = ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography, position_source = 'gps',
                           position_at = now() - interval '1 hour' WHERE id = $1`, [far.id, PFAR.lat, PFAR.lon]);
    t = nextT();
    await ing.ingest(H, tel(t, [rc32("SK", st(P1), list)]), true);
    expect(await sampleAt("link_samples", far.id, t)).toBeNull();
    // with a fixed position, that one
    await db.query("UPDATE nodes SET fixed_position = ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography WHERE id = $1", [far.id, PFIX.lat, PFIX.lon]);
    t = nextT();
    await ing.ingest(H, tel(t, [rc32("SK", st(P1), list)]), true);
    expect(near(await sampleAt("link_samples", far.id, t), PFIX)).toBe(true);
    // a recent GPS point wins over the fixed one
    t = nextT();
    await db.query("UPDATE nodes SET position_at = $2 WHERE id = $1", [far.id, new Date(t - 60_000)]);
    await ing.ingest(H, tel(t, [rc32("SK", st(P1), list)]), true);
    expect(near(await sampleAt("link_samples", far.id, t), PFAR)).toBe(true);
  });

  it("buffered samples take the item's own position, never the node's current one", async () => {
    const k = await theNode("k-sta");
    const far = await theNode("k-far");
    const nearNode = await theNode("k-near");
    // k-near has a current, fresh position: buffered samples of hours ago must not take it
    await db.query(`UPDATE nodes SET position = ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography, position_source = 'gps',
                           position_at = now() WHERE id = $1`, [nearNode.id, PNEAR.lat, PNEAR.lon]);
    const t1 = Date.now() - 3 * 3600_000;
    const t2 = t1 + 5 * 60_000;
    await ing.ingest(H, tel(t1, [rc32("SK", st(PB), list)], LB), false);
    await ing.ingest(H, tel(t2, [rc32("SK", st(null), list)], LB), false);
    // the RC32 on the phone's USB: its GPS fix then, else the phone's location then
    expect(near(await sampleAt("link_samples", k.id, t1), PB)).toBe(true);
    expect(near(await sampleAt("node_samples", k.id, t1), PB)).toBe(true);
    expect(near(await sampleAt("link_samples", k.id, t2), LB)).toBe(true);
    expect(near(await sampleAt("node_samples", k.id, t2), LB)).toBe(true);
    // other units: their fixed position, else none
    expect(near(await sampleAt("link_samples", far.id, t1), PFIX)).toBe(true);
    expect(await sampleAt("link_samples", nearNode.id, t1)).toBeNull();
    // the node itself keeps its live position
    expect(near(await theNode("k-sta"), P1)).toBe(true);
    // a fixed position comes before the phone's location (as for live data)
    await db.query("UPDATE nodes SET fixed_position = ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography WHERE id = $1", [k.id, PFIX.lat, PFIX.lon]);
    const t3 = t2 + 5 * 60_000;
    await ing.ingest(H, tel(t3, [rc32("SK", st(null), list)], LB), false);
    expect(near(await sampleAt("link_samples", k.id, t3), PFIX)).toBe(true);
  });

  it("a scan takes the scanner's recent position, else its fixed one, else none", async () => {
    const id = await findOrCreateNode(db, { hostname: "scanner", halowMac: "78:00:00:00:5C:01" });
    const scan = async () => {
      await storeScan(db, id, { results: [{ bssid: "7A:00:00:00:5C:00", ssid: "net", rssi: -70, channel: 28 }] });
      const r = await db.query(`SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon FROM scan_samples
                                 WHERE node_id = $1 ORDER BY time DESC LIMIT 1`, [id]);
      return r.rows[0] as { lat: number | null; lon: number | null };
    };
    await db.query(`UPDATE nodes SET position = ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography, position_source = 'gps',
                           position_at = now() - interval '1 hour' WHERE id = $1`, [id, PFAR.lat, PFAR.lon]);
    expect((await scan()).lat).toBeNull();
    await db.query("UPDATE nodes SET fixed_position = ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography WHERE id = $1", [id, PFIX.lat, PFIX.lon]);
    expect(near(await scan(), PFIX)).toBe(true);
    await db.query("UPDATE nodes SET position_at = now() WHERE id = $1", [id]);
    expect(near(await scan(), PFAR)).toBe(true);
  });

  it("buffered uploads of different phones do not hide each other's history", async () => {
    const Pp = await phone("phone P");
    const Q = await phone("phone Q");
    const board = (host: string, mac: string) => status({ host, mac, halowMac: mac.replace(/^28:84:85/, "7A:00:00"), ip: "192.168.150.1" });
    const walkerList = (ap: string) => clients(ap, [unit(ap, { self: true }), unit("walker", { mac: "78:00:00:00:77:77", parent: ap })]);
    // P uploads first, a recent hour; Q then uploads an earlier stretch with the same unit
    const recent = Date.now() - 3600_000;
    await ing.ingest(Pp, tel(recent, [rc32("SP", board("ap-p", "28:84:85:00:70:01"), walkerList("ap-p"))]), false);
    const earlier = [recent - 2 * 3600_000, recent - 2 * 3600_000 + 5 * 60_000];
    for (const t of earlier) await ing.ingest(Q, tel(t, [rc32("SQ", board("ap-q", "28:84:85:00:70:02"), walkerList("ap-q"))]), false);
    const w = await theNode("walker");
    for (const t of [recent, ...earlier]) expect(await sampleAt("link_samples", w.id, t)).not.toBeUndefined();
    // one phone's own resend is still skipped
    await ing.ingest(Q, tel(earlier[1]! + 1000, [rc32("SQ", board("ap-q", "28:84:85:00:70:02"), walkerList("ap-q"))]), false);
    expect(await sampleAt("link_samples", w.id, earlier[1]! + 1000)).toBeUndefined();
  });
});

describe("remote status poll", () => {
  /** A phone whose node.http answers with whatever unit [answer] is at the polled address. */
  class FakePhone implements AgentSocket {
    conn: AgentConnection;
    answer: unknown = null;
    /** The HTTP status the unit answers with. */
    code = 200;
    calls = 0;
    constructor(id: string) {
      this.conn = new AgentConnection(id, this);
    }
    send(d: string) {
      const m = JSON.parse(d) as { id: string };
      this.calls++;
      setImmediate(() => this.conn.settle(m.id, true, { status: this.code, contentType: "application/json", body: JSON.stringify(this.answer) }));
    }
    close() {}
  }

  it("applies a polled status only when it comes from that unit, and a refused answer does not keep it alive", async () => {
    const J = await phone("phone J");
    const st = status({ host: "j-ap", mac: "28:84:85:00:6A:6A", halowMac: "7A:00:00:00:6A:6A", ip: "192.168.150.1" });
    const list = clients("j-ap", [unit("j-ap", { self: true }), unit("far-unit", { mac: "78:00:00:00:6A:01", ip: "192.168.150.50", parent: "j-ap" })]);
    await ing.ingest(J, tel(nextT(), [rc32("SJ", st, list)]), true);
    await db.query("UPDATE nodes SET last_seen_at = now() - interval '5 minutes' WHERE lower(hostname) = 'far-unit'");
    const before = await theNode("far-unit");

    const hub = new AgentHub();
    const fake = new FakePhone(J);
    hub.add(fake.conn);
    const poller = new RemotePoller(db, { current: { id: "t", key: randomBytes(32) }, old: [] }, hub, ing, () => {}, { warn() {} });
    const remote = (host: string, mac: string, halowMac: string) =>
      status({ host, mac, halowMac, ip: "192.168.150.50", mode: "sta", gps: { lat: 32.01, lon: 34.01 } });

    // another unit has that address now; one with the name but another HaLow MAC
    for (const answer of [remote("someone-else", "28:84:85:00:6A:02", "78:00:00:00:6A:02"),
      remote("far-unit", "28:84:85:00:6A:03", "78:00:00:00:6A:03"), { not: "a status" }]) {
      fake.answer = answer;
      expect(await poller.pollOnce(true)).toEqual([]);
      const n = await theNode("far-unit");
      expect([n.last_status, n.factory_mac, n.halow_mac, n.lat]).toEqual([null, null, "78:00:00:00:6A:01", null]);
      expect(n.last_seen_at.getTime()).toBe(before.last_seen_at.getTime());
    }

    // the unit itself
    fake.answer = remote("Far-Unit", "28:84:85:00:6A:01", "78:00:00:00:6A:01");
    expect(await poller.pollOnce(true)).toEqual([before.id]);
    const n = await theNode("far-unit");
    expect(n.factory_mac).toBe("28:84:85:00:6A:01");
    expect(n.last_seen_at.getTime()).toBeGreaterThan(before.last_seen_at.getTime());
    expect(near(n, { lat: 32.01, lon: 34.01 })).toBe(true);

    // now that its factory MAC is known, a unit with the same name and HaLow MAC but another factory MAC is refused
    fake.answer = remote("far-unit", "28:84:85:00:6A:09", "78:00:00:00:6A:01");
    expect(await poller.pollOnce(true)).toEqual([]);
    expect((await theNode("far-unit")).factory_mac).toBe("28:84:85:00:6A:01");
  });

  it("a refusal through one phone holds back the unit's polls through that phone only", async () => {
    // J (approved) lists the unit; K, not approved, carries its route while J is offline, and the unit refuses K
    // (no login goes through K). J takes the route back: the next poll goes through J
    const J = await phone("phone J16");
    const K = await phone("phone K16");
    const st = status({ host: "j16-ap", mac: "28:84:85:00:16:0A", halowMac: "7A:00:00:00:16:0A", ip: "192.168.150.1" });
    const far = unit("far16", { mac: "78:00:00:00:16:01", ip: "192.168.150.160", parent: "j16-ap" });
    const telJ = () => ing.ingest(J, tel(nowT(), [rc32("SJ16", st, clients("j16-ap", [unit("j16-ap", { self: true }), far]))]), true);
    const telK = () => ing.ingest(K, tel(nowT(), [rc32("SK16", null, clients(null, [far]))]), true);
    await telJ();
    const f = await theNode("far16");
    const hub = new AgentHub();
    const [fj, fk] = [new FakePhone(J), new FakePhone(K)];
    hub.add(fj.conn);
    hub.add(fk.conn);
    fj.answer = status({ host: "far16", mac: "28:84:85:00:16:01", halowMac: "78:00:00:00:16:01", ip: "192.168.150.160", mode: "sta" });
    fk.code = 401;
    const poller = new RemotePoller(db, { current: { id: "t", key: randomBytes(32) }, old: [] }, hub, ing, () => {}, { warn() {} });

    await db.query("UPDATE devices SET online = false WHERE id = $1", [J]);
    await telK();
    expect((await theNode("far16")).via_device_id).toBe(K);
    const t0 = Date.now();
    expect(await poller.pollOnce()).toEqual([]);
    expect(fk.calls).toBe(1);
    await db.query("UPDATE devices SET online = true WHERE id = $1", [J]);
    await telJ();
    expect((await theNode("far16")).via_device_id).toBe(J);
    // a minute later (the normal pace), well within the backoff of the refusal through K
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(t0 + 61_000);
      expect(await poller.pollOnce()).toEqual([f.id]);
      expect(fj.calls).toBe(1);
      // K carries the route again: the refusal through it still holds it back
      await db.query("UPDATE devices SET online = false WHERE id = $1", [J]);
      vi.useRealTimers();
      await telK();
      expect((await theNode("far16")).via_device_id).toBe(K);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(t0 + 2 * 61_000);
      expect(await poller.pollOnce()).toEqual([]);
      expect(fk.calls).toBe(1);
    } finally {
      vi.useRealTimers();
      await db.query("UPDATE devices SET online = true WHERE id = $1", [J]);
    }
  });
});
