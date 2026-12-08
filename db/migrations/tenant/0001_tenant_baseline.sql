-- Tenant schema baseline (platform-core §5). Runs with search_path = t_<key>, platform.
-- Business tables arrive with the slices that own them; this file holds the typed tenant
-- configuration (FR-PLT-09) so every tenant schema starts from a known version.

-- migrate:up
CREATE TABLE tenant_config (
  key        TEXT        PRIMARY KEY,
  value      JSONB       NOT NULL,
  version    INTEGER     NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- migrate:down
DROP TABLE tenant_config;
