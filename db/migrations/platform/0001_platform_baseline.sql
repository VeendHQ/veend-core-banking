-- Platform schema baseline (platform-core §5, data-architecture §1).
-- The runner creates the `platform` schema and `platform.schema_migrations` before this file runs.

-- migrate:up
CREATE TABLE schema_migration_status (
  schema_name TEXT        NOT NULL,
  version     TEXT        NOT NULL,
  checksum    TEXT        NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (schema_name, version)
);

COMMENT ON TABLE schema_migration_status IS
  'Mirror of every schema''s schema_migrations, for the migration-status endpoint (FR-PLT-10)';

-- migrate:down
DROP TABLE schema_migration_status;
