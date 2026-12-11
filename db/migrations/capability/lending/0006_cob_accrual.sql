-- Periodic accrual by close of business (05-modules/cob-jobs.md BR-COB-05): at most one live accrual
-- transaction (type 10) per loan and date, so a COB step run twice for a date books it once.

-- migrate:up
CREATE UNIQUE INDEX loan_transaction_accrual_once ON loan_transaction (loan_id, transaction_date) WHERE type = 10 AND NOT reversed;

-- migrate:down
DROP INDEX loan_transaction_accrual_once;
