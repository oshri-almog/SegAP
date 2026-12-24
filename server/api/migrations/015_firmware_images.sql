-- Firmware images on the server (Phase 3, services/images.ts; API.md "Firmware images"): HaLowRouter application images
-- an admin uploads (or imports from a HaLowRouter release on GitHub), installed on units as a signed upload through an
-- agent (HaLowRouter 1.10 caps.mgmt.ota, PROTOCOL.md "Firmware images from the server").
--
-- The image is kept in the database (data, at most 8 MiB): no volume of its own, and the backup (pg_dump) has it.
-- STORAGE EXTERNAL: kept out of line without compression (an image does not compress), so the 192 KiB pieces the server
-- hands an agent are read with substring() without reading the whole image.
-- board / halow / tagged: the image's board tag (HLRBOARD=…;HLRHALOW=…;), `rc32` and untagged for an image without one;
-- version: the firmware version (checked against the image's own `HaLowRouter/<version>` text); sha256: what a unit checks
-- before it switches images (one image per hash); source: 'upload' or 'github' (a release asset checked against the
-- release's SHA256SUMS.txt, source_url its address).
CREATE TABLE IF NOT EXISTS firmware_images (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  filename    text NOT NULL,
  version     text NOT NULL,
  board       text NOT NULL,
  halow       text,
  tagged      boolean NOT NULL DEFAULT true,
  size        int NOT NULL CHECK (size > 0 AND size <= 8388608),
  sha256      text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  notes       text,
  source      text NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'github')),
  source_url  text,
  data        bytea NOT NULL,
  user_id     uuid REFERENCES users ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (octet_length(data) = size)
);
ALTER TABLE firmware_images ALTER COLUMN data SET STORAGE EXTERNAL;
CREATE UNIQUE INDEX IF NOT EXISTS firmware_images_sha256 ON firmware_images (sha256);
CREATE INDEX IF NOT EXISTS firmware_images_created ON firmware_images (created_at DESC);
