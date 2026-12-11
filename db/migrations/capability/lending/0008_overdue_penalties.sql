-- Overdue penalties (05-modules/charges.md BR-CHG-05, cob-jobs.md BR-COB-06; Fineract
-- `m_loan_overdue_installment_charge` and `m_loan_charge` for overdue-instalment charges).
--
-- - loan_overdue_charge: one row per penalty close of business applied: the charge, the overdue instalment
--   that drew it and the occurrence (1, then 2, 3, ... for a recurring charge), its date and amount, and
--   the instalment it was added to (the one whose period holds the date). Unique per (loan, charge,
--   instalment, occurrence) while active, so a COB run twice applies it once. Undoing the disbursement
--   deactivates them with the schedule. `accrual_transaction_id`: the accrual (type 10) that booked it as
--   income; for ACCRUAL_PERIODIC loans the day's periodic accrual books it.
-- - loan_installment.additional: an instalment added after maturity to carry penalties dated after the last
--   due date (Fineract's additional instalment); its due date moves to the latest such penalty.

-- migrate:up
ALTER TABLE loan_installment ADD COLUMN additional BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE loan_overdue_charge (
  id                     BIGSERIAL     PRIMARY KEY,
  loan_id                BIGINT        NOT NULL REFERENCES loan (id),
  charge_id              BIGINT        NOT NULL REFERENCES charge (id),
  installment_number     SMALLINT      NOT NULL CHECK (installment_number > 0),
  occurrence             SMALLINT      NOT NULL CHECK (occurrence > 0),
  charge_date            DATE          NOT NULL,
  applied_to_installment SMALLINT      NOT NULL CHECK (applied_to_installment > 0),
  amount                 NUMERIC(19,6) NOT NULL CHECK (amount > 0),
  cob_date               DATE          NOT NULL,
  accrual_transaction_id BIGINT        REFERENCES loan_transaction (id),
  active                 BOOLEAN       NOT NULL DEFAULT true,
  command_id             BIGINT        NOT NULL,
  created_at             TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX loan_overdue_charge_once ON loan_overdue_charge (loan_id, charge_id, installment_number, occurrence) WHERE active;
CREATE INDEX loan_overdue_charge_by_loan ON loan_overdue_charge (loan_id);

DO $$
BEGIN
  EXECUTE format('REVOKE DELETE, TRUNCATE ON loan_overdue_charge FROM %I', current_setting('fineract_mod.capability_role'));
END $$;

-- migrate:down
DROP TABLE loan_overdue_charge;
ALTER TABLE loan_installment DROP COLUMN additional;
