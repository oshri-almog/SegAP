-- Opaque revision ids for the API. A phone's own rev (the app's SHA-256 of its config.json, passwords
-- included) is kept in `rev` for the protocol but never shown: the API shows `rev_id`, an HMAC of it under a
-- key derived from MGMT_SECRET_KEY. A node's rev is such an HMAC itself (rev_id = rev). The server fills
-- rev_id of older rows at startup (and replaces the plain SHA-256 revs of older node rows).
ALTER TABLE device_configs ADD COLUMN rev_id text;
ALTER TABLE node_configs ADD COLUMN rev_id text;
CREATE INDEX device_configs_rev ON device_configs (device_id, rev);
CREATE INDEX device_configs_rev_id ON device_configs (device_id, rev_id);
CREATE INDEX node_configs_rev_id ON node_configs (node_id, rev_id);
