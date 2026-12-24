/* Signal-by-location analysis on synthetic data with a known answer (needs the dev database). */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, type Db } from "../src/db.js";
import { HttpError } from "../src/http.js";
import { migrate } from "../src/migrate.js";
import { bestAp, boundedQuery, coverage, mapLayer, recommendations, storeScan, track } from "../src/services/geo.js";

const ADMIN_URL = process.env["TEST_DATABASE_URL"] ?? "postgres://segap:segap-dev@127.0.0.1:55432/segap";
const DB_NAME = `segap_geo_${Date.now()}`;
const MIGRATIONS = new URL("../migrations", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

let db: Db;
const A = { lat: 32.0, lon: 34.0 };
// 1 km east of A
const B = { lat: 32.0, lon: 34.0 + 1000 / (111_320 * Math.cos((32 * Math.PI) / 180)) };
const ids: Record<string, string> = {};
const now = Date.now();
const win = { from: new Date(now - 3600_000), to: new Date(now + 60_000) };

function metres(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const x = ((b.lon - a.lon) * Math.PI / 180) * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
  const y = (b.lat - a.lat) * Math.PI / 180;
  return Math.sqrt(x * x + y * y) * 6_371_000;
}
const rssi = (d: number) => Math.round(-40 - 27 * Math.log10(Math.max(1, d)));

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();
  db = createPool(ADMIN_URL.replace(/\/[^/]+$/, `/${DB_NAME}`));
  await migrate(db, MIGRATIONS);
  const ins = async (name: string, mac: string, p: { lat: number; lon: number }, mode: string, parent?: string) =>
    (await db.query(
      `INSERT INTO nodes (hostname, halow_mac, halow_mode, parent_id, position, position_source, position_at, fixed_position)
       VALUES ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint($6, $5), 4326)::geography, 'fixed', now(), ST_SetSRID(ST_MakePoint($6, $5), 4326)::geography)
       RETURNING id`, [name, mac, mode, parent ?? null, p.lat, p.lon])).rows[0].id as string;
  ids["A"] = await ins("ap-a", "7A:00:00:00:00:0A", A, "ap");
  ids["B"] = await ins("ap-b", "7A:00:00:00:00:0B", B, "ap");
  // the station drives from A to B, on A all the way, then stays near B
  ids["S"] = await ins("station", "78:00:00:00:00:01", B, "sta", ids["A"]);
  for (let i = 0; i <= 40; i++) {
    const f = i / 40;
    const p = { lat: A.lat, lon: A.lon + (B.lon - A.lon) * f * 0.95 };
    const t = new Date(now - (40 - i) * 30_000);
    await db.query(
      `INSERT INTO link_samples (time, child_id, parent_id, kind, up_rssi, ap_rssi, rtt_ms, loss, location)
       VALUES ($1, $2, $3, 'halow', $4, $5, $6, 0, ST_SetSRID(ST_MakePoint($8, $7), 4326)::geography)`,
      [t, ids["S"], ids["A"], rssi(metres(p, A)), rssi(metres(p, A)) - 2, 10 + i, p.lat, p.lon]);
    // a scan at the same place hears both APs
    // the station's own GPS fix there (a scan takes a recent GPS/phone position, else the fixed one)
    await db.query(`UPDATE nodes SET position = ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography, position_source = 'gps', position_at = now()
                     WHERE id = $1`, [ids["S"], p.lat, p.lon]);
    await storeScan(db, ids["S"], { results: [
      { bssid: "7a:00:00:00:00:0a", ssid: "net", rssi: rssi(metres(p, A)), channel: 12 },
      { bssid: "7A-00-00-00-00-0B", ssid: "net", rssi: rssi(metres(p, B)), channel: 28 },
      { bssid: "bad", rssi: -50 },
    ] });
  }
  await db.query(`INSERT INTO node_configs (node_id, rev, config, source) VALUES ($1, 'r1', $2, 'node')`,
    [ids["S"], JSON.stringify({ halow: { bases: ["7A:00:00:00:00:0A"] } })]);
});

afterAll(async () => {
  await db?.end();
  const a = new pg.Client({ connectionString: ADMIN_URL });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await a.end();
});

describe("signal by location", () => {
  it("stores scans with the scanner's position and skips bad BSSIDs", async () => {
    const r = await db.query("SELECT count(*)::int AS n, count(location)::int AS located FROM scan_samples");
    expect(r.rows[0]).toEqual({ n: 82, located: 82 });
  });

  it("builds coverage hexagons per AP, weaker away from the AP", async () => {
    const { cells, truncated } = await coverage(db, win, 100, ids["A"]);
    expect(truncated).toBe(false);
    expect(cells.length).toBeGreaterThan(5);
    expect(cells.every((c) => c.ap === ids["A"] && c.apName === "ap-a")).toBe(true);
    const lonOf = (c: (typeof cells)[number]) => {
      const ring = (c.geometry as { coordinates: number[][][] }).coordinates[0]!;
      return ring.reduce((s, p) => s + p[0]!, 0) / ring.length;
    };
    const west = cells.reduce((a, b) => (lonOf(a) < lonOf(b) ? a : b));
    const east = cells.reduce((a, b) => (lonOf(a) > lonOf(b) ? a : b));
    expect(west.rssiMed).toBeGreaterThan(east.rssiMed + 10);
    // a 100 m hexagon is about 100 m across on the ground (latitude-corrected)
    const ring = (west.geometry as { coordinates: number[][][] }).coordinates[0]!;
    const lons = ring.map((p) => p[0]!);
    const widthM = (Math.max(...lons) - Math.min(...lons)) * 111_320 * Math.cos((32 * Math.PI) / 180);
    expect(widthM).toBeGreaterThan(150);
    expect(widthM).toBeLessThan(250);
  });

  it("finds the best AP per place: A in the west, B in the east", async () => {
    const { cells } = await bestAp(db, win, 100, 1);
    const lonOf = (g: unknown) => {
      const ring = (g as { coordinates: number[][][] }).coordinates[0]!;
      return ring.reduce((s, p) => s + p[0]!, 0) / ring.length;
    };
    const sorted = [...cells].sort((a, b) => lonOf(a.geometry) - lonOf(b.geometry));
    expect(sorted[0]!.ap).toBe(ids["A"]);
    expect(sorted[sorted.length - 1]!.ap).toBe(ids["B"]);
    expect(sorted[sorted.length - 1]!.runnerUp?.ap).toBe(ids["A"]);
  });

  it("recommends moving the station near B to B, with B first in its BASE list", async () => {
    const { recommendations: recs, truncated } = await recommendations(db, win, 120, 6, 2);
    expect(truncated).toBe(false);
    const r = recs.find((x) => x.nodeId === ids["S"])!;
    expect(r.best?.ap).toBe(ids["B"]);
    expect(r.best!.gainDb).toBeGreaterThan(6);
    expect(r.proposedBases[0]).toBe("7A:00:00:00:00:0B");
    expect(r.currentBases).toEqual(["7A:00:00:00:00:0A"]);
    expect(r.reason).toContain("ap-b");
    // just reported, but no phone reaches it: the order cannot be applied now
    expect([r.online, r.manageable]).toEqual([true, false]);
  });

  it("returns the station's track in time order", async () => {
    const pts = await track(db, ids["S"]!, win);
    // 41 samples in the last 20 minutes of a one-hour window: all of them, not thinned
    expect(pts).toHaveLength(41);
    expect(pts[0]!.lon).toBeLessThan(pts[pts.length - 1]!.lon);
    expect(pts[0]!.upRssi!).toBeGreaterThan(pts[pts.length - 1]!.upRssi!);
    expect(pts.every((p, i) => i === 0 || p.t >= pts[i - 1]!.t)).toBe(true);
  });

  it("thins a long track to at most the asked number of points over the span that has samples", async () => {
    const pts = await track(db, ids["S"]!, win, 10);
    expect(pts.length).toBeLessThanOrEqual(10);
    expect(pts.length).toBeGreaterThanOrEqual(8);
    expect(pts[0]!.lon).toBeLessThan(pts[pts.length - 1]!.lon);
    expect(pts.every((p, i) => i === 0 || p.t > pts[i - 1]!.t)).toBe(true);
  });

  it("caps the samples of an analysis and says so", async () => {
    const all = await coverage(db, win, 100);
    const capped = await coverage(db, win, 100, undefined, 1, { maxSamples: 20 });
    expect(all.truncated).toBe(false);
    expect(capped.truncated).toBe(true);
    expect(capped.cells.reduce((n, c) => n + c.n, 0)).toBe(20);
    expect((await bestAp(db, win, 100, 1, { maxSamples: 20 })).truncated).toBe(true);
    expect((await recommendations(db, win, 120, 6, 2, { maxSamples: 20 })).truncated).toBe(true);
  });

  it("keeps the asked hexagon size when the samples spread over two sites far apart", async () => {
    // two sites 50 km apart (30 km east, 40 km north), 10 days ago: one bounding-box grid would have grown the cells
    const t0 = now - 10 * 86400_000;
    const far = { lat: A.lat + 40_000 / 111_320, lon: A.lon + 30_000 / (111_320 * Math.cos((32 * Math.PI) / 180)) };
    for (const [i, p] of [A, far, A, far].entries()) {
      await db.query(
        `INSERT INTO link_samples (time, child_id, parent_id, kind, up_rssi, ap_rssi, rtt_ms, loss, location)
         VALUES ($1, $2, $3, 'halow', -60, -62, 10, 0, ST_SetSRID(ST_MakePoint($5, $4), 4326)::geography)`,
        [new Date(t0 + i * 1000), ids["S"], ids["A"], p.lat, p.lon]);
    }
    const { cells } = await coverage(db, { from: new Date(t0 - 3600_000), to: new Date(t0 + 3600_000) }, 25, ids["A"]);
    expect(cells).toHaveLength(2);
    expect(cells.map((c) => c.n)).toEqual([2, 2]);
    for (const c of cells) {
      const ring = (c.geometry as { coordinates: number[][][] }).coordinates[0]!;
      const lons = ring.map((p) => p[0]!);
      const lat = ring[0]![1]!;
      const widthM = (Math.max(...lons) - Math.min(...lons)) * 111_320 * Math.cos((lat * Math.PI) / 180);
      expect(widthM).toBeGreaterThan(35);
      expect(widthM).toBeLessThan(65);
    }
  });

  it("cancels an analysis that runs too long (503) and frees its connection", async () => {
    const err = await boundedQuery(db, (c) => c.query("SELECT pg_sleep(5)"), 100).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 503, code: "query_too_large" });
    expect((await db.query("SELECT 1 AS one")).rows[0].one).toBe(1);
    // the timeout was local to that transaction
    expect((await db.query("SHOW statement_timeout")).rows[0].statement_timeout).toBe("0");
  });

  it("puts everything with a position on the map layer", async () => {
    const m = await mapLayer(db);
    expect(m.nodes.map((n) => n.name).sort()).toEqual(["ap-a", "ap-b", "station"]);
    expect(m.nodes.find((n) => n.name === "station")!.parentId).toBe(ids["A"]);
  });
});
