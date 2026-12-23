-- Signed management of HaLowRouter units (firmware 1.9, the HaLowRouter repository's docs/MGMT.md): a key per unit,
-- what the unit says it can do, its management state, changes waiting to be confirmed, and which approvals an admin
-- made (pairing goes only through those).

-- caps:          sys.caps from the unit's own status (caps.mgmt: signed management), as last read
-- mgmt:          the unit's management state as last read (services/mgmt.ts MgmtState): GET /api/mgmt (api, paired,
--                kid, boot, parent_pair) and /api/status (sys.mgmt, sys.config_pending, sys.default_pass), with when
-- mgmt_hint:     the clients sharing's `mg` for the unit (0 not capable, 1 capable, 2 paired): a hint only, unauthenticated
-- mgmt_key_enc:  the management key (32 bytes, hex), encrypted at rest like the other node secrets; never selected into
--                anything returned, logged or audited
-- mgmt_kid:      its key id (MGMT.md §2), mgmt_paired_at / mgmt_paired_via: when and through which phone it was paired
-- unit_rev:      the unit's own id of the saved configuration (GET /api/config `rev`), for if_rev and confirm
-- restart_pending: the unit holds a saved change it applies at its next restart (since restart_pending_at): cleared
--                once a status shows the unit restarted after that
-- ip_candidate*: a new address a clients list gave a paired unit; it becomes `ip` only once a signed GET /api/mgmt from
--                it proves the unit answers there (services/mgmt.ts verifyCandidates)
ALTER TABLE nodes
  ADD COLUMN IF NOT EXISTS caps jsonb,
  ADD COLUMN IF NOT EXISTS mgmt jsonb,
  ADD COLUMN IF NOT EXISTS mgmt_hint smallint,
  ADD COLUMN IF NOT EXISTS mgmt_key_enc text,
  ADD COLUMN IF NOT EXISTS mgmt_kid text,
  ADD COLUMN IF NOT EXISTS mgmt_paired_at timestamptz,
  ADD COLUMN IF NOT EXISTS mgmt_paired_via uuid REFERENCES devices ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS unit_rev text,
  ADD COLUMN IF NOT EXISTS restart_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS restart_pending_at timestamptz,
  ADD COLUMN IF NOT EXISTS ip_candidate text,
  ADD COLUMN IF NOT EXISTS ip_candidate_via uuid REFERENCES devices ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS ip_candidate_at timestamptz;

-- Who approved a phone for a unit: 'first' (the first phone that reached it, services/nodes.ts firstPhoneApproved) or
-- 'admin' (an admin on the unit's page). Pairing a unit (POST /nodes/:id/pair) goes only through a phone an admin
-- approved: an actively malicious first phone could sit in the middle of the key exchange.
ALTER TABLE node_trust ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'first' CHECK (source IN ('first', 'admin'));
UPDATE node_trust SET source = 'admin' WHERE approved_by IS NOT NULL;

-- A change applied with a revert timer (commit-confirm, MGMT.md §8) or a firmware install waiting for its verify
-- (§9), until it is confirmed, reverted, or given up. At most one open (finished_at NULL) per unit. The confirmer
-- (services/confirmer.ts) moves it: applied -> rebooting (when the change restarts the unit) -> verifying -> confirmed;
-- reverted when the unit went back to the previous configuration or image; failed when the unit was not heard from
-- in time to tell; cancelled when an operator reverted it.
CREATE TABLE IF NOT EXISTS node_config_pending (
  id               bigserial PRIMARY KEY,
  node_id          uuid NOT NULL REFERENCES nodes ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('config', 'firmware')),
  state            text NOT NULL CHECK (state IN ('applied', 'rebooting', 'verifying', 'confirmed', 'reverted', 'failed', 'cancelled')),
  auto_confirm     boolean NOT NULL DEFAULT true,
  user_id          uuid REFERENCES users ON DELETE SET NULL,
  confirm_s        int NOT NULL,
  reboot           boolean NOT NULL DEFAULT false,
  unit_rev         text,
  prev_unit_rev    text,
  revision_id      bigint REFERENCES node_configs ON DELETE SET NULL,
  prev_revision_id bigint REFERENCES node_configs ON DELETE SET NULL,
  fw_version       text,
  fw_before        text,
  boot_before      text,
  boot_seen        text,
  reboots          int NOT NULL DEFAULT 0,
  paths            text[] NOT NULL DEFAULT '{}',
  deadline         timestamptz NOT NULL,
  verified_at      timestamptz,
  message          text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS node_config_pending_open ON node_config_pending (node_id) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS node_config_pending_node ON node_config_pending (node_id, id DESC);

-- a stored revision may carry the unit's own rev of that content (GET /api/config `rev`)
ALTER TABLE node_configs ADD COLUMN IF NOT EXISTS unit_rev text;
