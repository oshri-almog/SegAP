-- P5: SegAP routers (segapd on OpenWrt) next to phones. A device's platform (set at enrollment only: a hello never
-- changes it), OS and CPU architecture (at enrollment and every hello), automatic login of its per-network Tailscale
-- nodes (off for every existing device and for phones; enrollment turns it on for routers; networks an admin logged
-- out are left alone until one is logged in again), and the tag of the login keys the server creates for those nodes
-- (NULL: the default, see TsNodeKeys).
ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS platform text NOT NULL DEFAULT 'android' CHECK (platform IN ('android', 'openwrt')),
  ADD COLUMN IF NOT EXISTS os text,
  ADD COLUMN IF NOT EXISTS arch text,
  ADD COLUMN IF NOT EXISTS ts_auto_login boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ts_login_paused text[] NOT NULL DEFAULT '{}';

ALTER TABLE tailscale_settings ADD COLUMN IF NOT EXISTS node_tag text;
