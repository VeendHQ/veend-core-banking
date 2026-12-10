-- The schedule calculation's permission (05-modules/loan-schedule-engine.md §10, P2): CALCULATE_LOANSCHEDULE
-- for POST /loans?command=calculateLoanSchedule (compat L2). It is a query, not a command, so it has no
-- maker-checker variant. Fineract 1.9 checks no permission for this call (only that the caller is
-- signed in); the spec's code keeps it under role control.
--
-- SERVICE_LENDING (veend-tenant) is granted it here as well as in the baseline seed, so tenants
-- provisioned before this migration need no re-provisioning.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker)
VALUES ('CALCULATE_LOANSCHEDULE', 'portfolio', 'LOANSCHEDULE', 'CALCULATE', false);

INSERT INTO role_permission (role_id, permission_code)
SELECT id, 'CALCULATE_LOANSCHEDULE' FROM role WHERE name = 'SERVICE_LENDING'
ON CONFLICT DO NOTHING;

-- migrate:down
DELETE FROM role_permission WHERE permission_code = 'CALCULATE_LOANSCHEDULE';
DELETE FROM permission WHERE code = 'CALCULATE_LOANSCHEDULE';
