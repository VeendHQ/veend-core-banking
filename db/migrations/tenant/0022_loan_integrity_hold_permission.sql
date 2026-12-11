-- Releasing a loan's integrity hold (05-modules/cob-jobs.md BR-COB-07) [Extension]:
-- RELEASEINTEGRITYHOLD_LOAN and its checker code. A release always waits for a checker. No baseline role
-- holds them: operations staff are granted them through /roles.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('RELEASEINTEGRITYHOLD_LOAN', 'portfolio', 'LOAN', 'RELEASEINTEGRITYHOLD', true),
  ('RELEASEINTEGRITYHOLD_LOAN_CHECKER', 'portfolio', 'LOAN', 'RELEASEINTEGRITYHOLD_CHECKER', false);

-- migrate:down
DELETE FROM role_permission WHERE permission_code IN ('RELEASEINTEGRITYHOLD_LOAN', 'RELEASEINTEGRITYHOLD_LOAN_CHECKER');
DELETE FROM permission WHERE code IN ('RELEASEINTEGRITYHOLD_LOAN', 'RELEASEINTEGRITYHOLD_LOAN_CHECKER');
