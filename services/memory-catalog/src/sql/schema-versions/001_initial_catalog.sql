-- Every completed extractor invocation is registered, including invocations that produce no
-- observation. The stable extraction id is the idempotency and provenance boundary.
CREATE TABLE extractions (
  extraction_id text PRIMARY KEY,
  source_workflow text NOT NULL,
  source_run_id text NOT NULL,
  source_unit_id text NOT NULL,
  execution_archive_digest text NOT NULL,
  trajectory_reference jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX extractions_page_idx ON extractions (created_at, extraction_id);

COMMENT ON TABLE extractions IS
  'Completed memory extractor invocations and their content-addressed trajectories.';
COMMENT ON COLUMN extractions.execution_archive_digest IS
  'Digest of the immutable execution archive supplied to the extraction workflow.';
COMMENT ON COLUMN extractions.trajectory_reference IS
  'Content-addressed compressed trajectory for this extractor invocation.';

-- Each extraction produces zero or more independently maintained observations.
CREATE TABLE observations (
  observation_id text PRIMARY KEY,
  extraction_id text NOT NULL REFERENCES extractions(extraction_id),
  body_markdown text NOT NULL,
  consumed_version bigint,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

COMMENT ON TABLE observations IS
  'Independent durable observations produced by completed extractions.';
CREATE INDEX observations_extraction ON observations (extraction_id);
CREATE INDEX observations_page_idx ON observations (created_at, observation_id);
COMMENT ON COLUMN observations.consumed_version IS
  'NULL while pending; otherwise the immutable memory version that consumed this observation.';

-- Immutable memory history. Learning, reorganization, and manual edits share the same version
-- sequence; active state advances through a separate pointer.
CREATE TABLE memory_tree_versions (
  version bigint PRIMARY KEY CHECK (version > 0),
  predecessor_version bigint REFERENCES memory_tree_versions(version),
  memory_tree_reference jsonb NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('learning', 'reorganization', 'manual')),
  operation_id text NOT NULL,
  trajectory_reference jsonb,
  maintenance_report jsonb,
  actor jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (operation_id),
  CONSTRAINT memory_tree_versions_source_shape_check CHECK (
    (
      source_kind IN ('learning', 'reorganization') AND
      trajectory_reference IS NOT NULL AND maintenance_report IS NOT NULL AND
      actor IS NULL
    ) OR (
      source_kind = 'manual' AND
      trajectory_reference IS NULL AND maintenance_report IS NULL AND
      actor IS NOT NULL
    )
  )
);

COMMENT ON TABLE memory_tree_versions IS
  'Immutable history of learning, reorganization, and manual memory tree versions.';
COMMENT ON COLUMN memory_tree_versions.predecessor_version IS
  'Version that was active when this version was created; NULL for the first version.';
COMMENT ON COLUMN memory_tree_versions.memory_tree_reference IS
  'Content-addressed memory tree artifact published before this version committed.';
COMMENT ON COLUMN memory_tree_versions.trajectory_reference IS
  'Content-addressed compressed trajectory for the maintainer invocation that produced this version.';
COMMENT ON COLUMN memory_tree_versions.source_kind IS
  'Tagged provenance kind: learning, reorganization, or manual.';
COMMENT ON COLUMN memory_tree_versions.operation_id IS
  'Globally unique idempotency identity of a version operation.';
COMMENT ON COLUMN memory_tree_versions.actor IS
  'Server-authenticated actor identity for a manual version.';

ALTER TABLE observations
  ADD CONSTRAINT observations_consumed_version_fkey
  FOREIGN KEY (consumed_version) REFERENCES memory_tree_versions(version);

CREATE INDEX observations_pending_order
  ON observations (created_at, observation_id)
  WHERE consumed_version IS NULL;

CREATE INDEX observations_by_version
  ON observations (consumed_version, observation_id)
  WHERE consumed_version IS NOT NULL;

-- This singleton is only the mutable active pointer. Version zero represents an empty catalog
-- before the first version commit and deliberately has no memory_tree_versions row.
CREATE TABLE memory_tree_state (
  singleton boolean PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  active_version bigint NOT NULL CHECK (active_version >= 0)
);

COMMENT ON TABLE memory_tree_state IS
  'Mutable pointer to the active immutable memory version; version zero means no memory tree has been committed.';

INSERT INTO memory_tree_state (singleton, active_version) VALUES (TRUE, 0);

CREATE TABLE memory_tree_restore_operations (
  operation_id text PRIMARY KEY,
  expected_active_version bigint NOT NULL REFERENCES memory_tree_versions(version),
  restored_version bigint NOT NULL REFERENCES memory_tree_versions(version),
  actor jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

COMMENT ON TABLE memory_tree_restore_operations IS
  'Idempotent audit ledger for active-pointer restores; restores never create versions.';

CREATE TABLE memory_tree_automation (
  singleton boolean PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  state text NOT NULL CHECK (state IN ('enabled', 'paused')),
  version bigint NOT NULL CHECK (version >= 0),
  changed_by jsonb NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

COMMENT ON TABLE memory_tree_automation IS
  'Durable singleton controlling whether new learning and reorganization memory-tree versions may commit.';

INSERT INTO memory_tree_automation (
  singleton, state, version, changed_by
) VALUES (
  TRUE, 'enabled', 0, '{"kind":"service","id":"memory-catalog"}'
);

CREATE TABLE memory_tree_automation_operations (
  operation_id text PRIMARY KEY,
  target_state text NOT NULL CHECK (target_state IN ('enabled', 'paused')),
  expected_version bigint NOT NULL CHECK (expected_version >= 0),
  actor jsonb NOT NULL,
  changed_at timestamptz NOT NULL
);

COMMENT ON TABLE memory_tree_automation_operations IS
  'Idempotency ledger for explicit pause and resume transitions.';

-- Full intents survive worker/BFF loss between object publication and attachment.
-- Multiple model attempts may produce different bytes for the same logical owner.
CREATE TABLE extraction_publications (
  extraction_id text NOT NULL,
  digest text NOT NULL,
  intent jsonb NOT NULL,
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'present', 'selected')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (extraction_id, digest),
  CHECK (extraction_id = intent #>> '{registration,extraction_id}'),
  CHECK (digest = intent #>> '{registration,trajectory_reference,digest}')
);

CREATE UNIQUE INDEX extraction_publications_selected
  ON extraction_publications (extraction_id)
  WHERE status = 'selected';

CREATE TABLE memory_version_publications (
  source_kind text NOT NULL CHECK (source_kind IN ('learning', 'reorganization', 'manual')),
  operation_id text NOT NULL,
  tree_digest text NOT NULL,
  trajectory_digest text NOT NULL,
  intent jsonb NOT NULL,
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'present', 'selected', 'abandoned')),
  -- Why an abandoned candidate was abandoned: an explicit worker cleanup, or a commit refused
  -- because automation was paused. Null for every other status.
  abandon_reason text CHECK (abandon_reason IN ('worker_cleanup', 'automation_paused')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status_changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status = 'abandoned') = (abandon_reason IS NOT NULL)),
  PRIMARY KEY (source_kind, operation_id, tree_digest, trajectory_digest),
  CHECK (source_kind = intent #>> '{source,kind}'),
  CHECK (operation_id = intent #>> '{source,operation_id}'),
  CHECK (tree_digest = intent #>> '{memory_tree_reference,digest}'),
  CHECK (trajectory_digest = COALESCE(intent #>> '{source,trajectory_reference,digest}', ''))
);

CREATE UNIQUE INDEX memory_version_publications_selected
  ON memory_version_publications (operation_id)
  WHERE status = 'selected';
COMMENT ON COLUMN memory_version_publications.abandon_reason IS
  'Why the candidate was abandoned: worker_cleanup (explicit abandon request) or automation_paused (a commit refused while automation was paused). Null unless status is abandoned.';
COMMENT ON COLUMN memory_version_publications.status_changed_at IS
  'When status last changed. Together with abandon_reason it records when and why a candidate stopped being eligible.';
