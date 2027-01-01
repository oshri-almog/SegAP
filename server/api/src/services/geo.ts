/*
 * Signal by location (Phase 2): coverage hexagons per access point, the best AP per place, tracks, and
 * recommendations for a station's AP order (`halow.bases`).
 *
 * Samples come from link_samples (a unit's link to its parent, at the unit's position: the signal is the
 * unit's own reading `up_rssi`, else the AP's `ap_rssi`) and scan_samples (every BSS a unit heard in a HaLow
 * scan, at the scanner's position). An AP is a node (matched by its HaLow MAC = BSSID) or a bare BSSID.
 */
import pg from "pg";
import { exec, iso, many, one, tx, type Db, type Queryable } from "../db.js";
import { normMac } from "../halow.js";
import { HttpError } from "../http.js";
import { manageOf } from "./manage.js";
import { NODE_SELECT, REPORT_WINDOW_SQL, samplePositionSql, type NodeRow } from "./nodes.js";

/** At most this many samples feed one analysis (coverage, best AP, recommendations); more: `truncated`. */
export const MAX_SAMPLES = 500_000;
/** How long one statement of an analysis may run. */
export const GEO_TIMEOUT_MS = 20_000;

export interface GeoLimits {
  maxSamples?: number;
  timeoutMs?: number;
}

/**
 * Runs [fn] in a transaction whose statements are cancelled after [timeoutMs] (SET LOCAL statement_timeout), so
 * one heavy request cannot hold a database connection for long: that ends as 503 query_too_large.
 */
export async function boundedQuery<T>(db: Db, fn: (c: Queryable) => Promise<T>, timeoutMs = GEO_TIMEOUT_MS): Promise<T> {
  try {
    return await tx(db, async (c) => {
      await c.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.round(timeoutMs))}`);
      return fn(c);
    });
  } catch (e) {
    if (e instanceof pg.DatabaseError && e.code === "57014") {
      throw new HttpError(503, "query_too_large", "query too large: narrow the time window or use larger cells");
    }
    throw e;
  }
}

export interface GeoWindow {
  from: Date;
  to: Date;
}

export interface CoverageCell {
  /** GeoJSON Polygon in WGS84. */
  geometry: unknown;
  ap: string;
  apName: string;
  n: number;
  rssiMed: number;
  rssiP10: number;
  rssiP90: number;
  rttMed: number | null;
  lossAvg: number | null;
}

/** The samples of the window ($1, $2), in Web Mercator (metres at the equator), with their AP key. */
const SAMPLES_SQL = `
  WITH aps AS (SELECT id, coalesce(name, hostname) AS name, halow_mac FROM nodes),
  s AS (
    SELECT ST_Transform(l.location::geometry, 3857) AS g, l.parent_id::text AS ap,
           coalesce(l.up_rssi, l.ap_rssi)::float8 AS rssi, l.rtt_ms::float8 AS rtt, l.loss::float8 AS loss
      FROM link_samples l
     WHERE l.time >= $1 AND l.time < $2 AND l.location IS NOT NULL AND l.child_id IS NOT NULL AND l.parent_id IS NOT NULL
       AND coalesce(l.up_rssi, l.ap_rssi) IS NOT NULL AND l.kind IN ('halow', 'mesh')
    UNION ALL
    SELECT ST_Transform(c.location::geometry, 3857), coalesce(a.id::text, c.bssid), c.rssi::float8, NULL, NULL
      FROM scan_samples c LEFT JOIN aps a ON a.halow_mac = c.bssid
     WHERE c.time >= $1 AND c.time < $2 AND c.location IS NOT NULL AND c.rssi IS NOT NULL
  )`;

/** Whether more than [cap] samples of the window (of AP [ap], or all) exist: the analysis then uses [cap] of them. */
async function overCap(c: Queryable, w: GeoWindow, ap: string | null, cap: number): Promise<boolean> {
  const r = await one<{ n: number }>(c,
    `${SAMPLES_SQL} SELECT count(*)::int AS n FROM (SELECT 1 FROM s WHERE $3::text IS NULL OR ap = $3 LIMIT $4) x`,
    [w.from, w.to, ap, cap + 1]);
  return (r?.n ?? 0) > cap;
}

/**
 * Hexagons of [cellM] metres (corrected for the samples' latitude) with the median, 10th and 90th percentile
 * signal per AP. [ap]: one AP (node id or BSSID), else every AP. Each sample is given the hexagon of one global
 * grid that holds it (ST_HexagonGrid is aligned to the projection's origin, so (i, j) agree across samples):
 * the work grows with the samples only, and only hexagons with samples are made. At most [MAX_SAMPLES] samples
 * (`truncated` says when there were more).
 */
export async function coverage(db: Db, w: GeoWindow, cellM: number, ap?: string, minSamples = 1,
  limits: GeoLimits = {}): Promise<{ cells: CoverageCell[]; truncated: boolean }> {
  const cap = limits.maxSamples ?? MAX_SAMPLES;
  return boundedQuery(db, async (c) => {
    const truncated = await overCap(c, w, ap ?? null, cap);
    const rows = await many<{ geom: string; ap: string; ap_name: string | null; n: number; med: number; p10: number; p90: number; rtt: number | null; loss: number | null }>(c,
      `${SAMPLES_SQL},
       f AS MATERIALIZED (SELECT * FROM s WHERE $4::text IS NULL OR ap = $4 LIMIT $6),
       -- Web Mercator stretches by 1/cos(lat): scale the cell so it is [cellM] on the ground
       ext AS (SELECT $3::float8 / cos(radians(ST_Y(ST_Transform(ST_Centroid(ST_SetSRID(ST_Extent(g), 3857)), 4326)))) AS size FROM f),
       cell AS (
         SELECT h.i, h.j, h.geom, f.ap, f.rssi, f.rtt, f.loss
           FROM f CROSS JOIN ext
           CROSS JOIN LATERAL (SELECT hg.i, hg.j, hg.geom FROM ST_HexagonGrid(ext.size, ST_Expand(f.g, ext.size)) hg
                                WHERE ST_Intersects(hg.geom, f.g) ORDER BY hg.i, hg.j LIMIT 1) h)
       SELECT ST_AsGeoJSON(ST_Transform(any_value(cell.geom), 4326), 6) AS geom, cell.ap,
              (SELECT name FROM aps WHERE aps.id::text = cell.ap) AS ap_name,
              count(*)::int AS n,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY cell.rssi) AS med,
              percentile_cont(0.1) WITHIN GROUP (ORDER BY cell.rssi) AS p10,
              percentile_cont(0.9) WITHIN GROUP (ORDER BY cell.rssi) AS p90,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY cell.rtt) AS rtt,
              avg(cell.loss) AS loss
         FROM cell
        GROUP BY cell.i, cell.j, cell.ap
       HAVING count(*) >= $5
        ORDER BY cell.i, cell.j, med DESC`,
      [w.from, w.to, cellM, ap ?? null, minSamples, cap]);
    const cells = rows.map((r) => ({
      geometry: JSON.parse(r.geom),
      ap: r.ap,
      apName: r.ap_name ?? r.ap,
      n: r.n,
      rssiMed: Math.round(r.med * 10) / 10,
      rssiP10: Math.round(r.p10 * 10) / 10,
      rssiP90: Math.round(r.p90 * 10) / 10,
      rttMed: r.rtt === null ? null : Math.round(r.rtt * 10) / 10,
      lossAvg: r.loss === null ? null : Math.round(r.loss * 10) / 10,
    }));
    return { cells, truncated };
  }, limits.timeoutMs);
}

/** Per hexagon, the AP with the best median signal (among APs with at least [minSamples] samples there). */
export async function bestAp(db: Db, w: GeoWindow, cellM: number, minSamples = 3, limits: GeoLimits = {}) {
  const { cells, truncated } = await coverage(db, w, cellM, undefined, minSamples, limits);
  const byCell = new Map<string, CoverageCell[]>();
  for (const c of cells) {
    const k = JSON.stringify(c.geometry);
    const list = byCell.get(k) ?? [];
    list.push(c);
    byCell.set(k, list);
  }
  const out = [...byCell.values()].map((list) => {
    const sorted = [...list].sort((a, b) => b.rssiMed - a.rssiMed || (a.lossAvg ?? 0) - (b.lossAvg ?? 0));
    const best = sorted[0]!;
    return {
      geometry: best.geometry,
      ap: best.ap,
      apName: best.apName,
      rssiMed: best.rssiMed,
      n: best.n,
      runnerUp: sorted[1] ? { ap: sorted[1].ap, apName: sorted[1].apName, rssiMed: sorted[1].rssiMed, n: sorted[1].n } : null,
    };
  });
  return { cells: out, truncated };
}

/**
 * A node's path: positions with the link's signal, ping and AP, in time order. Up to [max] samples come as they
 * are; more are averaged into at most [max] equal time buckets over the span that holds samples.
 */
export async function track(db: Db, nodeId: string, w: GeoWindow, max = 2000, limits: GeoLimits = {}) {
  type R = { t: Date; lat: number; lon: number; up: number | null; ap: number | null; rtt: number | null; loss: number | null; parent: string | null };
  const rows = await boundedQuery(db, async (c) => {
    const span = await one<{ n: number; first: Date | null; last: Date | null }>(c,
      `SELECT count(*)::int AS n, min(time) AS first, max(time) AS last
         FROM link_samples WHERE child_id = $1 AND time >= $2 AND time < $3 AND location IS NOT NULL`, [nodeId, w.from, w.to]);
    if (!span || span.n <= max || !span.first || !span.last) {
      return many<R>(c,
        `SELECT time AS t, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon, up_rssi AS up, ap_rssi AS ap,
                rtt_ms AS rtt, loss, parent_id::text AS parent
           FROM link_samples WHERE child_id = $1 AND time >= $2 AND time < $3 AND location IS NOT NULL
          ORDER BY time`, [nodeId, w.from, w.to]);
    }
    // buckets aligned to time_bucket's origin: [max - 1] of them over the span touch at most [max]
    const bucketS = Math.max(1, Math.ceil((span.last.getTime() - span.first.getTime()) / 1000 / Math.max(1, max - 1)));
    return many<R>(c,
      `SELECT time_bucket(make_interval(secs => $4), time) AS t,
              avg(ST_Y(location::geometry)) AS lat, avg(ST_X(location::geometry)) AS lon,
              avg(up_rssi) AS up, avg(ap_rssi) AS ap, avg(rtt_ms) AS rtt, avg(loss) AS loss, (array_agg(parent_id::text))[1] AS parent
         FROM link_samples WHERE child_id = $1 AND time >= $2 AND time < $3 AND location IS NOT NULL
        GROUP BY 1 ORDER BY 1 LIMIT $5`, [nodeId, w.from, w.to, bucketS, max]);
  }, limits.timeoutMs);
  const r1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
  return rows.map((r) => ({ t: iso(r.t)!, lat: r.lat, lon: r.lon, upRssi: r1(r.up), apRssi: r1(r.ap), rttMs: r1(r.rtt), loss: r1(r.loss), apId: r.parent }));
}

export interface Recommendation {
  nodeId: string;
  name: string;
  position: { lat: number; lon: number } | null;
  current: { ap: string | null; apName: string | null; rssiMed: number | null };
  candidates: { ap: string; apName: string; bssid: string | null; rssiMed: number; n: number; lossAvg: number | null }[];
  best: { ap: string; apName: string; bssid: string | null; rssiMed: number; gainDb: number } | null;
  /** halow.bases in the proposed order (BSSIDs of APs that are nodes with a known HaLow MAC). */
  proposedBases: string[];
  currentBases: string[] | null;
  reason: string;
  /** As NodeSummary.manageable: the unit answers admin calls through a connected phone (applying also needs that phone approved). */
  manageable: boolean;
  /** As NodeSummary.online: something reported the unit within the report window ([REPORT_WINDOW_SQL]). */
  online: boolean;
}

/**
 * For every station (a node with a parent and a position): the APs heard within [radiusM] of where it is,
 * from the samples of the window, and whether another AP would be clearly better ([marginDb]). One pass over
 * the samples for all stations (at most [MAX_SAMPLES] of them: `truncated`).
 */
export async function recommendations(db: Db, w: GeoWindow, radiusM = 75, marginDb = 6, minSamples = 5,
  limits: GeoLimits = {}): Promise<{ recommendations: Recommendation[]; truncated: boolean }> {
  const cap = limits.maxSamples ?? MAX_SAMPLES;
  type Near = { station: string; ap: string; ap_name: string | null; bssid: string | null; n: number; med: number; loss: number | null };
  const { stations, near, truncated } = await boundedQuery(db, async (c) => {
    const stations = await many<{ id: string; name: string; parent_id: string | null; lat: number | null; lon: number | null; bases: unknown;
      online: boolean; manageable: boolean }>(c,
      `SELECT n.id, coalesce(n.name, n.hostname) AS name, n.parent_id, ST_Y(n.position::geometry) AS lat, ST_X(n.position::geometry) AS lon,
              (SELECT c.config->'halow'->'bases' FROM node_configs c WHERE c.node_id = n.id ORDER BY c.id DESC LIMIT 1) AS bases,
              n.last_seen_at > now() - ${REPORT_WINDOW_SQL} AS online,
              false AS manageable
         FROM nodes n
        WHERE n.parent_id IS NOT NULL AND n.position IS NOT NULL`);
    // as NodeSummary.manageable (services/manage.ts manageOf): one rule for both
    if (stations.length) {
      const rows = await many<NodeRow>(c, `${NODE_SELECT} WHERE n.id = ANY($1::uuid[])`, [stations.map((s) => s.id)]);
      const ok = new Map(rows.map((r) => [r.id, manageOf(r).path !== null]));
      for (const s of stations) s.manageable = ok.get(s.id) ?? false;
    }
    if (!stations.length) return { stations, near: [] as Near[], truncated: false };
    const truncated = await overCap(c, w, null, cap);
    const near = await many<Near>(c,
      `${SAMPLES_SQL},
       f AS MATERIALIZED (SELECT * FROM s LIMIT $5),
       st AS (SELECT n.id, ST_Transform(n.position::geometry, 3857) AS p, ST_Y(n.position::geometry) AS lat
                FROM nodes n WHERE n.parent_id IS NOT NULL AND n.position IS NOT NULL)
       SELECT st.id::text AS station, f.ap, (SELECT name FROM aps WHERE aps.id::text = f.ap) AS ap_name,
              coalesce((SELECT halow_mac FROM aps WHERE aps.id::text = f.ap), CASE WHEN f.ap ~ ':' THEN f.ap END) AS bssid,
              count(*)::int AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY f.rssi) AS med, avg(f.loss) AS loss
         FROM st JOIN f ON ST_DWithin(f.g, st.p, $3 / cos(radians(st.lat)))
        GROUP BY st.id, f.ap HAVING count(*) >= $4
        ORDER BY st.id, med DESC`,
      [w.from, w.to, radiusM, minSamples, cap]);
    return { stations, near, truncated };
  }, limits.timeoutMs);
  const byStation = new Map<string, Near[]>();
  for (const r of near) {
    const list = byStation.get(r.station) ?? [];
    list.push(r);
    byStation.set(r.station, list);
  }
  const out: Recommendation[] = [];
  for (const s of stations) {
    const cands = (byStation.get(s.id) ?? []).map((c) => ({ ap: c.ap, apName: c.ap_name ?? c.ap, bssid: c.bssid ? normMac(c.bssid) : null,
      rssiMed: Math.round(c.med * 10) / 10, n: c.n, lossAvg: c.loss === null ? null : Math.round(c.loss * 10) / 10 }));
    const cur = cands.find((c) => c.ap === s.parent_id) ?? null;
    const top = cands[0] ?? null;
    const currentBases = Array.isArray(s.bases) ? (s.bases as unknown[]).map((b) => normMac(String(b))).filter((b): b is string => !!b) : null;
    const proposed = [...new Set(cands.map((c) => c.bssid).filter((b): b is string => !!b))];
    let best: Recommendation["best"] = null;
    let reason: string;
    if (!top) reason = "no measurements near this position yet";
    else if (!cur) reason = "no measurements of its current AP near this position";
    else if (top.ap !== s.parent_id && top.rssiMed - cur.rssiMed >= marginDb && (top.lossAvg ?? 0) <= (cur.lossAvg ?? 0) + 1) {
      best = { ap: top.ap, apName: top.apName, bssid: top.bssid, rssiMed: top.rssiMed, gainDb: Math.round((top.rssiMed - cur.rssiMed) * 10) / 10 };
      reason = `${top.apName} is ${best.gainDb} dB stronger here (${top.n} samples)`;
    } else reason = "its current AP is the best one here";
    out.push({
      nodeId: s.id, name: s.name, position: s.lat !== null && s.lon !== null ? { lat: s.lat, lon: s.lon } : null,
      current: { ap: s.parent_id, apName: cur?.apName ?? null, rssiMed: cur?.rssiMed ?? null },
      candidates: cands, best, proposedBases: proposed, currentBases, reason, manageable: s.manageable, online: s.online,
    });
  }
  return { recommendations: out, truncated };
}

/** Stores HaLow scan results (`/api/scan/halow`) at the scanner's position. Returns the rows stored. */
export async function storeScan(db: Queryable, nodeId: string, result: unknown): Promise<number> {
  const list = (result as { results?: unknown })?.results;
  if (!Array.isArray(list)) return 0;
  let n = 0;
  for (const r of list.slice(0, 200)) {
    const o = r as { bssid?: unknown; ssid?: unknown; rssi?: unknown; channel?: unknown; bw?: unknown; freq_khz?: unknown };
    const bssid = normMac(typeof o.bssid === "string" ? o.bssid : null);
    if (!bssid || typeof o.rssi !== "number") continue;
    n += await exec(db,
      `INSERT INTO scan_samples (time, node_id, bssid, ssid, rssi, channel, bw_mhz, freq_khz, location)
       SELECT now(), $1, $2, $3, $4, $5, $6, $7, ${samplePositionSql("n.id", "now()")} FROM nodes n WHERE n.id = $1`,
      [nodeId, bssid, typeof o.ssid === "string" ? o.ssid : null, Math.round(o.rssi), typeof o.channel === "number" ? o.channel : null,
        typeof o.bw === "number" ? o.bw : null, typeof o.freq_khz === "number" ? o.freq_khz : null]);
  }
  return n;
}

/** Everything with a position, for the map. */
export async function mapLayer(db: Queryable) {
  const nodes = await many<{ id: string; name: string; lat: number; lon: number; source: string; parent_id: string | null; link: unknown; halow_mode: string | null; online: boolean; fixed: boolean }>(db,
    `SELECT n.id, coalesce(n.name, n.hostname) AS name, ST_Y(n.position::geometry) AS lat, ST_X(n.position::geometry) AS lon,
            n.position_source AS source, n.parent_id, n.link, n.halow_mode,
            n.last_seen_at > now() - ${REPORT_WINDOW_SQL} AS online, n.fixed_position IS NOT NULL AS fixed
       FROM nodes n WHERE n.position IS NOT NULL`);
  const phones = await many<{ id: string; name: string; lat: number; lon: number; online: boolean; at: Date; platform: "android" | "openwrt"; source: string | null }>(db,
    `SELECT id, name, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon, online, location_at AS at, platform, location_source AS source
       FROM devices WHERE location IS NOT NULL AND deleted_at IS NULL`);
  return {
    nodes: nodes.map((n) => ({ id: n.id, name: n.name, lat: n.lat, lon: n.lon, source: n.source, parentId: n.parent_id, link: n.link,
      halowMode: n.halow_mode, online: n.online, fixed: n.fixed })),
    phones: phones.map((p) => ({ id: p.id, name: p.name, lat: p.lat, lon: p.lon, online: p.online, at: iso(p.at), platform: p.platform, source: p.source })),
  };
}
