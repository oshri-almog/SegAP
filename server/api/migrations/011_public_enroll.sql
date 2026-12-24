-- P5b: public enrollment through Tailscale Funnel (off by default; who changed it last and when), router enrollment
-- codes, and the single-use Tailscale key a router without Tailscale got in its enrollment answer.
ALTER TABLE tailscale_settings
  ADD COLUMN IF NOT EXISTS funnel_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS funnel_changed_at timestamptz,
  ADD COLUMN IF NOT EXISTS funnel_changed_by uuid REFERENCES users ON DELETE SET NULL;

-- 'router': the only codes the public endpoint takes and the only ones that give a key to join the tailnet (valid
-- 1 h by default, at most 24 h). Every existing code is a 'device' code.
ALTER TABLE enrollments
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'device' CHECK (kind IN ('device', 'router'));

-- Only the key's ID, never the key. Revoked at the router's first connection over the tailnet, by
-- ts_enroll_key_until (at most 1 h after it was made) or when the device is removed; a revocation the Tailscale API
-- refused is tried again at ts_enroll_key_next_at (also a claim while one runs), until Tailscale's own expiry
-- (ts_enroll_key_expires) has passed.
ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS ts_enroll_key_id text,
  ADD COLUMN IF NOT EXISTS ts_enroll_key_until timestamptz,
  ADD COLUMN IF NOT EXISTS ts_enroll_key_expires timestamptz,
  ADD COLUMN IF NOT EXISTS ts_enroll_key_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ts_enroll_key_next_at timestamptz;
CREATE INDEX IF NOT EXISTS devices_ts_enroll_key ON devices (ts_enroll_key_until) WHERE ts_enroll_key_id IS NOT NULL;
