-- Loan-loss provisioning (05-modules/writeoff-provisioning.md FR-WO-05/06, BR-WO-04/04a/05/06; Fineract's
-- provisioning categories, criteria and entries).
--
-- - provision_category: Fineract's categories. Seeded with the CBN MFB prudential classes (BR-WO-04),
--   PERFORMING 1, PASS_AND_WATCH 2, SUBSTANDARD 3, DOUBTFUL 4, LOST 5, in place of Fineract's
--   STANDARD/SUB-STANDARD/DOUBTFUL/LOSS seeds (those map onto them at migration).
-- - provisioning_criteria: a name and the exposure basis (BR-WO-04a [Extension]); its definitions give each
--   category an inclusive days-past-due range, a percentage and the two GL accounts; a loan product belongs
--   to at most one criteria.
-- - provisioning_entry: one run per date (BR-WO-06), DRAFT until its journal entries are posted.
-- - provisioning_entry_line: the run's required allowance per office, currency, product, category and pair
--   of accounts, with the previous posted run's figure and the delta that posting books (FR-WO-06). A key
--   the previous run had and this one has not is a line with nothing required, so its allowance is released.
--
-- On the default chart (`veend-lending`) a criteria "CBN MFB prudential" is seeded with BR-WO-04's rates,
-- on 12900 "Allowance for loan losses" (kernel/0013) and 52000 "Provision for loan losses". It maps no
-- product: a tenant maps its products with PUT /provisioningcriteria/1.

-- migrate:up
CREATE TABLE provision_category (
  id          BIGSERIAL   PRIMARY KEY,
  name        TEXT        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  description TEXT        CHECK (length(description) <= 300),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX provision_category_name ON provision_category (lower(name));

INSERT INTO provision_category (id, name, description) VALUES
  (1, 'PERFORMING', 'Not past due (CBN MFB prudential guidelines)'),
  (2, 'PASS_AND_WATCH', '1 to 30 days past due'),
  (3, 'SUBSTANDARD', '31 to 60 days past due'),
  (4, 'DOUBTFUL', '61 to 90 days past due'),
  (5, 'LOST', '91 days or more past due');
SELECT setval(pg_get_serial_sequence('provision_category', 'id'), 5);

CREATE TABLE provisioning_criteria (
  id             BIGSERIAL   PRIMARY KEY,
  name           TEXT        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  exposure_basis TEXT        NOT NULL DEFAULT 'TOTAL_OUTSTANDING_PRINCIPAL'
                             CHECK (exposure_basis IN ('TOTAL_OUTSTANDING_PRINCIPAL', 'TOTAL_OUTSTANDING', 'PAST_DUE_ONLY')),
  created_by     TEXT        NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by     TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX provisioning_criteria_name ON provisioning_criteria (lower(name));

CREATE TABLE provisioning_criteria_definition (
  id                   BIGSERIAL     PRIMARY KEY,
  criteria_id          BIGINT        NOT NULL REFERENCES provisioning_criteria (id) ON DELETE CASCADE,
  category_id          BIGINT        NOT NULL REFERENCES provision_category (id),
  min_age              INTEGER       NOT NULL CHECK (min_age >= 0),
  max_age              INTEGER       NOT NULL CHECK (max_age >= min_age),
  provision_pct        NUMERIC(9,6)  NOT NULL CHECK (provision_pct >= 0 AND provision_pct <= 100),
  liability_account_id BIGINT        NOT NULL REFERENCES gl_account (id),
  expense_account_id   BIGINT        NOT NULL REFERENCES gl_account (id),
  UNIQUE (criteria_id, category_id)
);
CREATE INDEX provisioning_criteria_definition_by_category ON provisioning_criteria_definition (category_id);
CREATE INDEX provisioning_criteria_definition_by_liability ON provisioning_criteria_definition (liability_account_id);
CREATE INDEX provisioning_criteria_definition_by_expense ON provisioning_criteria_definition (expense_account_id);

CREATE TABLE provisioning_criteria_product (
  product_id  BIGINT PRIMARY KEY REFERENCES loan_product (id),
  criteria_id BIGINT NOT NULL REFERENCES provisioning_criteria (id) ON DELETE CASCADE
);
CREATE INDEX provisioning_criteria_product_by_criteria ON provisioning_criteria_product (criteria_id);

CREATE TABLE provisioning_entry (
  id                BIGSERIAL   PRIMARY KEY,
  run_date          DATE        NOT NULL UNIQUE,
  status            TEXT        NOT NULL CHECK (status IN ('DRAFT', 'POSTED')),
  -- Where the loans' days past due and balances came from: the COB snapshot of run_date, or the loans as
  -- they stood (run_date is the business date).
  source            TEXT        NOT NULL CHECK (source IN ('SNAPSHOT', 'LIVE')),
  -- The posted run the deltas are against (null for the first).
  previous_entry_id BIGINT      REFERENCES provisioning_entry (id),
  -- Who made it: the actor's name, and the user's id when the actor is a user (Fineract's createdById).
  created_by        TEXT        NOT NULL,
  created_by_id     BIGINT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_command_id BIGINT     NOT NULL,
  modified_by       TEXT,
  modified_by_id    BIGINT,
  modified_at       TIMESTAMPTZ,
  posted_by         TEXT,
  posted_on         DATE,
  posted_command_id BIGINT,
  CHECK ((status = 'POSTED') = (posted_command_id IS NOT NULL))
);
CREATE INDEX provisioning_entry_posted ON provisioning_entry (run_date DESC) WHERE status = 'POSTED';

CREATE TABLE provisioning_entry_line (
  entry_id             BIGINT        NOT NULL REFERENCES provisioning_entry (id) ON DELETE CASCADE,
  office_id            BIGINT        NOT NULL REFERENCES office (id),
  currency_code        CHAR(3)       NOT NULL REFERENCES currency (code),
  product_id           BIGINT        NOT NULL REFERENCES loan_product (id),
  category_id          BIGINT        NOT NULL REFERENCES provision_category (id),
  liability_account_id BIGINT        NOT NULL REFERENCES gl_account (id),
  expense_account_id   BIGINT        NOT NULL REFERENCES gl_account (id),
  -- Null on a release line (the key is gone from this run's loans).
  criteria_id          BIGINT,
  exposure_basis       TEXT          NOT NULL,
  provision_pct        NUMERIC(9,6)  NOT NULL,
  loan_count           INTEGER       NOT NULL CHECK (loan_count >= 0),
  -- The most days past due among the line's loans (Fineract's `overdueInDays`).
  overdue_days         INTEGER       NOT NULL CHECK (overdue_days >= 0),
  exposure             NUMERIC(19,6) NOT NULL CHECK (exposure >= 0),
  reserved             NUMERIC(19,6) NOT NULL CHECK (reserved >= 0),
  previous             NUMERIC(19,6) NOT NULL CHECK (previous >= 0),
  delta                NUMERIC(19,6) NOT NULL,
  journal_entry_id     BIGINT,
  PRIMARY KEY (entry_id, office_id, currency_code, product_id, category_id, liability_account_id, expense_account_id),
  CHECK (delta = reserved - previous)
);
CREATE INDEX provisioning_entry_line_by_product ON provisioning_entry_line (entry_id, product_id);

DO $$
BEGIN
  -- A posted run's lines are the allowance's record: corrected only by the next run's delta (BR-WO-06).
  EXECUTE format('REVOKE TRUNCATE ON provisioning_entry, provisioning_entry_line FROM %I', current_setting('fineract_mod.capability_role'));
END $$;

DO $$
BEGIN
  -- Only on the default template's chart, with its allowance account (kernel/0013) and expense account.
  IF EXISTS (SELECT 1 FROM gl_account WHERE id = 37 AND gl_code = '12900' AND usage = 1)
     AND EXISTS (SELECT 1 FROM gl_account WHERE id = 25 AND gl_code = '52000' AND usage = 1) THEN
    INSERT INTO provisioning_criteria (id, name, exposure_basis, created_by)
    VALUES (1, 'CBN MFB prudential', 'TOTAL_OUTSTANDING_PRINCIPAL', 'system');
    PERFORM setval(pg_get_serial_sequence('provisioning_criteria', 'id'), 1);
    INSERT INTO provisioning_criteria_definition (criteria_id, category_id, min_age, max_age, provision_pct, liability_account_id, expense_account_id) VALUES
      (1, 1,  0,     0,   1, 37, 25),
      (1, 2,  1,    30,   5, 37, 25),
      (1, 3, 31,    60,  20, 37, 25),
      (1, 4, 61,    90,  50, 37, 25),
      (1, 5, 91, 99999, 100, 37, 25);
  END IF;
END $$;

-- migrate:down
DROP TABLE provisioning_entry_line;
DROP TABLE provisioning_entry;
DROP TABLE provisioning_criteria_product;
DROP TABLE provisioning_criteria_definition;
DROP TABLE provisioning_criteria;
DROP TABLE provision_category;
