-- Automatic firmware updates of ESP32 devices by this server (esp32.update.auto "server", services/autoupdate.ts). Only adds:
-- the server before this migration runs on the changed database. To go back: start the old server. To take it out of the
-- database too:
--   DROP TABLE device_auto_updates; DELETE FROM schema_migrations WHERE name = '024_auto_updates.sql';

-- One row per device the job has looked at. checked_at, note: its last look and what it found ("0.3.1-1 waits for the window
-- 02:00-05:00 (UTC)"). tried_at .. message: its last automatic upgrade and how it ended (started: not known yet). rolled_back:
-- the versions that went back on the device after an automatic upgrade; the job never installs them by itself again.
CREATE TABLE IF NOT EXISTS device_auto_updates (
  device_id    uuid PRIMARY KEY REFERENCES devices ON DELETE CASCADE,
  checked_at   timestamptz,
  note         text,
  tried_at     timestamptz,
  version      text,
  from_version text,
  outcome      text CHECK (outcome IN ('started', 'ok', 'rolled-back', 'failed', 'refused', 'unknown')),
  message      text,
  rolled_back  text[] NOT NULL DEFAULT '{}'
);
