-- Repayment adjustments (processing §2 step 3; 05-modules/loan-transactions.md FR-TXN-04).
--
-- When a backdated repayment or a reversal changes how a later repayment is allocated, the lifecycle posts
-- the difference only: the parts that grew as a REPAYMENT, and the parts that shrank as a
-- REPAYMENT_ADJUSTMENT, the exact mirror of REPAYMENT. Both name the repayment as their source, so
-- reversing the repayment later reverses its adjustments too. The fund-source lines of the two entries
-- cancel, because a repayment's amount never changes.
--
-- The mirror is taken from the latest REPAYMENT rules, so it stays in step with the matrix finance signs off.

-- migrate:up
INSERT INTO posting_rule (accounting_rule, event, part, debit_role, credit_role)
SELECT r.accounting_rule, 'REPAYMENT_ADJUSTMENT', r.part, r.credit_role, r.debit_role
  FROM posting_rule r
 WHERE r.event = 'REPAYMENT'
   AND r.version = (SELECT max(v.version) FROM posting_rule v
                     WHERE v.accounting_rule = r.accounting_rule AND v.event = r.event AND v.part = r.part);

-- migrate:down
DELETE FROM posting_rule WHERE event = 'REPAYMENT_ADJUSTMENT';
