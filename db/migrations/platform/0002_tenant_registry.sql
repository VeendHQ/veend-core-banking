-- Tenant registry (platform-core §5, security-tenancy §4, ADR-003, ADR-010).
-- One row per tenant. The schema name is derived from the key and never changes (BR-PLT-01).

-- migrate:up
CREATE TABLE tenant (
  key           TEXT        PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]{2,30}$'),
  schema        TEXT        NOT NULL UNIQUE,
  name          TEXT        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  type          TEXT        NOT NULL DEFAULT 'LENDER' CHECK (type IN ('LENDER', 'TREASURY', 'BANK')),
  status        TEXT        NOT NULL DEFAULT 'PROVISIONING'
                            CHECK (status IN ('PROVISIONING', 'ACTIVE', 'SUSPENDED', 'CLOSED')),
  timezone      TEXT        NOT NULL DEFAULT 'Africa/Lagos',
  base_currency CHAR(3)     NOT NULL DEFAULT 'NGN' CHECK (base_currency ~ '^[A-Z]{3}$'),
  sandbox_of    TEXT        REFERENCES tenant (key),
  config        JSONB       NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT tenant_schema_from_key CHECK (schema = 't_' || key),
  CONSTRAINT tenant_not_own_sandbox CHECK (sandbox_of IS NULL OR sandbox_of <> key)
);

COMMENT ON TABLE tenant IS 'Tenant registry: one schema t_<key> and one DB role <prefix>t_<key> per row (ADR-003)';

-- BR-PLT-01: the key and schema never change once the tenant exists.
CREATE FUNCTION tenant_identity_is_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.key IS DISTINCT FROM OLD.key OR NEW.schema IS DISTINCT FROM OLD.schema THEN
    RAISE EXCEPTION 'tenant key and schema are immutable (BR-PLT-01): %', OLD.key
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tenant_identity_is_immutable
  BEFORE UPDATE OF key, schema ON tenant
  FOR EACH ROW EXECUTE FUNCTION tenant_identity_is_immutable();

-- migrate:down
DROP TRIGGER tenant_identity_is_immutable ON tenant;
DROP FUNCTION tenant_identity_is_immutable();
DROP TABLE tenant;
