-- HaLow meshes (CONFIG-SETS.md section 2; services/meshes.ts): an 802.11s mesh of RC32 units planned by the server and
-- applied as one coordinated job (kind `mesh`). `doc` is the MeshDoc (shared/src/meshes.ts) with its password encrypted
-- ({"pass": {"$enc": "…"}}), as every revision keeps it. rev: the revision being edited; applied_rev: the one the
-- members run (set when a mesh job is done); job_id: the last mesh job started for it.
CREATE TABLE IF NOT EXISTS meshes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  description  text NOT NULL DEFAULT '',
  rev          integer NOT NULL DEFAULT 1,
  doc          jsonb NOT NULL,
  applied_rev  integer,
  job_id       bigint REFERENCES node_jobs(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS meshes_name ON meshes (lower(name));

CREATE TABLE IF NOT EXISTS mesh_revisions (
  mesh_id     uuid NOT NULL REFERENCES meshes(id) ON DELETE CASCADE,
  rev         integer NOT NULL,
  name        text NOT NULL,
  doc         jsonb NOT NULL,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  comment     text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (mesh_id, rev)
);

-- The members of the current revision: a unit is a member of at most one mesh.
CREATE TABLE IF NOT EXISTS mesh_members (
  mesh_id  uuid NOT NULL REFERENCES meshes(id) ON DELETE CASCADE,
  node_id  uuid NOT NULL UNIQUE REFERENCES nodes(id) ON DELETE CASCADE,
  role     text NOT NULL CHECK (role IN ('gateway', 'point')),
  PRIMARY KEY (mesh_id, node_id)
);

-- A mesh job: like a network job, its gateways in the AP's place (node_job_units.role 'ap') and its points in the
-- stations' ('station'); node_job_units.data.meshRole says which.
ALTER TABLE node_jobs DROP CONSTRAINT IF EXISTS node_jobs_kind_check;
ALTER TABLE node_jobs ADD CONSTRAINT node_jobs_kind_check CHECK (kind IN ('network', 'template', 'rotate', 'firmware', 'mesh'));
