-- Service clients (platform-core §5, security-tenancy §1, BR-PLT-07).
-- A tenant client acts for one tenant; its permissions come from the roles it holds in that tenant's
-- schema (principal_role). A platform client (tenant_key NULL) holds only scopes such as PLATFORM_ADMIN
-- and never reaches tenant data.

-- migrate:up
CREATE TABLE oauth_client (
  client_id             TEXT        PRIMARY KEY CHECK (client_id ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  tenant_key            TEXT        REFERENCES tenant (key),
  name                  TEXT        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  -- argon2id hashes, newest first; two during a rotation (BR-PLT-07)
  secret_hashes         TEXT[]      NOT NULL CHECK (cardinality(secret_hashes) BETWEEN 1 AND 2),
  scopes                TEXT[]      NOT NULL DEFAULT '{}',
  -- Fineract compat Basic auth (`POST /authentication`, `Authorization: Basic`): allow-listed clients only
  legacy_basic_username TEXT        UNIQUE CHECK (legacy_basic_username ~ '^[A-Za-z0-9._@-]{3,100}$'),
  ip_allowlist          CIDR[],
  active                BOOLEAN     NOT NULL DEFAULT true,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT oauth_client_basic_needs_tenant CHECK (legacy_basic_username IS NULL OR tenant_key IS NOT NULL),
  CONSTRAINT oauth_client_basic_needs_allowlist
    CHECK (legacy_basic_username IS NULL OR (ip_allowlist IS NOT NULL AND cardinality(ip_allowlist) > 0)),
  CONSTRAINT oauth_client_platform_scopes_only CHECK (tenant_key IS NOT NULL OR cardinality(scopes) > 0)
);

CREATE INDEX oauth_client_tenant ON oauth_client (tenant_key);

-- migrate:down
DROP TABLE oauth_client;
