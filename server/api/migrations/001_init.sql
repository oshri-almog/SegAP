-- SegAP management server: base schema (users, devices, nodes, configs, audit) and the sample hypertables.
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TYPE user_role AS ENUM ('viewer', 'operator', 'admin');

CREATE TABLE users (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username            text NOT NULL,
  display_name        text NOT NULL,
  password_hash       text NOT NULL,
  role                user_role NOT NULL,
  disabled            boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  last_login_at       timestamptz,
  password_changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_username_lower ON users (lower(username));

CREATE TABLE sessions (
  id_hash      bytea PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  ip           text,
  user_agent   text
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE sites (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  notes      text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE devices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  site_id       uuid REFERENCES sites ON DELETE SET NULL,
  token_hash    bytea UNIQUE,
  enrolled_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  notes         text NOT NULL DEFAULT '',
  app_version   text,
  app_code      integer,
  model         text,
  android       text,
  root          boolean,
  caps          text[] NOT NULL DEFAULT '{}',
  online        boolean NOT NULL DEFAULT false,
  connected_at  timestamptz,
  last_seen_at  timestamptz,
  config_rev    text,
  last_tel      jsonb,
  last_tel_at   timestamptz,
  last_seq      bigint,
  location      geography(Point, 4326),
  location_acc  real,
  location_at   timestamptz
);

CREATE TABLE enrollments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash   bytea NOT NULL UNIQUE,
  name        text,
  site_id     uuid REFERENCES sites ON DELETE SET NULL,
  created_by  uuid REFERENCES users ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  device_id   uuid REFERENCES devices ON DELETE SET NULL
);

-- Revisions of a phone's SegAP config. `rev` is the app's own hash (it may repeat after a rollback).
CREATE TABLE device_configs (
  id          bigserial PRIMARY KEY,
  device_id   uuid NOT NULL REFERENCES devices ON DELETE CASCADE,
  rev         text NOT NULL,
  config      jsonb NOT NULL,              -- secrets encrypted ({"$enc": "…"})
  source      text NOT NULL CHECK (source IN ('device', 'server')),
  user_id     uuid REFERENCES users ON DELETE SET NULL,
  comment     text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_configs_device ON device_configs (device_id, id DESC);

CREATE TABLE nodes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hostname        text NOT NULL,
  name            text,                    -- a name set in the UI (null: the hostname)
  factory_mac     text UNIQUE,
  halow_mac       text,
  site_id         uuid REFERENCES sites ON DELETE SET NULL,
  board           text,
  backend         text,
  fw              text,
  halow_mode      text,
  ip              text,
  parent_id       uuid REFERENCES nodes ON DELETE SET NULL,
  via_device_id   uuid REFERENCES devices ON DELETE SET NULL,
  via_serial      text,                    -- set while the node is an RC32 on that phone's USB
  manageable      boolean NOT NULL DEFAULT false,
  first_seen_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_status     jsonb,
  last_status_at  timestamptz,
  link            jsonb,                   -- latest link to its parent {kind, upRssi, apRssi, rttMs, loss, at}
  battery_pct     real,
  battery_v       real,
  temp_c          real,
  position        geography(Point, 4326),
  position_source text CHECK (position_source IN ('gps', 'phone', 'fixed')),
  position_at     timestamptz,
  fixed_position  geography(Point, 4326),
  credentials_enc text,                    -- {"user","pass"} encrypted; null: admin / admin
  config_rev      text
);
CREATE INDEX nodes_hostname ON nodes (lower(hostname));
CREATE INDEX nodes_halow_mac ON nodes (halow_mac);

CREATE TABLE node_configs (
  id          bigserial PRIMARY KEY,
  node_id     uuid NOT NULL REFERENCES nodes ON DELETE CASCADE,
  rev         text NOT NULL,               -- SHA-256 of the canonical config JSON (secrets in clear)
  config      jsonb NOT NULL,              -- secrets encrypted
  source      text NOT NULL CHECK (source IN ('node', 'server')),
  user_id     uuid REFERENCES users ON DELETE SET NULL,
  comment     text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX node_configs_node ON node_configs (node_id, id DESC);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  user_id     uuid REFERENCES users ON DELETE SET NULL,
  action      text NOT NULL,
  target_type text,
  target_id   text,
  summary     text NOT NULL DEFAULT '',
  details     jsonb,
  ip          text
);
CREATE INDEX audit_log_target ON audit_log (target_type, target_id, id DESC);
CREATE INDEX audit_log_user ON audit_log (user_id, id DESC);

CREATE TABLE settings (
  key   text PRIMARY KEY,
  value jsonb NOT NULL
);

-- ------------------------------------------------------------------ samples (hypertables)

CREATE TABLE phone_samples (
  time          timestamptz NOT NULL,
  device_id     uuid NOT NULL,
  engine_state  text,
  clients       integer,
  rx_bps        real,
  tx_bps        real,
  battery_pct   real,
  battery_temp  real,
  charging      boolean,
  location      geography(Point, 4326)
);
SELECT create_hypertable('phone_samples', by_range('time', INTERVAL '1 day'));
CREATE INDEX phone_samples_device ON phone_samples (device_id, time DESC);

CREATE TABLE client_samples (
  time        timestamptz NOT NULL,
  device_id   uuid NOT NULL,
  mac         text NOT NULL,
  group_id    text,
  rssi        smallint,
  down_kbps   real,
  up_kbps     real,
  rx_bytes    bigint,
  tx_bytes    bigint
);
SELECT create_hypertable('client_samples', by_range('time', INTERVAL '1 day'));
CREATE INDEX client_samples_device_mac ON client_samples (device_id, mac, time DESC);

CREATE TABLE node_samples (
  time          timestamptz NOT NULL,
  node_id       uuid NOT NULL,
  uptime_s      bigint,
  heap_kb       real,
  temp_c        real,
  battery_pct   real,
  battery_v     real,
  halow_clients integer,
  gps_fix       boolean,
  sats          smallint,
  hdop          real,
  location      geography(Point, 4326)
);
SELECT create_hypertable('node_samples', by_range('time', INTERVAL '1 day'));
CREATE INDEX node_samples_node ON node_samples (node_id, time DESC);

-- One row per link per sample: a unit's link to its parent (child_id set) or an end device's link to its
-- unit (child_id null, child_mac set). `location`: the child's position at that time, when known.
CREATE TABLE link_samples (
  time        timestamptz NOT NULL,
  child_id    uuid,
  child_mac   text,
  parent_id   uuid,
  kind        text NOT NULL,               -- halow, mesh, wifi, eth, usb
  up_rssi     smallint,                    -- signal as the child hears its AP
  ap_rssi     smallint,                    -- signal as the AP hears the child
  rtt_ms      real,
  loss        real,
  channel     integer,
  bssid       text,
  location    geography(Point, 4326)
);
SELECT create_hypertable('link_samples', by_range('time', INTERVAL '1 day'));
CREATE INDEX link_samples_child ON link_samples (child_id, time DESC);
CREATE INDEX link_samples_parent ON link_samples (parent_id, time DESC);
CREATE INDEX link_samples_child_mac ON link_samples (child_mac, time DESC);

CREATE TABLE scan_samples (
  time      timestamptz NOT NULL,
  node_id   uuid NOT NULL,
  bssid     text NOT NULL,
  ssid      text,
  rssi      smallint,
  channel   integer,
  bw_mhz    real,
  freq_khz  integer,
  location  geography(Point, 4326)
);
SELECT create_hypertable('scan_samples', by_range('time', INTERVAL '1 day'));
CREATE INDEX scan_samples_node ON scan_samples (node_id, time DESC);
CREATE INDEX scan_samples_bssid ON scan_samples (bssid, time DESC);

-- Compression of older chunks (segment by the entity the queries filter on).
ALTER TABLE phone_samples  SET (timescaledb.compress, timescaledb.compress_segmentby = 'device_id');
ALTER TABLE client_samples SET (timescaledb.compress, timescaledb.compress_segmentby = 'device_id, mac');
ALTER TABLE node_samples   SET (timescaledb.compress, timescaledb.compress_segmentby = 'node_id');
ALTER TABLE link_samples   SET (timescaledb.compress, timescaledb.compress_segmentby = 'child_id, child_mac');
ALTER TABLE scan_samples   SET (timescaledb.compress, timescaledb.compress_segmentby = 'node_id');
SELECT add_compression_policy('phone_samples',  INTERVAL '2 days');
SELECT add_compression_policy('client_samples', INTERVAL '2 days');
SELECT add_compression_policy('node_samples',   INTERVAL '2 days');
SELECT add_compression_policy('link_samples',   INTERVAL '2 days');
SELECT add_compression_policy('scan_samples',   INTERVAL '2 days');
