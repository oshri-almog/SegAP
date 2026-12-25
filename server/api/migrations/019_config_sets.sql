-- Config sets (CONFIG-SETS.md; services/configsets.ts): named sets of profiles, networks, client controls, schedules,
-- defaults and HaLow unit defaults that devices and units follow. One set is the default; a site may name a set; a
-- device or unit follows its site's (inherit), a named one (set) or none. `doc` keeps its secrets encrypted
-- ({"$enc": "…"}: network passwords, halow.config's secrets), as every revision does. The Default set sets nothing,
-- so deploying this changes no device.
CREATE TABLE IF NOT EXISTS config_sets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  description  text NOT NULL DEFAULT '',
  is_default   boolean NOT NULL DEFAULT false,
  rev          integer NOT NULL DEFAULT 1,
  doc          jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS config_sets_name ON config_sets (lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS config_sets_one_default ON config_sets (is_default) WHERE is_default;

CREATE TABLE IF NOT EXISTS config_set_revisions (
  set_id      uuid NOT NULL REFERENCES config_sets(id) ON DELETE CASCADE,
  rev         integer NOT NULL,
  name        text NOT NULL,
  doc         jsonb NOT NULL,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  comment     text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (set_id, rev)
);

ALTER TABLE sites ADD COLUMN IF NOT EXISTS config_set_id uuid REFERENCES config_sets(id) ON DELETE SET NULL;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS config_set_mode text NOT NULL DEFAULT 'inherit' CHECK (config_set_mode IN ('inherit', 'set', 'none'));
ALTER TABLE devices ADD COLUMN IF NOT EXISTS config_set_id uuid REFERENCES config_sets(id) ON DELETE SET NULL;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS config_set_mode text NOT NULL DEFAULT 'inherit' CHECK (config_set_mode IN ('inherit', 'set', 'none'));
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS config_set_id uuid REFERENCES config_sets(id) ON DELETE SET NULL;

-- A device's sync with its set. managed: what the server put there last time ({profiles, networks, blocked, fixed});
-- desired_hash: the configuration the merge last wanted (canonical JSON hash); failed_hash: a result the device
-- refused (or that had a problem), not retried by itself (CONFIG-SETS.md 1.4).
CREATE TABLE IF NOT EXISTS device_set_state (
  device_id     uuid PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  set_id        uuid REFERENCES config_sets(id) ON DELETE SET NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('in-sync', 'pending', 'syncing', 'drift', 'failed', 'none')),
  message       text,
  problems      text[] NOT NULL DEFAULT '{}',
  managed       jsonb NOT NULL DEFAULT '{"profiles":[],"networks":[],"blocked":[],"fixed":[]}'::jsonb,
  applied_rev   integer,
  desired_hash  text,
  failed_hash   text,
  synced_at     timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- A HaLow unit's sync with its set's HaLow defaults. job_id: the job changing it now (or that last did).
CREATE TABLE IF NOT EXISTS node_set_state (
  node_id       uuid PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  set_id        uuid REFERENCES config_sets(id) ON DELETE SET NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('in-sync', 'pending', 'syncing', 'drift', 'failed', 'none')),
  message       text,
  paths         text[] NOT NULL DEFAULT '{}',
  job_id        bigint REFERENCES node_jobs(id) ON DELETE SET NULL,
  applied_rev   integer,
  desired_hash  text,
  failed_hash   text,
  synced_at     timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Schedules (CONFIG-SETS.md 3): each schedule's window state and its last edge; each device's last edge applied
-- (result: done, waiting while it was offline, skipped: …, failed: …; prev_profile: the profile it used when a
-- profile schedule's window opened, used again when it closes and the set names no profile).
CREATE TABLE IF NOT EXISTS schedule_state (
  set_id       uuid NOT NULL REFERENCES config_sets(id) ON DELETE CASCADE,
  schedule_id  text NOT NULL,
  open         boolean NOT NULL,
  edge_at      timestamptz NOT NULL DEFAULT now(),
  reached      integer NOT NULL DEFAULT 0,
  PRIMARY KEY (set_id, schedule_id)
);

CREATE TABLE IF NOT EXISTS device_schedule_state (
  device_id    uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  set_id       uuid NOT NULL REFERENCES config_sets(id) ON DELETE CASCADE,
  schedule_id  text NOT NULL,
  edge_at      timestamptz NOT NULL,
  result       text,
  prev_profile text,
  applied_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, set_id, schedule_id)
);

INSERT INTO config_sets (name, description, is_default, doc)
SELECT 'Default', 'Every device and HaLow unit follows this set unless its site or itself names another.', true,
  '{"profiles":[],"activeProfile":null,"networks":[],"clients":{"blocked":[],"fixed":[]},"defaults":{},"schedules":[],"halow":{"config":{}}}'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM config_sets WHERE is_default);
INSERT INTO config_set_revisions (set_id, rev, name, doc, comment)
SELECT id, 1, name, doc, 'created by the migration' FROM config_sets WHERE is_default
ON CONFLICT DO NOTHING;
