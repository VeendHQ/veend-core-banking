-- Repayments, replay and reversal (05-modules/loan-transactions.md FR-TXN-01..05, BR-TXN-06..08;
-- processing §2).
--
-- A backdated repayment or a reversal re-allocates the loan's later repayments. A transaction keeps its id,
-- date, amount, payment type and external id for good, so callers that stored its id can still reverse it.
-- Only its allocation (the portions and the principal outstanding after it) may change, and only by a
-- replay that bumps allocation_version and names its command. The allocation it had before is kept in
-- loan_transaction_reallocation, written by the trigger, so every allocation a transaction ever had can be
-- read back. Its journal entries are never edited: the replay posts the difference (kernel migration 0008).
--
-- [A version] Fineract 1.9 instead reverses a re-allocated transaction and books a new one with a new id.

-- migrate:up
ALTER TABLE loan_transaction
  ADD COLUMN allocation_version     INTEGER NOT NULL DEFAULT 1 CHECK (allocation_version > 0),
  ADD COLUMN reallocated_by_command BIGINT,
  ADD CONSTRAINT loan_transaction_reallocated CHECK ((allocation_version = 1) = (reallocated_by_command IS NULL)),
  ADD CONSTRAINT loan_transaction_portions CHECK (
    principal_portion + interest_portion + fee_portion + penalty_portion + overpayment_portion <= amount);

CREATE TABLE loan_transaction_reallocation (
  transaction_id      BIGINT        NOT NULL REFERENCES loan_transaction (id),
  -- The version this row held; the transaction now has a later one.
  allocation_version  INTEGER       NOT NULL CHECK (allocation_version > 0),
  principal_portion   NUMERIC(19,6) NOT NULL,
  interest_portion    NUMERIC(19,6) NOT NULL,
  fee_portion         NUMERIC(19,6) NOT NULL,
  penalty_portion     NUMERIC(19,6) NOT NULL,
  overpayment_portion NUMERIC(19,6) NOT NULL,
  outstanding_after   NUMERIC(19,6) NOT NULL,
  -- The command that replaced this allocation.
  replaced_by_command BIGINT        NOT NULL,
  replaced_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  PRIMARY KEY (transaction_id, allocation_version)
);

CREATE OR REPLACE FUNCTION loan_transaction_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reversed THEN
    RAISE EXCEPTION 'loan transaction % is reversed and cannot change', OLD.id USING ERRCODE = 'check_violation', CONSTRAINT = 'loan_transaction_final';
  END IF;
  -- What a transaction is never changes.
  IF (NEW.id, NEW.loan_id, NEW.type, NEW.transaction_date, NEW.amount, NEW.payment_type_id, NEW.external_id, NEW.command_id,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.loan_id, OLD.type, OLD.transaction_date, OLD.amount, OLD.payment_type_id, OLD.external_id, OLD.command_id,
      OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'loan transaction % can only be reversed or re-allocated', OLD.id USING ERRCODE = 'check_violation', CONSTRAINT = 'loan_transaction_final';
  END IF;
  IF (NEW.principal_portion, NEW.interest_portion, NEW.fee_portion, NEW.penalty_portion, NEW.overpayment_portion, NEW.outstanding_after,
      NEW.allocation_version, NEW.reallocated_by_command)
     IS DISTINCT FROM
     (OLD.principal_portion, OLD.interest_portion, OLD.fee_portion, OLD.penalty_portion, OLD.overpayment_portion, OLD.outstanding_after,
      OLD.allocation_version, OLD.reallocated_by_command) THEN
    IF NEW.reversed THEN
      RAISE EXCEPTION 'loan transaction % cannot be re-allocated and reversed at once', OLD.id USING ERRCODE = 'check_violation', CONSTRAINT = 'loan_transaction_final';
    END IF;
    IF NEW.allocation_version <> OLD.allocation_version + 1 OR NEW.reallocated_by_command IS NULL THEN
      RAISE EXCEPTION 'loan transaction % is re-allocated only as a new allocation version by a command', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'loan_transaction_final';
    END IF;
    INSERT INTO loan_transaction_reallocation (transaction_id, allocation_version, principal_portion, interest_portion, fee_portion,
                                               penalty_portion, overpayment_portion, outstanding_after, replaced_by_command)
    VALUES (OLD.id, OLD.allocation_version, OLD.principal_portion, OLD.interest_portion, OLD.fee_portion, OLD.penalty_portion,
            OLD.overpayment_portion, OLD.outstanding_after, NEW.reallocated_by_command);
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON loan_transaction_reallocation FROM %I', current_setting('fineract_mod.capability_role'));
END;
$$;

-- migrate:down
CREATE OR REPLACE FUNCTION loan_transaction_rules() RETURNS trigger LANGUAGE plpgsql AS $$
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
DROP TABLE loan_transaction_reallocation;
ALTER TABLE loan_transaction
  DROP CONSTRAINT loan_transaction_portions,
  DROP CONSTRAINT loan_transaction_reallocated,
  DROP COLUMN reallocated_by_command,
  DROP COLUMN allocation_version;
