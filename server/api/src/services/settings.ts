/* Server settings (retention, telemetry pace) and applying the retention policies to TimescaleDB. */
import { settingsSchema, type Settings } from "@segap/shared";
import { exec, one, type Queryable } from "../db.js";

export const DEFAULT_SETTINGS: Settings = {
  retention: { rawDays: 30, fiveMinDays: 180, hourDays: 1095 },
  telemetry: { intervalS: 60, watchIntervalS: 5, location: true },
};

export async function getSettings(db: Queryable): Promise<Settings> {
  const row = await one<{ value: unknown }>(db, "SELECT value FROM settings WHERE key = 'main'");
  const r = settingsSchema.safeParse(row?.value);
  return r.success ? r.data : DEFAULT_SETTINGS;
}

export async function saveSettings(db: Queryable, s: Settings) {
  await exec(db, `INSERT INTO settings (key, value) VALUES ('main', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [JSON.stringify(s)]);
  await applyRetention(db, s);
}

const RAW = ["phone_samples", "client_samples", "node_samples", "link_samples", "scan_samples"];
const FIVE = ["phone_5m", "node_5m", "link_5m"];
const HOUR = ["phone_1h", "node_1h", "link_1h"];

/** (Re)sets the retention policy of every hypertable and continuous aggregate. */
export async function applyRetention(db: Queryable, s: Settings) {
  const set = async (rel: string, days: number) => {
    await exec(db, "SELECT remove_retention_policy($1::regclass, if_exists => true)", [rel]);
    await exec(db, "SELECT add_retention_policy($1::regclass, drop_after => make_interval(days => $2))", [rel, days]);
  };
  for (const t of RAW) await set(t, s.retention.rawDays);
  for (const t of FIVE) await set(t, s.retention.fiveMinDays);
  for (const t of HOUR) await set(t, s.retention.hourDays);
}
