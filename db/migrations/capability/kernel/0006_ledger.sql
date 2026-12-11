-- The ledger (05-modules/accounting.md FR-ACC-03, FR-ACC-06, BR-ACC-01..08; data-architecture §3;
-- processing §3; P3 posting engine). Financial kernel (L2): PostingService (src/kernel/accounting) is the
-- only writer, and the database holds the rules that keep the books sound even if a caller gets it wrong:
--
-- - journal_entry is one posted transaction (Fineract's transactionId), journal_line its debit and credit
--   lines (Fineract's acc_gl_journal_entry rows). Both are append-only: the kernel role, which every
--   business capability inherits, cannot update, delete or truncate them (BR-ACC-03). A correction is a
--   new entry that mirrors the original and names it in reverses_entry_id (at most one reversal each).
-- - Balanced entries (BR-ACC-01): a deferred constraint trigger checks, at commit, that each entry has a
--   debit line and a credit line and that its debits equal its credits. Lines carry one side each.
-- - Lines go to enabled DETAIL accounts only (BR-ACC-02).
-- - Closed periods (FR-ACC-06): no entry is dated on or before its office's latest closure.
-- - gl_balance (BR-ACC-05) is kept by a trigger on journal_line: debit-positive, per account, office,
--   currency and stripe (entry id mod 8, so a hot account such as FUND_SOURCE is not one row every
--   posting waits on). Application code cannot write it. Reads sum the stripes.
-- - gl_closure: closures are monotonic per office and only the latest can be deleted (BR-ACC-07); a
--   deleted closure is kept, flagged, for the audit trail (Fineract deletes the row).
-- - posting_rule: the posting matrix (processing §3) as data, by accounting rule, event and part. A
--   rule change is a new version; PostingService uses the highest.
--
-- The trigger functions are SECURITY DEFINER with a fixed search_path: the balance updater must write a
-- table the application cannot, and the deferred checks run at commit, under whatever role the
-- transaction has switched back to.

-- migrate:up
CREATE TABLE posting_rule (
  accounting_rule TEXT     NOT NULL CHECK (accounting_rule IN ('CASH', 'ACCRUAL_PERIODIC', 'ACCRUAL_UPFRONT')),
  event           TEXT     NOT NULL CHECK (event ~ '^[A-Z][A-Z_]*$'),
  part            TEXT     NOT NULL CHECK (part IN ('PRINCIPAL', 'INTEREST', 'FEE', 'PENALTY', 'OVERPAYMENT', 'TOTAL')),
  debit_role      TEXT     NOT NULL CHECK (debit_role ~ '^[A-Z][A-Z_]*$'),
  credit_role     TEXT     NOT NULL CHECK (credit_role ~ '^[A-Z][A-Z_]*$'),
  version         INTEGER  NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (accounting_rule, event, part, version)
);

-- The matrix of processing §3 (Fineract 1.9 AccrualBasedAccountingProcessorForLoan and
-- CashBasedAccountingProcessorForLoan). FUND_SOURCE resolves to the payment type's clearing account when
-- the posting names one (PostingService). Cash-based books recognise income when it is paid, so they have
-- no receivables, no accruals and nothing to post for a waiver; a written-off cash loan loses principal
-- only. PROVISION and MIGRATION_OPENING arrive with provisioning (P5) and opening balances (FR-ACC-09).
INSERT INTO posting_rule (accounting_rule, event, part, debit_role, credit_role)
SELECT r.rule, m.event, m.part, m.debit_role, m.credit_role
FROM (VALUES ('ACCRUAL_PERIODIC'), ('ACCRUAL_UPFRONT')) AS r (rule)
CROSS JOIN (VALUES
  ('DISBURSEMENT',       'PRINCIPAL',   'LOAN_PORTFOLIO',        'FUND_SOURCE'),
  ('ACCRUAL',            'INTEREST',    'INTEREST_RECEIVABLE',   'INTEREST_ON_LOANS'),
  ('ACCRUAL',            'FEE',         'FEES_RECEIVABLE',       'INCOME_FROM_FEES'),
  ('ACCRUAL',            'PENALTY',     'PENALTIES_RECEIVABLE',  'INCOME_FROM_PENALTIES'),
  ('ACCRUAL_ADJUSTMENT', 'INTEREST',    'INTEREST_ON_LOANS',     'INTEREST_RECEIVABLE'),
  ('ACCRUAL_ADJUSTMENT', 'FEE',         'INCOME_FROM_FEES',      'FEES_RECEIVABLE'),
  ('ACCRUAL_ADJUSTMENT', 'PENALTY',     'INCOME_FROM_PENALTIES', 'PENALTIES_RECEIVABLE'),
  ('REPAYMENT',          'PRINCIPAL',   'FUND_SOURCE',           'LOAN_PORTFOLIO'),
  ('REPAYMENT',          'INTEREST',    'FUND_SOURCE',           'INTEREST_RECEIVABLE'),
  ('REPAYMENT',          'FEE',         'FUND_SOURCE',           'FEES_RECEIVABLE'),
  ('REPAYMENT',          'PENALTY',     'FUND_SOURCE',           'PENALTIES_RECEIVABLE'),
  ('REPAYMENT',          'OVERPAYMENT', 'FUND_SOURCE',           'OVERPAYMENT'),
  ('WAIVE_INTEREST',     'INTEREST',    'INTEREST_ON_LOANS',     'INTEREST_RECEIVABLE'),
  ('WAIVE_CHARGE',       'FEE',         'INCOME_FROM_FEES',      'FEES_RECEIVABLE'),
  ('WAIVE_CHARGE',       'PENALTY',     'INCOME_FROM_PENALTIES', 'PENALTIES_RECEIVABLE'),
  ('WRITEOFF',           'PRINCIPAL',   'LOSSES_WRITTEN_OFF',    'LOAN_PORTFOLIO'),
  ('WRITEOFF',           'INTEREST',    'LOSSES_WRITTEN_OFF',    'INTEREST_RECEIVABLE'),
  ('WRITEOFF',           'FEE',         'LOSSES_WRITTEN_OFF',    'FEES_RECEIVABLE'),
  ('WRITEOFF',           'PENALTY',     'LOSSES_WRITTEN_OFF',    'PENALTIES_RECEIVABLE'),
  ('RECOVERY',           'TOTAL',       'FUND_SOURCE',           'INCOME_FROM_RECOVERY'),
  ('REFUND',             'OVERPAYMENT', 'OVERPAYMENT',           'FUND_SOURCE')
) AS m (event, part, debit_role, credit_role);

-- A fee paid at disbursement (netted from the payout): accrual-upfront books it straight to income, as
-- processing §3 has it; accrual-periodic settles the receivable its accrual raised.
INSERT INTO posting_rule (accounting_rule, event, part, debit_role, credit_role) VALUES
  ('ACCRUAL_UPFRONT',  'FEE_AT_DISBURSEMENT', 'FEE', 'FUND_SOURCE', 'INCOME_FROM_FEES'),
  ('ACCRUAL_PERIODIC', 'FEE_AT_DISBURSEMENT', 'FEE', 'FUND_SOURCE', 'FEES_RECEIVABLE'),
  ('CASH', 'DISBURSEMENT',        'PRINCIPAL',   'LOAN_PORTFOLIO',     'FUND_SOURCE'),
  ('CASH', 'FEE_AT_DISBURSEMENT', 'FEE',         'FUND_SOURCE',        'INCOME_FROM_FEES'),
  ('CASH', 'REPAYMENT',           'PRINCIPAL',   'FUND_SOURCE',        'LOAN_PORTFOLIO'),
  ('CASH', 'REPAYMENT',           'INTEREST',    'FUND_SOURCE',        'INTEREST_ON_LOANS'),
  ('CASH', 'REPAYMENT',           'FEE',         'FUND_SOURCE',        'INCOME_FROM_FEES'),
  ('CASH', 'REPAYMENT',           'PENALTY',     'FUND_SOURCE',        'INCOME_FROM_PENALTIES'),
  ('CASH', 'REPAYMENT',           'OVERPAYMENT', 'FUND_SOURCE',        'OVERPAYMENT'),
  ('CASH', 'WRITEOFF',            'PRINCIPAL',   'LOSSES_WRITTEN_OFF', 'LOAN_PORTFOLIO'),
  ('CASH', 'RECOVERY',            'TOTAL',       'FUND_SOURCE',        'INCOME_FROM_RECOVERY'),
  ('CASH', 'REFUND',              'OVERPAYMENT', 'OVERPAYMENT',        'FUND_SOURCE');

CREATE TABLE journal_entry (
  id                BIGSERIAL   PRIMARY KEY,
  -- Fineract's transactionId: 'L' + the loan transaction id for a loan posting, a generated id for a
  -- manual entry. A reversal of a manual entry gets its own; a source reversal keeps the source's.
  transaction_ref   TEXT        NOT NULL CHECK (length(transaction_ref) BETWEEN 1 AND 100),
  -- The accounting date (subject to closures). value_date is the source's own date; they differ only for
  -- a reversal moved past a closed period (BR-ACC-03).
  entry_date        DATE        NOT NULL,
  value_date        DATE        NOT NULL,
  -- The business date the entry was made on (Fineract submittedOnDate).
  submitted_on_date DATE        NOT NULL,
  office_id         BIGINT      NOT NULL REFERENCES office (id),
  currency_code     CHAR(3)     NOT NULL REFERENCES currency (code),
  event             TEXT        NOT NULL CHECK (event ~ '^[A-Z][A-Z_]*$'),
  source_type       TEXT        NOT NULL CHECK (source_type ~ '^[A-Z][A-Z_]*$'),
  source_id         BIGINT,
  manual            BOOLEAN     NOT NULL DEFAULT false,
  payment_type_id   BIGINT      REFERENCES payment_type (id),
  reference_number  TEXT        CHECK (length(reference_number) BETWEEN 1 AND 100),
  comments          TEXT        CHECK (length(comments) <= 500),
  reverses_entry_id BIGINT      REFERENCES journal_entry (id),
  command_id        BIGINT      NOT NULL,
  created_by        TEXT        NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT journal_entry_reversed_once UNIQUE (reverses_entry_id),
  CONSTRAINT journal_entry_not_own_reversal CHECK (reverses_entry_id <> id)
);
CREATE INDEX journal_entry_date ON journal_entry (entry_date, office_id);
CREATE INDEX journal_entry_source ON journal_entry (source_type, source_id);
CREATE INDEX journal_entry_transaction_ref ON journal_entry (transaction_ref);

CREATE TABLE journal_line (
  id            BIGSERIAL     PRIMARY KEY,
  entry_id      BIGINT        NOT NULL REFERENCES journal_entry (id),
  gl_account_id BIGINT        NOT NULL REFERENCES gl_account (id),
  debit         NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit        NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  -- The posting role the account was resolved from (null for a manual line).
  role          TEXT          CHECK (role ~ '^[A-Z][A-Z_]*$'),
  -- Sub-ledger dimensions.
  loan_id       BIGINT,
  client_id     BIGINT,
  CONSTRAINT journal_line_one_side CHECK ((debit = 0) <> (credit = 0))
);
CREATE INDEX journal_line_entry ON journal_line (entry_id);
CREATE INDEX journal_line_account ON journal_line (gl_account_id, entry_id);
CREATE INDEX journal_line_loan ON journal_line (loan_id) WHERE loan_id IS NOT NULL;

CREATE TABLE gl_balance (
  gl_account_id BIGINT        NOT NULL REFERENCES gl_account (id),
  office_id     BIGINT        NOT NULL REFERENCES office (id),
  currency_code CHAR(3)       NOT NULL REFERENCES currency (code),
  stripe        SMALLINT      NOT NULL CHECK (stripe BETWEEN 0 AND 7),
  -- Debits minus credits (BR-ACC-05).
  balance       NUMERIC(19,6) NOT NULL DEFAULT 0,
  PRIMARY KEY (gl_account_id, office_id, currency_code, stripe)
);

CREATE TABLE gl_closure (
  id           BIGSERIAL   PRIMARY KEY,
  office_id    BIGINT      NOT NULL REFERENCES office (id),
  closing_date DATE        NOT NULL,
  comments     TEXT        CHECK (length(comments) <= 500),
  deleted      BOOLEAN     NOT NULL DEFAULT false,
  command_id   BIGINT      NOT NULL,
  created_by   TEXT        NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by   TEXT        NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX gl_closure_office_closing_date ON gl_closure (office_id, closing_date) WHERE NOT deleted;

-- BR-ACC-02: lines only on enabled DETAIL accounts.
CREATE FUNCTION journal_line_account() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  account RECORD;
BEGIN
  EXECUTE format('SELECT usage, disabled FROM %I.gl_account WHERE id = $1', TG_TABLE_SCHEMA) INTO account USING NEW.gl_account_id;
  IF account.usage IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'GL account % is a header account; entries go to detail accounts', NEW.gl_account_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_line_detail_account';
  END IF;
  IF account.disabled THEN
    RAISE EXCEPTION 'GL account % is disabled', NEW.gl_account_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_line_account_enabled';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_line_account BEFORE INSERT ON journal_line FOR EACH ROW EXECUTE FUNCTION journal_line_account();

-- FR-ACC-06: nothing is posted on or before the office's latest closure.
CREATE FUNCTION journal_entry_open_period() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  closed_until DATE;
BEGIN
  EXECUTE format('SELECT max(closing_date) FROM %I.gl_closure WHERE office_id = $1 AND NOT deleted', TG_TABLE_SCHEMA)
    INTO closed_until USING NEW.office_id;
  IF closed_until IS NOT NULL AND NEW.entry_date <= closed_until THEN
    RAISE EXCEPTION 'Office % is closed for accounting until %', NEW.office_id, closed_until
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_entry_period_closed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_entry_open_period BEFORE INSERT ON journal_entry FOR EACH ROW EXECUTE FUNCTION journal_entry_open_period();

-- BR-ACC-01, checked at commit: at least one debit line and one credit line, debits equal credits.
CREATE FUNCTION journal_entry_balanced() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  entry BIGINT;
  totals RECORD;
BEGIN
  -- Separate statements: PL/pgSQL plans each on first use, and NEW has entry_id only on journal_line.
  IF TG_TABLE_NAME = 'journal_entry' THEN
    entry := NEW.id;
  ELSE
    entry := NEW.entry_id;
  END IF;
  EXECUTE format(
    'SELECT coalesce(sum(debit), 0) AS debits, coalesce(sum(credit), 0) AS credits,
            count(*) FILTER (WHERE debit > 0) AS debit_lines, count(*) FILTER (WHERE credit > 0) AS credit_lines
       FROM %I.journal_line WHERE entry_id = $1', TG_TABLE_SCHEMA) INTO totals USING entry;
  IF totals.debit_lines = 0 OR totals.credit_lines = 0 THEN
    RAISE EXCEPTION 'Journal entry % needs at least one debit and one credit line', entry
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_entry_has_both_sides';
  END IF;
  IF totals.debits <> totals.credits THEN
    RAISE EXCEPTION 'Journal entry % is not balanced: debits %, credits %', entry, totals.debits, totals.credits
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_entry_balanced';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_entry_balanced AFTER INSERT ON journal_entry
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journal_entry_balanced();
CREATE CONSTRAINT TRIGGER journal_line_balanced AFTER INSERT ON journal_line
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journal_entry_balanced();

-- BR-ACC-05: the striped balance follows every line.
CREATE FUNCTION gl_balance_apply() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  EXECUTE format(
    'INSERT INTO %1$I.gl_balance AS b (gl_account_id, office_id, currency_code, stripe, balance)
       SELECT $1, e.office_id, e.currency_code, (e.id %% 8)::smallint, $2 FROM %1$I.journal_entry e WHERE e.id = $3
     ON CONFLICT (gl_account_id, office_id, currency_code, stripe) DO UPDATE SET balance = b.balance + EXCLUDED.balance',
    TG_TABLE_SCHEMA) USING NEW.gl_account_id, NEW.debit - NEW.credit, NEW.entry_id;
  RETURN NULL;
END $$;
CREATE TRIGGER gl_balance_apply AFTER INSERT ON journal_line FOR EACH ROW EXECUTE FUNCTION gl_balance_apply();

-- BR-ACC-07: a new closure is not before the office's latest; office and date never change; a closure is
-- deleted only while it is the latest, and stays deleted.
CREATE FUNCTION gl_closure_rules() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  latest DATE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id OR NEW.office_id <> OLD.office_id OR NEW.closing_date <> OLD.closing_date OR (OLD.deleted AND NOT NEW.deleted) THEN
      RAISE EXCEPTION 'A closure''s office and date are fixed, and a deleted closure stays deleted'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'gl_closure_fixed';
    END IF;
    IF NOT (NEW.deleted AND NOT OLD.deleted) THEN
      RETURN NEW;
    END IF;
  END IF;
  EXECUTE format('SELECT max(closing_date) FROM %I.gl_closure WHERE office_id = $1 AND NOT deleted AND id <> $2', TG_TABLE_SCHEMA)
    INTO latest USING NEW.office_id, NEW.id;
  IF latest IS NOT NULL AND latest > NEW.closing_date THEN
    RAISE EXCEPTION 'Office % has a later closure (%)', NEW.office_id, latest
      USING ERRCODE = 'check_violation', CONSTRAINT = CASE WHEN TG_OP = 'INSERT' THEN 'gl_closure_monotonic' ELSE 'gl_closure_delete_latest' END;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER gl_closure_rules BEFORE INSERT OR UPDATE ON gl_closure FOR EACH ROW EXECUTE FUNCTION gl_closure_rules();

DO $$ DECLARE r TEXT := current_setting('fineract_mod.capability_role'); BEGIN
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON journal_entry, journal_line FROM %I', r);
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON gl_balance, posting_rule FROM %I', r);
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON gl_closure FROM %I', r);
  EXECUTE format('GRANT UPDATE (comments, deleted, updated_by, updated_at) ON gl_closure TO %I', r);
END $$;

-- migrate:down
DROP TABLE gl_closure;
DROP TABLE gl_balance;
DROP TABLE journal_line;
DROP TABLE journal_entry;
DROP TABLE posting_rule;
DROP FUNCTION gl_closure_rules();
DROP FUNCTION gl_balance_apply();
DROP FUNCTION journal_entry_balanced();
DROP FUNCTION journal_entry_open_period();
DROP FUNCTION journal_line_account();
