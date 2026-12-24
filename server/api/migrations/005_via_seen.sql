-- When the phone a unit is reached through (via_device_id) last reported it: the board on its USB, the unit in
-- its network's list, or a status polled through it. A phone keeps a unit's route against other phones only
-- while it still reaches the unit (services/nodes.ts keepsRouteSql).
ALTER TABLE nodes ADD COLUMN via_seen_at timestamptz;
UPDATE nodes SET via_seen_at = last_seen_at WHERE via_device_id IS NOT NULL;
