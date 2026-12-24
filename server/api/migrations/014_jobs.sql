-- Jobs (signed management, Phase 2; services/jobs.ts): changes to several HaLowRouter units at once, run by the server
-- step by step and persisted so that they survive its restart: network changes (an AP and its stations), templates in
-- waves, new random passwords (rotation) and firmware rollouts. Saved templates. Routing through a unit's tunnel.

-- A job. state: running, then done, failed or cancelled; phase: where it is (shared/src/jobs.ts JOB_PHASES). params:
-- the request as stored, never a secret (a generated password is "generated"). secrets_enc: a network job's new HaLow
-- password, encrypted like node secrets, only until it is applied. settled: a failed or cancelled job knows every
-- unit's outcome (it follows them until then). arm: the confirms an agent holds for the job (S17), by id.
CREATE TABLE IF NOT EXISTS node_jobs (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('network', 'template', 'rotate', 'firmware')),
  state        text NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'done', 'failed', 'cancelled')),
  phase        text NOT NULL DEFAULT 'checking',
  title        text NOT NULL,
  params       jsonb NOT NULL DEFAULT '{}'::jsonb,
  secrets_enc  text,
  acknowledge  text[] NOT NULL DEFAULT '{}',
  user_id      uuid REFERENCES users ON DELETE SET NULL,
  ap_id        uuid REFERENCES nodes ON DELETE SET NULL,
  template_id  uuid,
  version      text,
  wave_size    int,
  wave         int,
  message      text,
  settled      boolean NOT NULL DEFAULT false,
  arm          jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE INDEX IF NOT EXISTS node_jobs_open ON node_jobs (id) WHERE NOT settled;
CREATE INDEX IF NOT EXISTS node_jobs_created ON node_jobs (created_at DESC);

-- One unit's step in a job. role: ap, station or unit; lane: a firmware rollout's lane (the AP's node id); wave: the
-- wave (network: 0 stations, 1 the AP; firmware: the place in its lane); seq: the order within it. state: shared
-- JOB_UNIT_STATES. unit_rev: the unit's own id of its new configuration; pending_id: its change waiting for a confirm.
-- data: what the step needs to remember (firmware: the version before, the stations an AP had; never a secret).
CREATE TABLE IF NOT EXISTS node_job_units (
  job_id       bigint NOT NULL REFERENCES node_jobs ON DELETE CASCADE,
  node_id      uuid NOT NULL REFERENCES nodes ON DELETE CASCADE,
  role         text NOT NULL DEFAULT 'unit' CHECK (role IN ('ap', 'station', 'unit')),
  lane         text,
  wave         int NOT NULL DEFAULT 0,
  seq          int NOT NULL DEFAULT 0,
  state        text NOT NULL DEFAULT 'waiting',
  paths        text[] NOT NULL DEFAULT '{}',
  confirm_s    int,
  unit_rev     text,
  pending_id   bigint REFERENCES node_config_pending ON DELETE SET NULL,
  deadline     timestamptz,
  message      text,
  data         jsonb NOT NULL DEFAULT '{}'::jsonb,
  verified_at  timestamptz,
  started_at   timestamptz,
  finished_at  timestamptz,
  PRIMARY KEY (job_id, node_id)
);
CREATE INDEX IF NOT EXISTS node_job_units_node ON node_job_units (node_id);

-- What happened in a job, for its page (the audit log has every step too).
CREATE TABLE IF NOT EXISTS node_job_events (
  id       bigserial PRIMARY KEY,
  job_id   bigint NOT NULL REFERENCES node_jobs ON DELETE CASCADE,
  node_id  uuid REFERENCES nodes ON DELETE SET NULL,
  at       timestamptz NOT NULL DEFAULT now(),
  level    text NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warn', 'error')),
  message  text NOT NULL
);
CREATE INDEX IF NOT EXISTS node_job_events_job ON node_job_events (job_id, id);

-- A change made by a job: job_id; job_hold: the job decides its confirm (the confirmer only leaves it alone). A job
-- that stops releases its changes (job_hold false, auto_confirm false): the confirmer then records how each ended.
ALTER TABLE node_config_pending
  ADD COLUMN IF NOT EXISTS job_id bigint REFERENCES node_jobs ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS job_hold boolean NOT NULL DEFAULT false;

-- Saved partial configurations (key paths); secrets in them (wifi.sta_pass, lora.link.key) encrypted like node secrets.
CREATE TABLE IF NOT EXISTS node_templates (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL UNIQUE,
  description  text,
  config       jsonb NOT NULL,
  paths        text[] NOT NULL DEFAULT '{}',
  user_id      uuid REFERENCES users ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE node_jobs DROP CONSTRAINT IF EXISTS node_jobs_template_fk;
ALTER TABLE node_jobs ADD CONSTRAINT node_jobs_template_fk FOREIGN KEY (template_id) REFERENCES node_templates ON DELETE SET NULL;

-- Routing through a tunnel (HaLowRouter caps.mgmt.tunnel, services/routing.ts): relay_node_id is the via unit the
-- server reached the unit through last (null: directly), relay_at when; uplink_gw is the unit's own uplink gateway as
-- its clients sharing entry says (`gw`): a station's via unit opens a tunnel to it to manage the unit above it.
ALTER TABLE nodes
  ADD COLUMN IF NOT EXISTS relay_node_id uuid REFERENCES nodes ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS relay_at timestamptz,
  ADD COLUMN IF NOT EXISTS uplink_gw text;
