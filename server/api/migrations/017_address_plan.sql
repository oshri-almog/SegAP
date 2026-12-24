-- The address plan (ADDRESS-PLAN.md; services/addressing.ts): the pool SegAP network subnets come from (one row; off
-- until an admin turns it on) and each SegAP device's block of it (a /21: eight /24 networks). A deleted device's
-- block is free again.
CREATE TABLE IF NOT EXISTS address_plan (
  id            smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled       boolean NOT NULL DEFAULT false,
  pool          text NOT NULL DEFAULT '10.192.0.0/12',
  block_prefix  smallint NOT NULL DEFAULT 21 CHECK (block_prefix BETWEEN 16 AND 24),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid REFERENCES users(id) ON DELETE SET NULL
);
INSERT INTO address_plan (id) VALUES (1) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS device_address_blocks (
  device_id    uuid PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  block        text NOT NULL UNIQUE,
  assigned_at  timestamptz NOT NULL DEFAULT now()
);
