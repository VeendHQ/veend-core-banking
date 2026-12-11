-- Interest in suspense (05-modules/writeoff-provisioning.md BR-WO-04c, cob-jobs.md FR-COB-09): while a loan
-- is non-performing (NPA), the interest it owes that was booked as income is held in INTEREST_IN_SUSPENSE (a
-- liability) instead, and goes back to income as it is collected or when the loan performs again. Only the
-- accrual rules book interest before it is paid, so only they suspend it.
--
-- - ACCRUAL_SUSPENDED: a periodic accrual on an NPA loan (Dr receivable, Cr suspense; never income).
-- - INTEREST_SUSPENDED: interest already in income moved to suspense (the loan becomes NPA; upfront-booked
--   interest; a repayment reversed).
-- - INTEREST_SUSPENSE_RELEASED: suspended interest collected or the loan cured: back to income.
-- - WRITEOFF_SUSPENDED: a write-off takes suspended interest off the receivable against the suspense, so it
--   is neither income nor a loss.
--
-- The default chart ('veend-lending') gets account 36 "Interest in suspense" (liability) for products to
-- map; other charts add their own.

-- migrate:up
INSERT INTO posting_rule (accounting_rule, event, part, debit_role, credit_role)
SELECT r.rule, m.event, 'INTEREST', m.debit_role, m.credit_role
FROM (VALUES ('ACCRUAL_PERIODIC'), ('ACCRUAL_UPFRONT')) AS r (rule)
CROSS JOIN (VALUES
  ('ACCRUAL_SUSPENDED',          'INTEREST_RECEIVABLE',  'INTEREST_IN_SUSPENSE'),
  ('INTEREST_SUSPENDED',         'INTEREST_ON_LOANS',    'INTEREST_IN_SUSPENSE'),
  ('INTEREST_SUSPENSE_RELEASED', 'INTEREST_IN_SUSPENSE', 'INTEREST_ON_LOANS'),
  ('WRITEOFF_SUSPENDED',         'INTEREST_IN_SUSPENSE', 'INTEREST_RECEIVABLE')
) AS m (event, debit_role, credit_role);

DO $$
BEGIN
  -- Only the default template's chart, unchanged where account 36 would go.
  IF EXISTS (SELECT 1 FROM gl_account WHERE id = 15 AND gl_code = '21000' AND usage = 2)
     AND NOT EXISTS (SELECT 1 FROM gl_account WHERE id = 36 OR gl_code = '21300') THEN
    INSERT INTO gl_account (id, parent_id, hierarchy, gl_code, name, type, usage, manual_entries_allowed)
    VALUES (36, 15, '', '21300', 'Interest in suspense', 2, 1, false);  -- INTEREST_IN_SUSPENSE
    PERFORM setval(pg_get_serial_sequence('gl_account', 'id'), (SELECT max(id) FROM gl_account));
  END IF;
END $$;

-- migrate:down
DELETE FROM gl_account WHERE id = 36 AND gl_code = '21300'
  AND NOT EXISTS (SELECT 1 FROM journal_line WHERE gl_account_id = 36);
DELETE FROM posting_rule WHERE event IN ('ACCRUAL_SUSPENDED', 'INTEREST_SUSPENDED', 'INTEREST_SUSPENSE_RELEASED', 'WRITEOFF_SUSPENDED');
