-- SegAP's two accounts on Linux boards (segapduser, segapmanaguser) and passwords for them from this server
-- (shared/src/linuxusers.ts; services/linuxusers.ts). Additions only: no existing row changes.

-- Passwords chosen with a router code: {"segapduser": {"hash": "v1:…", "kind": "generated"}}, each a SHA-512-crypt hash
-- encrypted with MGMT_SECRET_KEY, never a password. Emptied when the code is used (the hashes move to the device's
-- rows below) or expires; gone with the row when it is deleted.
ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS linux_users jsonb;

-- One row per device and account.
CREATE TABLE IF NOT EXISTS device_linux_users (
  device_id      uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  user_name      text NOT NULL CHECK (user_name IN ('segapduser', 'segapmanaguser')),

  -- what the board last reported: its record's random number and the change number (together they name one state of the
  -- account), who changed it last and when (the board's clock), the server request that did, why it takes no password
  state          text CHECK (state IN ('set', 'none', 'missing')),
  record         text,
  n              bigint,
  changed_by     text,
  changed_at     timestamptz,
  op             text,
  refused        text,
  reported_at    timestamptz,

  -- the request in progress (NULL: none). hash: encrypted, only while it waits; base_*: the state it replaces (NULL
  -- until the first report for a password chosen at enrollment); prev_op: a request it replaced that may still have
  -- reached the board; sent_at: last sent (the answer may have been lost)
  req_state      text CHECK (req_state IN ('preparing', 'waiting', 'failed')),
  req_op         uuid,
  req_prev_op    uuid,
  req_kind       text CHECK (req_kind IN ('generated', 'typed')),
  req_hash       text,
  req_record     text,
  req_n          bigint,
  req_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  req_at         timestamptz,
  req_expires_at timestamptz,
  req_sent_at    timestamptz,
  req_error      text,

  -- the last request the board carried out, and the admin who asked for it
  set_op         uuid,
  set_at         timestamptz,
  set_by         uuid REFERENCES users(id) ON DELETE SET NULL,

  PRIMARY KEY (device_id, user_name),
  -- a hash exists only while it waits for its board
  CHECK ((req_hash IS NOT NULL) = (req_state IS NOT NULL AND req_state = 'waiting'))
);
CREATE INDEX IF NOT EXISTS device_linux_users_open ON device_linux_users (req_expires_at) WHERE req_state IN ('preparing', 'waiting');
