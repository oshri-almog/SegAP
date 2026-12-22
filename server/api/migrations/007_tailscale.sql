-- Tailscale: API access, a stored auth key and automatic re-login (one row), this server's machine, and each
-- phone's tailnet address and machine (from its agent connection). Secrets are encrypt()ed (crypto.ts).
CREATE TABLE tailscale_settings (
  id                    smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- Tailscale API access
  api_kind              text CHECK (api_kind IN ('oauth', 'token')),
  api_secret_enc        text,
  api_id                text,                      -- OAuth client ID, or the token's key ID
  api_scopes            text[] NOT NULL DEFAULT '{}',
  api_tags              text[] NOT NULL DEFAULT '{}',
  api_expires_at        timestamptz,               -- access tokens only
  api_saved_at          timestamptz,
  api_saved_by          uuid REFERENCES users ON DELETE SET NULL,
  api_last_ok_at        timestamptz,
  api_last_error        text,
  -- stored auth key
  authkey_enc           text,
  authkey_id            text,
  authkey_expires_at    timestamptz,
  authkey_caps          jsonb,                     -- {reusable, ephemeral, preauthorized, tags} read from the API
  authkey_saved_at      timestamptz,
  authkey_saved_by      uuid REFERENCES users ON DELETE SET NULL,
  authkey_used_at       timestamptz,
  authkey_result        text,
  authkey_failed        boolean NOT NULL DEFAULT false,
  -- automatic re-login
  auto_relogin          boolean NOT NULL DEFAULT true,
  reclaim_name          boolean NOT NULL DEFAULT true,
  relogin_paused        boolean NOT NULL DEFAULT false,
  relogin_paused_at     timestamptz,
  relogin_paused_reason text,
  relogin_last_at       timestamptz,
  relogin_last_result   text,
  relogin_failures      integer NOT NULL DEFAULT 0,
  login_started_at      timestamptz,               -- a key login this server started (self-approval allowed 60 min)
  login_started_method  text,
  approve_attempts      integer NOT NULL DEFAULT 0,
  approve_last_at       timestamptz,
  -- this server's machine (while Running)
  own_node_id           text,                      -- LocalAPI Self.ID (= API nodeId)
  own_name              text,                      -- the machine name to keep (first DNS label)
  own_tags              text[] NOT NULL DEFAULT '{}',
  own_key_expiry        timestamptz,
  own_key_expiry_disabled boolean,
  own_seen_at           timestamptz,
  -- the previous machine after a re-login as a new one, until it is removed and its name taken back
  prev_node_id          text,
  prev_name             text,
  reclaim_attempts      integer NOT NULL DEFAULT 0,
  reclaim_next_at       timestamptz,
  reclaim_since         timestamptz,
  reclaim_result        text,
  updated_at            timestamptz NOT NULL DEFAULT now()
);
INSERT INTO tailscale_settings (id) VALUES (1);

ALTER TABLE devices
  ADD COLUMN tailnet_ip       text,
  ADD COLUMN tailnet_ip_at    timestamptz,
  ADD COLUMN tailnet_node_id  text,
  ADD COLUMN tailnet_name     text,
  ADD COLUMN tailnet_hostname text,
  ADD COLUMN tailnet_os       text;
CREATE INDEX devices_tailnet_node ON devices (tailnet_node_id) WHERE tailnet_node_id IS NOT NULL;

-- a phone's tailnet address at enrollment (tailscale serve puts it in X-Forwarded-For)
UPDATE devices d SET tailnet_ip = a.ip, tailnet_ip_at = a.at
  FROM (SELECT DISTINCT ON (target_id) target_id, ip, at FROM audit_log
         WHERE action = 'device.enroll' AND target_type = 'device' AND ip IS NOT NULL
         ORDER BY target_id, id DESC) a
 WHERE d.id::text = a.target_id AND d.tailnet_ip IS NULL
   AND (a.ip ~ '^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.' OR lower(a.ip) LIKE 'fd7a:115c:a1e0:%');
