-- Extensibility: custom fields as typed attributes instead of runtime-created datatables
-- (05-modules/extensibility-datatables.md, P1). Financial kernel (L2).
--
-- - datatable holds each Fineract datatable definition (name, application table, columns). No physical
--   table is ever created for it: an entity's values for a datatable live in the entity's `attributes`
--   JSONB under the datatable's name, so a row exists exactly when that key is present.
-- - attribute_schema is the JSON Schema (draft 2020-12) each entity's `attributes` document must satisfy
--   (FR-EXT-01/02). Every definition change that alters it adds a version; the latest is active. The
--   application builds the schema from the definitions (src/kernel/attributes/schema.ts); a test checks
--   these seeds equal what it builds.
-- - Values for keys a datatable does not define are kept under attributes._legacy.<datatable>
--   (BR-EXT-01).
-- - Searchable attributes (FR-EXT-03, BR-EXT-05): one GIN index per entity table, made here, serves
--   every equality query on attributes (`attributes @> ...`). Nothing is indexed at runtime.
-- - Seeds (FR-EXT-05): `userdata` on clients (its email is the client's email column) and `loandata` on
--   loans ([V] veend-tenant: loanReason, channel, remitaMandateReference; [A] column lengths until the
--   production x_registered_table is read).

-- migrate:up
CREATE TABLE datatable (
  -- The id names the definition in the command log and entity audit; Fineract's API uses the name.
  id              BIGSERIAL   PRIMARY KEY,
  name            TEXT        NOT NULL UNIQUE CHECK (name ~ '^[A-Za-z][A-Za-z0-9_]{0,49}$' AND name !~* '^m_'),
  apptable        TEXT        NOT NULL CHECK (apptable IN ('m_client', 'm_loan', 'm_product_loan')),
  entity_subtype  TEXT        CHECK (entity_subtype IN ('PERSON', 'ENTITY')),
  columns         JSONB       NOT NULL CHECK (jsonb_typeof(columns) = 'array' AND jsonb_array_length(columns) BETWEEN 1 AND 50),
  registered      BOOLEAN     NOT NULL DEFAULT true,
  system_defined  BOOLEAN     NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (entity_subtype IS NULL OR apptable = 'm_client')
);
CREATE UNIQUE INDEX datatable_name_ci ON datatable (lower(name));

CREATE TABLE attribute_schema (
  entity      TEXT        NOT NULL CHECK (entity IN ('client', 'loan', 'loan_product')),
  version     INT         NOT NULL CHECK (version >= 1),
  schema      JSONB       NOT NULL CHECK (jsonb_typeof(schema) = 'object'),
  active      BOOLEAN     NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (entity, version)
);
CREATE UNIQUE INDEX attribute_schema_one_active ON attribute_schema (entity) WHERE active;

CREATE INDEX client_attributes ON client USING gin (attributes jsonb_path_ops);
ALTER TABLE client ADD CONSTRAINT client_attributes_size CHECK (octet_length(attributes::text) <= 16384);

INSERT INTO datatable (name, apptable, columns, system_defined) VALUES
  ('userdata', 'm_client',
   '[{"name": "email", "type": "String", "length": 100, "mandatory": false, "unique": false, "indexed": false}]', true),
  ('loandata', 'm_loan',
   '[{"name": "loanReason", "type": "String", "length": 500, "mandatory": false, "unique": false, "indexed": false},
     {"name": "channel", "type": "String", "length": 50, "mandatory": false, "unique": false, "indexed": false},
     {"name": "remitaMandateReference", "type": "String", "length": 100, "mandatory": false, "unique": false, "indexed": true}]', true);

INSERT INTO attribute_schema (entity, version, schema, active) VALUES
  ('client', 1, '{
     "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "additionalProperties": false,
     "properties": {
       "userdata": {"type": "object", "additionalProperties": false, "properties": {"email": {"type": "string", "maxLength": 100}}},
       "_legacy": {"type": "object", "additionalProperties": {"type": "object"}}}}', true),
  ('loan', 1, '{
     "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "additionalProperties": false,
     "properties": {
       "loandata": {"type": "object", "additionalProperties": false, "properties": {
         "loanReason": {"type": "string", "maxLength": 500},
         "channel": {"type": "string", "maxLength": 50},
         "remitaMandateReference": {"type": "string", "maxLength": 100}}},
       "_legacy": {"type": "object", "additionalProperties": {"type": "object"}}}}', true),
  ('loan_product', 1, '{
     "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "additionalProperties": false,
     "properties": {"_legacy": {"type": "object", "additionalProperties": {"type": "object"}}}}', true);

-- Clients made before this migration: one with an email has a userdata row; keys kept under
-- _legacy.userdata stay there until a tenant defines them.
UPDATE client SET attributes = attributes || '{"userdata": {}}' WHERE email IS NOT NULL AND NOT attributes ? 'userdata';

-- Schema versions are history: the kernel role adds them and moves `active`, nothing else.
DO $$
DECLARE
  r TEXT := current_setting('fineract_mod.capability_role');
BEGIN
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON attribute_schema FROM %I', r);
  EXECUTE format('GRANT UPDATE (active) ON attribute_schema TO %I', r);
  EXECUTE format('REVOKE TRUNCATE ON datatable FROM %I', r);
END $$;

-- migrate:down
ALTER TABLE client DROP CONSTRAINT client_attributes_size;
DROP INDEX client_attributes;
DROP TABLE attribute_schema;
DROP TABLE datatable;
