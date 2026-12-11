-- The account kernel (ADR-011 decision 3; architecture review §3.2; roadmap P3 "Account kernel"). One
-- account abstraction for loans, CASA, commitment plans, term deposits and investor FDs; what differs per
-- product is its engine (src/kernel/account, ProductEngine).
--
-- - Ids follow Fineract, so migrated accounts keep the ids callers store (07-migration-strategy §5.2:
--   Fineract ids are reused as primary keys). Fineract numbers loans and savings-type accounts (savings,
--   fixed and recurring deposits) separately, so an account is keyed by its id space and id:
--   (LOAN, 12) and (SAVINGS, 12) are different accounts. Each space has its own sequence.
--   [A] Investor FDs are assumed to be savings-type accounts until D3 says otherwise.
-- - Account numbers and external ids are unique within an id space, as Fineract's are per table.
-- - account_balance holds each account's balance components (principal, interest, ... for a loan; ledger
--   for a deposit), moved only with the account's ledger postings (src/kernel/account applyEvent).
-- - account_status_history records every status change; status codes are Fineract's per kind (loan
--   100..700, savings 100..800), kept on the account.
-- - account_hold: one holds model for liens, FD collateral, card authorisations and guarantor deposits.
--   A hold is released, never deleted.
-- - journal_line gains a savings_id dimension beside loan_id, so a deposit's statement can be read from
--   the ledger as a loan's is.

-- migrate:up
CREATE TABLE account_kind (
  kind       TEXT PRIMARY KEY CHECK (kind ~ '^[A-Z][A-Z_]*$'),
  id_space   TEXT NOT NULL CHECK (id_space IN ('LOAN', 'SAVINGS')),
  capability TEXT NOT NULL CHECK (capability ~ '^[a-z]+$'),
  CONSTRAINT account_kind_space UNIQUE (kind, id_space)
);
INSERT INTO account_kind (kind, id_space, capability) VALUES
  ('LOAN',         'LOAN',    'lending'),
  ('CASA',         'SAVINGS', 'deposits'),
  ('COMMITMENT',   'SAVINGS', 'deposits'),
  ('TERM_DEPOSIT', 'SAVINGS', 'deposits'),
  ('INVESTOR_FD',  'SAVINGS', 'deposits');

CREATE SEQUENCE financial_account_loan_id_seq;
CREATE SEQUENCE financial_account_savings_id_seq;

CREATE TABLE financial_account (
  id_space        TEXT        NOT NULL,
  id              BIGINT      NOT NULL CHECK (id > 0),
  kind            TEXT        NOT NULL,
  account_no      TEXT        NOT NULL CHECK (length(account_no) BETWEEN 1 AND 20),
  external_id     TEXT        CHECK (length(external_id) BETWEEN 1 AND 100),
  client_id       BIGINT      NOT NULL REFERENCES client (id),
  office_id       BIGINT      NOT NULL REFERENCES office (id),
  -- The product lives in the owning capability's schema, so it has no foreign key here.
  product_id      BIGINT      NOT NULL CHECK (product_id > 0),
  product_version INTEGER     CHECK (product_version > 0),
  currency_code   CHAR(3)     NOT NULL REFERENCES currency (code),
  status          SMALLINT    NOT NULL CHECK (status > 0),
  status_date     DATE        NOT NULL,
  submitted_on    DATE        NOT NULL,
  activated_on    DATE,
  closed_on       DATE,
  -- The engine's terms, frozen with the account (validated by the engine).
  terms           JSONB       NOT NULL DEFAULT '{}',
  version         INTEGER     NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id_space, id),
  CONSTRAINT financial_account_kind FOREIGN KEY (kind, id_space) REFERENCES account_kind (kind, id_space),
  CONSTRAINT financial_account_account_no_unique UNIQUE (id_space, account_no),
  CONSTRAINT financial_account_external_id_unique UNIQUE (id_space, external_id)
);
CREATE INDEX financial_account_client ON financial_account (client_id);
CREATE INDEX financial_account_office ON financial_account (office_id);
CREATE INDEX financial_account_product ON financial_account (kind, product_id);

CREATE TABLE account_balance (
  id_space   TEXT          NOT NULL,
  account_id BIGINT        NOT NULL,
  component  TEXT          NOT NULL CHECK (component ~ '^[A-Z][A-Z_]*$'),
  amount     NUMERIC(19,6) NOT NULL DEFAULT 0,
  PRIMARY KEY (id_space, account_id, component),
  FOREIGN KEY (id_space, account_id) REFERENCES financial_account (id_space, id)
);

CREATE TABLE account_status_history (
  id          BIGSERIAL   PRIMARY KEY,
  id_space    TEXT        NOT NULL,
  account_id  BIGINT      NOT NULL,
  from_status SMALLINT,
  to_status   SMALLINT    NOT NULL,
  transition  TEXT        NOT NULL CHECK (transition ~ '^[A-Za-z][A-Za-z_]*$'),
  on_date     DATE        NOT NULL,
  command_id  BIGINT      NOT NULL,
  created_by  TEXT        NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (id_space, account_id) REFERENCES financial_account (id_space, id)
);
CREATE INDEX account_status_history_account ON account_status_history (id_space, account_id, id);

CREATE TABLE account_hold (
  id                 BIGSERIAL     PRIMARY KEY,
  id_space           TEXT          NOT NULL,
  account_id         BIGINT        NOT NULL,
  amount             NUMERIC(19,6) NOT NULL CHECK (amount > 0),
  reason             TEXT          NOT NULL CHECK (reason ~ '^[A-Z][A-Z_]*$'),
  reference          TEXT          CHECK (length(reference) BETWEEN 1 AND 100),
  placed_on          DATE          NOT NULL,
  expires_on         DATE,
  released_on        DATE,
  command_id         BIGINT        NOT NULL,
  released_by_command BIGINT,
  created_by         TEXT          NOT NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  FOREIGN KEY (id_space, account_id) REFERENCES financial_account (id_space, id),
  CONSTRAINT account_hold_expiry CHECK (expires_on IS NULL OR expires_on >= placed_on),
  CONSTRAINT account_hold_release CHECK ((released_on IS NULL) = (released_by_command IS NULL))
);
CREATE INDEX account_hold_active ON account_hold (id_space, account_id) WHERE released_on IS NULL;

-- A released hold stays released, and nothing but its release changes.
CREATE FUNCTION account_hold_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.released_on IS NOT NULL
     OR (NEW.id, NEW.id_space, NEW.account_id, NEW.amount, NEW.reason, NEW.reference, NEW.placed_on, NEW.expires_on, NEW.command_id, NEW.created_by)
        IS DISTINCT FROM (OLD.id, OLD.id_space, OLD.account_id, OLD.amount, OLD.reason, OLD.reference, OLD.placed_on, OLD.expires_on, OLD.command_id, OLD.created_by) THEN
    RAISE EXCEPTION 'A hold can only be released, once'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'account_hold_release_only';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER account_hold_rules BEFORE UPDATE ON account_hold FOR EACH ROW EXECUTE FUNCTION account_hold_rules();

ALTER TABLE journal_line ADD COLUMN savings_id BIGINT;
CREATE INDEX journal_line_savings ON journal_line (savings_id) WHERE savings_id IS NOT NULL;

DO $$ DECLARE r TEXT := current_setting('fineract_mod.capability_role'); BEGIN
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON account_kind FROM %I', r);
  EXECUTE format('REVOKE DELETE, TRUNCATE ON financial_account, account_balance, account_hold FROM %I', r);
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON account_status_history FROM %I', r);
END $$;

-- migrate:down
DROP INDEX journal_line_savings;
ALTER TABLE journal_line DROP COLUMN savings_id;
DROP TABLE account_hold;
DROP FUNCTION account_hold_rules();
DROP TABLE account_status_history;
DROP TABLE account_balance;
DROP TABLE financial_account;
DROP SEQUENCE financial_account_savings_id_seq;
DROP SEQUENCE financial_account_loan_id_seq;
DROP TABLE account_kind;
