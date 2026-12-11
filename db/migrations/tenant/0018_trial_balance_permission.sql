-- The trial balance report (05-modules/accounting.md FR-ACC-07; `GET /runreports/TrialBalance`).
-- READ_TRIALBALANCE, as the accounting spec's permission list names it; covered by ALL_FUNCTIONS_READ.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('READ_TRIALBALANCE', 'report', 'TRIALBALANCE', 'READ', false);

-- migrate:down
DELETE FROM role_permission WHERE permission_code = 'READ_TRIALBALANCE';
DELETE FROM permission WHERE code = 'READ_TRIALBALANCE';
