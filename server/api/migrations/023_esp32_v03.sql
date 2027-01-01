-- SegAP on ESP32-P4 0.3: where a position is from. Only widens: the server before this migration runs on the changed
-- database and shows a word it doesn't know as it is. To go back: start the old server. To take it out of the database too:
--   UPDATE nodes SET position_source = 'phone' WHERE position_source IN ('host-fixed', 'shared');
--   ALTER TABLE nodes DROP CONSTRAINT nodes_position_source_check, DROP COLUMN position_from,
--     ADD CONSTRAINT nodes_position_source_check CHECK (position_source IN ('gps', 'phone', 'fixed'));
--   ALTER TABLE devices DROP COLUMN location_source, DROP COLUMN location_from;
--   DELETE FROM schema_migrations WHERE name = '023_esp32_v03.sql';
-- (022 is the logins of HaLow boards; 021 the Linux users' migration of the Raspberry Pi branches.)

-- A unit's position: host-fixed = the typed-in place of the device it is plugged into ("phone": that device's live
-- position); shared = its own receiver's, as another unit's or device's clients list passes it on.
DO $$ DECLARE c text; BEGIN      -- the constraint's name is the database's own: look it up
  FOR c IN SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid = 'nodes'::regclass AND pg_get_constraintdef(oid) LIKE '%position_source%'
    LOOP EXECUTE format('ALTER TABLE nodes DROP CONSTRAINT %I', c); END LOOP;
END $$;
ALTER TABLE nodes ADD CONSTRAINT nodes_position_source_check CHECK (position_source IN ('gps', 'phone', 'fixed', 'host-fixed', 'shared'));
-- The id of the device (phone, host-fixed) or of the unit or device (shared) it has the position of.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS position_from text;

-- A device's position: "gps" its own receiver, "board" a HaLow board's on its USB (location_from: its serial), "fixed" a
-- typed place; null on phones.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS location_source text, ADD COLUMN IF NOT EXISTS location_from text;

-- 022 as some server ran it before its release had no "used" (the server's own calls to a unit went through the device):
-- each of these calls would fail there. The old server runs with the wider check.
ALTER TABLE node_login_holders DROP CONSTRAINT IF EXISTS node_login_holders_how_check;
ALTER TABLE node_login_holders ADD CONSTRAINT node_login_holders_how_check CHECK (how IN ('click', 'marked', 'approved', 'prepared', 'used'));
