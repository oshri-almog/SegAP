/* Devices (SegAP phones and routers): rows and their API summary. */
import type { DeviceSummary, EngineState, Platform, RouterTelemetry, TsNodeTelemetry, UplinkTelemetry } from "@segap/shared";
import { iso, many, one, type Queryable } from "../db.js";

export interface DeviceRow {
  id: string;
  name: string;
  site_id: string | null;
  enrolled_at: Date;
  deleted_at: Date | null;
  notes: string;
  app_version: string | null;
  app_code: number | null;
  model: string | null;
  android: string | null;
  root: boolean | null;
  platform: Platform;
  os: string | null;
  arch: string | null;
  ts_auto_login: boolean;
  ts_login_paused: string[];
  caps: string[];
  online: boolean;
  connected_at: Date | null;
  last_seen_at: Date | null;
  /** The phone's own rev (protocol; never shown: a plain hash of a config with passwords). */
  config_rev: string | null;
  /** Its revision id as the API shows it, when that revision is stored. */
  config_rev_id: string | null;
  last_tel: TelSnapshot | null;
  last_tel_at: Date | null;
  last_seq: number | null;
  lat: number | null;
  lon: number | null;
  location_acc: number | null;
  location_at: Date | null;
}

/** What is kept of the latest telemetry (tel without t/seq). */
export interface TelSnapshot {
  time: number;
  phone: {
    configRev?: string | null;
    engine?: { state: EngineState; backend?: string | null; profileId?: string | null; ssid?: string | null; channel?: number | null } | null;
    clients?: unknown[];
    battery?: { pct?: number | null; charging?: boolean | null; tempC?: number | null } | null;
    location?: unknown;
  };
  rc32: { serial?: string | null; [k: string]: unknown }[];
  /** Routers (P5). */
  router?: RouterTelemetry | null;
  uplinks?: UplinkTelemetry[] | null;
  ts?: TsNodeTelemetry[] | null;
}

export const DEVICE_COLUMNS = `d.id, d.name, d.site_id, d.enrolled_at, d.deleted_at, d.notes, d.app_version, d.app_code, d.model,
  d.android, d.root, d.platform, d.os, d.arch, d.ts_auto_login, d.ts_login_paused, d.caps, d.online, d.connected_at, d.last_seen_at, d.config_rev,
  (SELECT c.rev_id FROM device_configs c WHERE c.device_id = d.id AND c.rev = d.config_rev ORDER BY c.id DESC LIMIT 1) AS config_rev_id,
  d.last_tel, d.last_tel_at, d.last_seq,
  ST_Y(d.location::geometry) AS lat, ST_X(d.location::geometry) AS lon, d.location_acc, d.location_at`;

/**
 * SQL for the `{id, name}` of each object in the array [expr] of a stored phone config (a jsonb expression), as a
 * jsonb array or NULL. Stored configs come from the phone: anything else there (an object, a string) yields
 * nothing instead of an error.
 */
export const idNamesSql = (expr: string) =>
  `(SELECT jsonb_agg(jsonb_build_object('id', e->>'id', 'name', e->>'name'))
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${expr}) = 'array' THEN ${expr} ELSE '[]'::jsonb END) e
     WHERE jsonb_typeof(e) = 'object')`;

/** Profile names by id from the device's latest stored config (names are not secret). */
export async function profileNames(db: Queryable, deviceIds: string[]): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (!deviceIds.length) return out;
  const rows = await many<{ device_id: string; profiles: { id: string | null; name: string | null }[] | null }>(db,
    `SELECT DISTINCT ON (device_id) device_id, ${idNamesSql("config->'profiles'")} AS profiles
       FROM device_configs WHERE device_id = ANY($1) ORDER BY device_id, id DESC`, [deviceIds]);
  for (const r of rows) {
    out.set(r.device_id, new Map((r.profiles ?? []).filter((p) => p.id != null).map((p) => [p.id!, p.name ?? ""])));
  }
  return out;
}

export function toDeviceSummary(r: DeviceRow, profiles?: Map<string, string>): DeviceSummary {
  const tel = r.last_tel;
  const eng = tel?.phone?.engine ?? null;
  const bat = tel?.phone?.battery ?? null;
  return {
    id: r.id,
    name: r.name,
    siteId: r.site_id,
    online: r.online,
    connectedAt: iso(r.connected_at),
    lastSeenAt: iso(r.last_seen_at),
    appVersion: r.app_version,
    model: r.model,
    android: r.android,
    root: r.root,
    platform: r.platform,
    os: r.os,
    arch: r.arch,
    tsAutoLogin: r.ts_auto_login,
    tsLoginPaused: r.ts_login_paused ?? [],
    engine: eng
      ? {
          state: eng.state,
          backend: eng.backend ?? null,
          profileId: eng.profileId ?? null,
          profileName: (eng.profileId && profiles?.get(eng.profileId)) || null,
          ssid: eng.ssid ?? null,
          channel: eng.channel ?? null,
        }
      : null,
    clientCount: tel?.phone?.clients?.length ?? 0,
    rc32Count: tel?.rc32?.length ?? 0,
    battery: bat ? { pct: bat.pct ?? null, charging: bat.charging ?? null, tempC: bat.tempC ?? null } : null,
    location: r.lat != null && r.lon != null
      ? { lat: r.lat, lon: r.lon, accM: r.location_acc, at: iso(r.location_at)! }
      : null,
    configRev: r.config_rev_id ?? null,
    enrolledAt: iso(r.enrolled_at)!,
    notes: r.notes,
  };
}

export async function getDeviceRow(db: Queryable, id: string): Promise<DeviceRow | null> {
  return one<DeviceRow>(db, `SELECT ${DEVICE_COLUMNS} FROM devices d WHERE d.id = $1 AND d.deleted_at IS NULL`, [id]);
}

export async function deviceSummary(db: Queryable, id: string): Promise<DeviceSummary | null> {
  const r = await getDeviceRow(db, id);
  if (!r) return null;
  return toDeviceSummary(r, (await profileNames(db, [id])).get(id));
}

export async function listDevices(db: Queryable, filter: { siteId?: string; platform?: Platform } = {}): Promise<DeviceSummary[]> {
  const where = ["d.deleted_at IS NULL"];
  const params: unknown[] = [];
  if (filter.siteId) where.push(`d.site_id = $${params.push(filter.siteId)}`);
  if (filter.platform) where.push(`d.platform = $${params.push(filter.platform)}`);
  const rows = await many<DeviceRow>(db, `SELECT ${DEVICE_COLUMNS} FROM devices d WHERE ${where.join(" AND ")} ORDER BY lower(d.name)`, params);
  const names = await profileNames(db, rows.map((r) => r.id));
  return rows.map((r) => toDeviceSummary(r, names.get(r.id)));
}
