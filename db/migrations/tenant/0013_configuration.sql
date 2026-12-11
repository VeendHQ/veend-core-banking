-- Global configuration (05-modules/platform-core.md FR-PLT-09; Fineract `c_configuration`, the subset we
-- use). One row per named setting: `enabled` turns it on, `value` / `date_value` / `string_value` carry
-- its value, as in Fineract. Rows are seeded by migrations; administrators change them with
-- PUT /configurations/{id} (UPDATE_CONFIGURATION), never add or delete them.
--
-- Seeded:
-- - max-backdate-days [Extension] (BR-LN-04, decided 2026-12-11): a loan disbursement dated more than
--   `value` days before the business date waits for a checker. Enabled with 3 days, for weekend and
--   holiday catch-up; disabled means no limit.

-- migrate:up
CREATE TABLE configuration (
  id           INTEGER     PRIMARY KEY,
  name         TEXT        NOT NULL UNIQUE,
  enabled      BOOLEAN     NOT NULL DEFAULT false,
  value        BIGINT,
  date_value   DATE,
  string_value TEXT,
  trap_door    BOOLEAN     NOT NULL DEFAULT false,
  description  TEXT        NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO configuration (id, name, enabled, value, description) VALUES
  (1, 'max-backdate-days', true, 3,
   'A loan disbursement dated more than this many days before the business date waits for a checker (DISBURSE_LOAN_CHECKER). Disabled: no limit.');

-- Application code changes settings, never the set of them.
DO $$ BEGIN
  EXECUTE format('REVOKE INSERT, DELETE, TRUNCATE ON configuration FROM %I', current_setting('fineract_mod.tenant_role'));
END $$;

-- migrate:down
DROP TABLE configuration;
