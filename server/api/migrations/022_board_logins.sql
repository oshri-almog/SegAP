-- Logins of HaLow boards for the devices they are plugged into (services/boardLogins.ts). Only adds: the server before
-- this migration runs on the changed database. To go back: start the old server. To take it out of the database too:
--   DROP TABLE node_login_holders; ALTER TABLE devices DROP COLUMN board_logins;
--   DELETE FROM schema_migrations WHERE name = '022_board_logins.sql';
-- (021 is the Linux users' migration of the Raspberry Pi branches.)

-- "Gets the logins of HaLow boards": an admin marked the device. It then gets the login of each paired unit that proves
-- through it, with a signed answer, that the device reaches it.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS board_logins boolean NOT NULL DEFAULT false;

-- Who was given which unit's login. A removed device keeps its row in devices (deleted_at), so its rows stay too.
-- how: an admin's click; the mark; the admin's approval of the device for the unit; a new login the server set while the
-- unit was on the device's USB ("prepared"); the server's own calls to the unit, which went through the device with the
-- login ("used"). renewed_at: the unit has had a new login since, so the device's is worthless.
CREATE TABLE IF NOT EXISTS node_login_holders (
  node_id    uuid NOT NULL REFERENCES nodes ON DELETE CASCADE,
  device_id  uuid NOT NULL REFERENCES devices ON DELETE CASCADE,
  given_at   timestamptz NOT NULL DEFAULT now(),
  how        text NOT NULL CHECK (how IN ('click', 'marked', 'approved', 'prepared', 'used')),
  renewed_at timestamptz,
  PRIMARY KEY (node_id, device_id)
);
CREATE INDEX IF NOT EXISTS node_login_holders_device ON node_login_holders (device_id);
