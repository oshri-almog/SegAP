-- SegAP's Tailscale machines (NODE-NAMING.md): a device's own MAC (its hello's device.mac) for the machines' names,
-- and automatic login of network nodes for phones too (phones that run them with server keys announce
-- "tailscale-nodes"; the setting was off for phones because they had none).
ALTER TABLE devices ADD COLUMN IF NOT EXISTS mac text;
UPDATE devices SET ts_auto_login = true WHERE platform <> 'openwrt';
ALTER TABLE devices ALTER COLUMN ts_auto_login SET DEFAULT true;

-- Machines SegAP replaced itself (a phone's network node of a person's account, moved to a tagged node): removed
-- from the tailnet as soon as they are offline (NODE-NAMING.md "One kind of node").
CREATE TABLE IF NOT EXISTS tailscale_retired_machines (
  node_id     text PRIMARY KEY,
  name        text NOT NULL,
  device_id   uuid REFERENCES devices(id) ON DELETE SET NULL,
  retired_at  timestamptz NOT NULL DEFAULT now()
);
