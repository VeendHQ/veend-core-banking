-- Repayment settings (05-modules/loan-transactions.md BR-TXN-02, BR-TXN-07).
--
-- - max-backdate-days now limits repayments too (BR-TXN-02): a repayment dated more than `value` days
--   before the business date waits for a checker (REPAYMENT_LOAN_CHECKER), as a disbursement does.
-- - reversal-window-days [Extension] (BR-TXN-07): undoing or adjusting a repayment dated more than `value`
--   days before the business date waits for a checker (ADJUST_LOAN_CHECKER). Enabled with 30 days;
--   disabled means no window.

-- migrate:up
UPDATE configuration
   SET description = 'A loan disbursement or repayment dated more than this many days before the business date waits for a checker (DISBURSE_LOAN_CHECKER, REPAYMENT_LOAN_CHECKER). Disabled: no limit.'
 WHERE name = 'max-backdate-days';

INSERT INTO configuration (id, name, enabled, value, description) VALUES
  (2, 'reversal-window-days', true, 30,
   'Undoing or adjusting a loan repayment dated more than this many days before the business date waits for a checker (ADJUST_LOAN_CHECKER). Disabled: no window.');

-- migrate:down
DELETE FROM configuration WHERE name = 'reversal-window-days';
UPDATE configuration
   SET description = 'A loan disbursement dated more than this many days before the business date waits for a checker (DISBURSE_LOAN_CHECKER). Disabled: no limit.'
 WHERE name = 'max-backdate-days';
