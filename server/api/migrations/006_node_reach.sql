-- Which phones reach each unit: when each phone last reported it (the board on its USB, the unit in its
-- network's list, or a status polled through it), whether or not that report gave it the unit's route. While a
-- phone approved for a unit is online and reached it within 3 minutes, a phone that is not approved takes no
-- route to the unit, whichever phone holds the route (services/nodes.ts routeRefusedSql).
CREATE TABLE node_reach (
  node_id   uuid NOT NULL REFERENCES nodes ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES devices ON DELETE CASCADE,
  seen_at   timestamptz NOT NULL,
  PRIMARY KEY (node_id, device_id)
);
CREATE INDEX node_reach_device ON node_reach (device_id);

-- the phone each unit is reached through now reached it when it last reported it
INSERT INTO node_reach (node_id, device_id, seen_at)
SELECT id, via_device_id, via_seen_at FROM nodes WHERE via_device_id IS NOT NULL AND via_seen_at IS NOT NULL
ON CONFLICT DO NOTHING;
