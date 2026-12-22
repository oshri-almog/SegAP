-- Phones approved for a unit. Units are identified by what phones report, so any phone can claim one; the
-- server sends a unit's stored login, and reads and changes the unit, only through an approved phone: the first
-- phone that reached the unit (approved_by NULL), one an admin approved on the unit's page, a phone in the same
-- site as one of those, or a phone in the unit's site. Rows of removed phones count nowhere (services/nodes.ts
-- approvedSql, firstPhoneApproved).
CREATE TABLE node_trust (
  node_id     uuid NOT NULL REFERENCES nodes ON DELETE CASCADE,
  device_id   uuid NOT NULL REFERENCES devices ON DELETE CASCADE,
  approved_by uuid REFERENCES users ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (node_id, device_id)
);
CREATE INDEX node_trust_device ON node_trust (device_id);

-- the phone each unit is reached through now reached it first, as far as the server knows
INSERT INTO node_trust (node_id, device_id)
SELECT id, via_device_id FROM nodes WHERE via_device_id IS NOT NULL
ON CONFLICT DO NOTHING;

-- A login saved on a unit without applying it (apply=0): the unit runs it after its next restart. The server
-- keeps using the current one, and switches (and tells the phone of a USB board) when the unit refuses that.
ALTER TABLE nodes ADD COLUMN pending_credentials_enc text;
