-- Public enrollment (Tailscale Funnel) in three modes: 'off', 'on' (always), 'auto' (published only while an open
-- router enrollment code exists: not used, not expired). The default is 'auto'; the earlier on/off setting becomes
-- 'on' (it was on) or 'auto' (it was off).
-- funnel_auto_*: in 'auto', the open router code that keeps it open now (the one that expires last), so the server can
-- say which code opened it and why it closed (that code used, expired or deleted), also across restarts.
ALTER TABLE tailscale_settings
  ADD COLUMN IF NOT EXISTS funnel_mode text NOT NULL DEFAULT 'auto' CHECK (funnel_mode IN ('off', 'on', 'auto')),
  ADD COLUMN IF NOT EXISTS funnel_auto_code uuid,
  ADD COLUMN IF NOT EXISTS funnel_auto_name text,
  ADD COLUMN IF NOT EXISTS funnel_auto_until timestamptz;

UPDATE tailscale_settings SET funnel_mode = CASE WHEN funnel_enabled THEN 'on' ELSE 'auto' END;

ALTER TABLE tailscale_settings DROP COLUMN IF EXISTS funnel_enabled;

CREATE INDEX IF NOT EXISTS enrollments_open_router ON enrollments (expires_at) WHERE kind = 'router' AND used_at IS NULL;
