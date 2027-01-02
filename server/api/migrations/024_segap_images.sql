-- SegAP on ESP32-P4 0.4: the firmware files this server keeps for its devices and their radios (services/updates.ts, API.md "Firmware for
-- ESP32 devices"). A table of its own: firmware_images is HaLowRouter's, whose boards and versions follow other rules. To go back: start the
-- old server. To take it out of the database too:
--   DROP TABLE segap_images; ALTER TABLE devices DROP COLUMN update_default_waits;
--   DELETE FROM settings WHERE key = 'segap-updates'; DELETE FROM schema_migrations WHERE name = '024_segap_images.sql';
--
-- kind device: a board's firmware (board "osptek-p4c5-rev1", project: CMake's name of it); radio: a file for the radio chip (chip, build;
-- version is ESP-Hosted's). test: a test version, which a device takes by itself only when its settings say so. data as in migration 015.
CREATE TABLE IF NOT EXISTS segap_images (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('device', 'radio')),
  filename    text NOT NULL,
  version     text NOT NULL,
  board       text,
  project     text,
  chip        text,
  build       int,
  test        boolean NOT NULL DEFAULT false,
  size        int NOT NULL CHECK (size > 0 AND size <= 8388608),
  sha256      text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  notes       text,
  source      text NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'github')),
  source_url  text,
  data        bytea NOT NULL,
  user_id     uuid REFERENCES users ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (octet_length(data) = size),
  CHECK (CASE kind WHEN 'device' THEN board IS NOT NULL AND project IS NOT NULL ELSE chip IS NOT NULL AND build IS NOT NULL END)
);
ALTER TABLE segap_images ALTER COLUMN data SET STORAGE EXTERNAL;
CREATE UNIQUE INDEX IF NOT EXISTS segap_images_sha256 ON segap_images (sha256);

-- The fleet's default for automatic updates still has to be written into this device's configuration: from its enrollment, or an admin's
-- "Write it to every device", until it is connected with firmware that knows the setting.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS update_default_waits boolean NOT NULL DEFAULT false;
