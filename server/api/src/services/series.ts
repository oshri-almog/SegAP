/*
 * Time series for the charts. Short ranges read the raw hypertables, longer ones the 5-minute and hourly
 * continuous aggregates (real-time, so the newest minutes are included); ranges older than a table keeps
 * read the next coarser one.
 */
import type { SeriesPoint, Settings } from "@segap/shared";
import { iso, many, type Queryable } from "../db.js";
import { normMac } from "../halow.js";
import { badRequest } from "../http.js";
import { getSettings } from "./settings.js";

const BUCKETS_S = [10, 30, 60, 300, 900, 3600, 3 * 3600, 6 * 3600, 86400];
const MAX_POINTS = 400;

export function pickBucket(fromMs: number, toMs: number, requested?: string): number {
  if (requested) {
    const m = /^(\d+)\s*(s|m|h|d)$/.exec(requested.trim());
    if (!m) throw badRequest("bucket like 30s, 5m, 1h, 1d");
    const s = Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as "s" | "m" | "h" | "d"];
    if (s < 10) throw badRequest("bucket at least 10s");
    if ((toMs - fromMs) / 1000 / s > 5000) throw badRequest("too many points: use a larger bucket");
    return s;
  }
  const want = (toMs - fromMs) / 1000 / MAX_POINTS;
  return BUCKETS_S.find((b) => b >= want) ?? 86400;
}

export type SeriesSource = "raw" | "5m" | "1h";
const SOURCE_S: Record<SeriesSource, number> = { raw: 1, "5m": 300, "1h": 3600 };

/**
 * Which table a chart reads and its bucket: the raw table for buckets under 5 minutes, the 5-minute aggregate
 * under an hour, else the hourly one; then the next coarser one while [fromMs] is older than the table keeps
 * (retention, days); an aggregate's bucket is rounded up to a whole number of its own buckets (a 7-minute
 * bucket over 5-minute averages would put each average wholly in one point, shifting values).
 */
export function seriesPlan(fromMs: number, toMs: number, requested: string | undefined, retention: Settings["retention"],
  nowMs = Date.now()): { bucketS: number; source: SeriesSource } {
  const b = pickBucket(fromMs, toMs, requested);
  let source: SeriesSource = b < 300 ? "raw" : b < 3600 ? "5m" : "1h";
  const kept = (days: number) => fromMs >= nowMs - days * 86400_000;
  if (source === "raw" && !kept(retention.rawDays)) source = "5m";
  if (source === "5m" && !kept(retention.fiveMinDays)) source = "1h";
  const g = SOURCE_S[source];
  return { bucketS: Math.ceil(b / g) * g, source };
}

/** The MAC of a `client:<MAC>` metric (colons or dashes, any case) as stored (AA:BB:CC:DD:EE:FF). */
export function clientMetricMac(metric: string): string {
  const raw = metric.slice("client:".length).trim();
  const mac = /^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/.test(raw) ? normMac(raw) : null;
  if (!mac) throw badRequest("client:<MAC>, e.g. client:AA:BB:CC:DD:EE:FF");
  return mac;
}

type Row = { t: Date } & Record<string, number | null | Date>;

function points(rows: Row[]): SeriesPoint[] {
  return rows.map((r) => {
    const p: SeriesPoint = { t: iso(r.t)! };
    for (const [k, v] of Object.entries(r)) if (k !== "t") p[k] = v === null ? null : Math.round(Number(v) * 100) / 100;
    return p;
  });
}

export async function deviceSeries(db: Queryable, deviceId: string, metric: string, from: Date, to: Date, bucket?: string): Promise<SeriesPoint[]> {
  if (metric.startsWith("client:")) {
    // hotspot clients have raw samples only (no aggregates)
    const mac = clientMetricMac(metric);
    const b = pickBucket(from.getTime(), to.getTime(), bucket);
    return points(await many<Row>(db,
      `SELECT time_bucket($4::interval, time) AS t, avg(rssi) AS rssi, avg(down_kbps) AS down, avg(up_kbps) AS up
         FROM client_samples WHERE device_id = $1 AND mac = $5 AND time >= $2 AND time < $3 GROUP BY 1 ORDER BY 1`,
      [deviceId, from, to, `${b} seconds`, mac]));
  }
  const { bucketS: b, source: src } = seriesPlan(from.getTime(), to.getTime(), bucket, (await getSettings(db)).retention);
  const p = [deviceId, from, to, `${b} seconds`];
  const cols: Record<string, string> = {
    clients: "avg(clients) AS clients",
    rate: "avg(rx_bps) AS rx, avg(tx_bps) AS tx",
    battery: src === "raw" ? "avg(battery_pct) AS pct, avg(battery_temp) AS \"tempC\"" : "avg(battery_pct) AS pct, avg(battery_temp) AS \"tempC\"",
  };
  const sel = cols[metric];
  if (!sel) throw badRequest(`unknown metric ${metric}: clients, rate, battery, client:<MAC>`);
  const table = src === "raw" ? "phone_samples" : src === "5m" ? "phone_5m" : "phone_1h";
  const tcol = src === "raw" ? "time" : "bucket";
  return points(await many<Row>(db,
    `SELECT time_bucket($4::interval, ${tcol}) AS t, ${sel} FROM ${table}
      WHERE device_id = $1 AND ${tcol} >= $2 AND ${tcol} < $3 GROUP BY 1 ORDER BY 1`, p));
}

export async function nodeSeries(db: Queryable, nodeId: string, metric: string, from: Date, to: Date, bucket?: string): Promise<SeriesPoint[]> {
  const { bucketS: b, source: src } = seriesPlan(from.getTime(), to.getTime(), bucket, (await getSettings(db)).retention);
  const p = [nodeId, from, to, `${b} seconds`];
  const tcol = src === "raw" ? "time" : "bucket";
  if (metric === "link") {
    const table = src === "raw" ? "link_samples" : src === "5m" ? "link_5m" : "link_1h";
    return points(await many<Row>(db,
      `SELECT time_bucket($4::interval, ${tcol}) AS t, avg(up_rssi) AS "upRssi", avg(ap_rssi) AS "apRssi",
              avg(rtt_ms) AS "rttMs", avg(loss) AS loss
         FROM ${table} WHERE child_id = $1 AND ${tcol} >= $2 AND ${tcol} < $3 GROUP BY 1 ORDER BY 1`, p));
  }
  const cols: Record<string, string> = {
    system: `avg(heap_kb) AS "heapKb", avg(temp_c) AS "tempC", max(uptime_s) AS "uptimeS"`,
    battery: `avg(battery_pct) AS pct, avg(battery_v) AS voltage`,
    clients: `avg(halow_clients) AS clients`,
  };
  const sel = cols[metric];
  if (!sel) throw badRequest(`unknown metric ${metric}: link, system, battery, clients`);
  const table = src === "raw" ? "node_samples" : src === "5m" ? "node_5m" : "node_1h";
  return points(await many<Row>(db,
    `SELECT time_bucket($4::interval, ${tcol}) AS t, ${sel} FROM ${table}
      WHERE node_id = $1 AND ${tcol} >= $2 AND ${tcol} < $3 GROUP BY 1 ORDER BY 1`, p));
}
