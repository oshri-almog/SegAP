-- The fleet-wide access policy (ACCESS-POLICY.md; services/policy.ts; API.md "Access policy"): every saved
-- revision of the policy, what was applied and the tailnet block written, and each SegAP device's share.
--
-- access_policy_revisions: a policy as an admin saved it (the current one is the newest row).
CREATE TABLE IF NOT EXISTS access_policy_revisions (
  id          bigserial PRIMARY KEY,
  policy      jsonb NOT NULL,
  comment     text,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- access_policy_state (one row): the revision applied last and when; the tailnet block as written last (its text,
-- the policy file's ETag after the write, the revision) and the block it replaced (for a rollback), and the last
-- tailnet error.
CREATE TABLE IF NOT EXISTS access_policy_state (
  id                  smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  applied_rev         bigint REFERENCES access_policy_revisions(id) ON DELETE SET NULL,
  applied_at          timestamptz,
  applied_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  tailnet_block       text,
  tailnet_prev_block  text,
  tailnet_etag        text,
  tailnet_rev         bigint,
  tailnet_written_at  timestamptz,
  tailnet_error       text,
  -- the block can be put back once after a write (a rollback is undone by applying again)
  tailnet_can_rollback boolean NOT NULL DEFAULT false
);
INSERT INTO access_policy_state (id) VALUES (1) ON CONFLICT DO NOTHING;

-- device_acl: each SegAP device's share of the applied policy (share null: the policy has nothing for it), the
-- share's rev pushed to it and when (pushed_rev differs from the share's while it waits: offline, or refused), the
-- last push error. What the device reported is its telemetry's `acl` (devices.last_tel).
CREATE TABLE IF NOT EXISTS device_acl (
  device_id   uuid PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  share       jsonb,
  share_rev   text,
  pushed_rev  text,
  pushed_at   timestamptz,
  push_error  text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
