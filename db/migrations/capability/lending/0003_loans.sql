-- Loans (05-modules/loan-lifecycle.md §5, loan-schedule-engine.md §5, loan-transactions.md §5; P3). Lending
-- capability. A loan is an account of the account kernel (ADR-011): its id, number, client, office,
-- product, status, terms and balances live in the kernel's financial_account; these tables keep what is
-- particular to loans.
--
-- - loan: one row per LOAN account, keyed by the account's id (the kernel's LOAN id space, so migrated
--   loans keep their Fineract ids). The lifecycle dates and amounts Fineract's timeline shows, and the
--   loan's datatable rows (`attributes`, Extensibility: loandata).
-- - loan_installment: the repayment schedule, regenerated at disbursement (BR-LN-06), with what has been
--   paid, waived and written off against each component. completed_on is the date it was paid in full
--   (BR-TXN-08).
-- - loan_transaction: Fineract's loan transactions, `type` being its LoanTransactionType id (1
--   disbursement, 2 repayment, 5 repayment at disbursement, 10 accrual, ...). A transaction is never
--   deleted: undoing it marks it reversed. Journal entries name it as their source (LOAN_TRANSACTION).

-- migrate:up
CREATE TABLE loan (
  id                         BIGINT        PRIMARY KEY,
  id_space                   TEXT          NOT NULL DEFAULT 'LOAN' CHECK (id_space = 'LOAN'),
  product_id                 BIGINT        NOT NULL REFERENCES loan_product (id),
  product_version            INTEGER       NOT NULL CHECK (product_version > 0),
  loan_type                  TEXT          NOT NULL DEFAULT 'individual' CHECK (loan_type = 'individual'),
  proposed_principal         NUMERIC(19,6) NOT NULL CHECK (proposed_principal > 0),
  approved_principal         NUMERIC(19,6) CHECK (approved_principal > 0),
  expected_disbursement_date DATE          NOT NULL,
  submitted_on               DATE          NOT NULL,
  submitted_by               TEXT          NOT NULL,
  approved_on                DATE,
  approved_by                TEXT,
  rejected_on                DATE,
  rejected_by                TEXT,
  withdrawn_on               DATE,
  withdrawn_by               TEXT,
  disbursed_on               DATE,
  disbursed_by               TEXT,
  disbursed_principal        NUMERIC(19,6) CHECK (disbursed_principal > 0),
  attributes                 JSONB         NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attributes) = 'object'),
  created_at                 TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT loan_account FOREIGN KEY (id_space, id) REFERENCES financial_account (id_space, id),
  CONSTRAINT loan_approval CHECK ((approved_on IS NULL) = (approved_principal IS NULL) AND (approved_on IS NULL) = (approved_by IS NULL)),
  CONSTRAINT loan_disbursal CHECK ((disbursed_on IS NULL) = (disbursed_principal IS NULL) AND (disbursed_on IS NULL) = (disbursed_by IS NULL)),
  CONSTRAINT loan_dates CHECK (approved_on >= submitted_on AND disbursed_on >= approved_on),
  CONSTRAINT loan_disbursed_within_approved CHECK (disbursed_principal <= approved_principal),
  CONSTRAINT loan_approved_within_proposed CHECK (approved_principal <= proposed_principal)
);
CREATE INDEX loan_by_product ON loan (product_id);
CREATE INDEX loan_attributes ON loan USING gin (attributes jsonb_path_ops);

CREATE TABLE loan_installment (
  loan_id               BIGINT        NOT NULL REFERENCES loan (id),
  number                SMALLINT      NOT NULL CHECK (number > 0),
  from_date             DATE          NOT NULL,
  due_date              DATE          NOT NULL CHECK (due_date > from_date),
  principal_due         NUMERIC(19,6) NOT NULL DEFAULT 0,
  interest_due          NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (interest_due >= 0),
  fee_due               NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (fee_due >= 0),
  penalty_due           NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (penalty_due >= 0),
  principal_paid        NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (principal_paid >= 0),
  interest_paid         NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (interest_paid >= 0),
  fee_paid              NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (fee_paid >= 0),
  penalty_paid          NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (penalty_paid >= 0),
  interest_waived       NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (interest_waived >= 0),
  fee_waived            NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (fee_waived >= 0),
  penalty_waived        NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (penalty_waived >= 0),
  principal_written_off NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (principal_written_off >= 0),
  interest_written_off  NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (interest_written_off >= 0),
  fee_written_off       NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (fee_written_off >= 0),
  penalty_written_off   NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (penalty_written_off >= 0),
  completed_on          DATE,
  PRIMARY KEY (loan_id, number),
  -- Nothing settles more than falls due (a negative principal due, which Fineract allows, settles nothing).
  CONSTRAINT loan_installment_interest_settled CHECK (interest_paid + interest_waived + interest_written_off <= interest_due),
  CONSTRAINT loan_installment_fee_settled CHECK (fee_paid + fee_waived + fee_written_off <= fee_due),
  CONSTRAINT loan_installment_penalty_settled CHECK (penalty_paid + penalty_waived + penalty_written_off <= penalty_due),
  CONSTRAINT loan_installment_principal_settled CHECK (principal_paid + principal_written_off <= greatest(principal_due, 0))
);

CREATE TABLE loan_transaction (
  id                  BIGSERIAL     PRIMARY KEY,
  loan_id             BIGINT        NOT NULL REFERENCES loan (id),
  type                SMALLINT      NOT NULL CHECK (type > 0),
  transaction_date    DATE          NOT NULL,
  amount              NUMERIC(19,6) NOT NULL CHECK (amount >= 0),
  principal_portion   NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (principal_portion >= 0),
  interest_portion    NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (interest_portion >= 0),
  fee_portion         NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (fee_portion >= 0),
  penalty_portion     NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (penalty_portion >= 0),
  overpayment_portion NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (overpayment_portion >= 0),
  -- The principal still owed after the transaction (Fineract's outstandingLoanBalance).
  outstanding_after   NUMERIC(19,6) NOT NULL,
  payment_type_id     BIGINT        REFERENCES payment_type (id),
  external_id         TEXT          CHECK (length(external_id) BETWEEN 1 AND 100),
  reversed            BOOLEAN       NOT NULL DEFAULT false,
  reversed_on         DATE,
  reversed_by_command BIGINT,
  command_id          BIGINT        NOT NULL,
  created_by          TEXT          NOT NULL,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT loan_transaction_reversal CHECK (reversed = (reversed_on IS NOT NULL) AND reversed = (reversed_by_command IS NOT NULL))
);
CREATE INDEX loan_transaction_loan ON loan_transaction (loan_id, transaction_date, id);
CREATE UNIQUE INDEX loan_transaction_external_id ON loan_transaction (external_id) WHERE external_id IS NOT NULL;

-- Nothing is deleted but a schedule being replaced; a transaction only ever gets reversed.
CREATE FUNCTION loan_transaction_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reversed THEN
    RAISE EXCEPTION 'loan transaction % is reversed and cannot change', OLD.id USING ERRCODE = 'check_violation', CONSTRAINT = 'loan_transaction_final';
  END IF;
  IF (NEW.id, NEW.loan_id, NEW.type, NEW.transaction_date, NEW.amount, NEW.principal_portion, NEW.interest_portion, NEW.fee_portion,
      NEW.penalty_portion, NEW.overpayment_portion, NEW.outstanding_after, NEW.payment_type_id, NEW.external_id, NEW.command_id,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.loan_id, OLD.type, OLD.transaction_date, OLD.amount, OLD.principal_portion, OLD.interest_portion, OLD.fee_portion,
      OLD.penalty_portion, OLD.overpayment_portion, OLD.outstanding_after, OLD.payment_type_id, OLD.external_id, OLD.command_id,
      OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'loan transaction % can only be reversed', OLD.id USING ERRCODE = 'check_violation', CONSTRAINT = 'loan_transaction_final';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER loan_transaction_rules BEFORE UPDATE ON loan_transaction FOR EACH ROW EXECUTE FUNCTION loan_transaction_rules();

DO $$
BEGIN
  EXECUTE format('REVOKE DELETE, TRUNCATE ON loan, loan_transaction FROM %I', current_setting('fineract_mod.capability_role'));
  EXECUTE format('REVOKE TRUNCATE ON loan_installment FROM %I', current_setting('fineract_mod.capability_role'));
END;
$$;

-- migrate:down
DROP TRIGGER loan_transaction_rules ON loan_transaction;
DROP FUNCTION loan_transaction_rules();
DROP TABLE loan_transaction;
DROP TABLE loan_installment;
DROP TABLE loan;
