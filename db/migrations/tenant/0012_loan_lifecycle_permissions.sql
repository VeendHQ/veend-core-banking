-- The loan lifecycle's remaining permissions (05-modules/loan-lifecycle.md §10, P3): WITHDRAW_LOAN for
-- `?command=withdrawnByApplicant` and DISBURSALUNDO_LOAN for `?command=undodisbursal`, Fineract's codes,
-- each with its *_CHECKER code. Neither is granted to SERVICE_LENDING: veend-tenant never withdraws an
-- application or undoes a disbursal (compat L1-L10); operations staff do.
--
-- SERVICE_LENDING (veend-tenant) gets UPDATE_LOAN, which writing a loan's datatable rows needs (compat L10,
-- PUT /datatables/loandata/{loanId}); here as well as in the baseline seed, for tenants provisioned before.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('WITHDRAW_LOAN', 'portfolio', 'LOAN', 'WITHDRAW', true),
  ('DISBURSALUNDO_LOAN', 'portfolio', 'LOAN', 'DISBURSALUNDO', true),
  ('WITHDRAW_LOAN_CHECKER', 'portfolio', 'LOAN', 'WITHDRAW_CHECKER', false),
  ('DISBURSALUNDO_LOAN_CHECKER', 'portfolio', 'LOAN', 'DISBURSALUNDO_CHECKER', false);

INSERT INTO role_permission (role_id, permission_code)
SELECT id, 'UPDATE_LOAN' FROM role WHERE name = 'SERVICE_LENDING'
ON CONFLICT DO NOTHING;

-- migrate:down
DELETE FROM role_permission WHERE permission_code = 'UPDATE_LOAN' AND role_id IN (SELECT id FROM role WHERE name = 'SERVICE_LENDING');
DELETE FROM role_permission WHERE permission_code IN ('WITHDRAW_LOAN', 'DISBURSALUNDO_LOAN', 'WITHDRAW_LOAN_CHECKER', 'DISBURSALUNDO_LOAN_CHECKER');
DELETE FROM permission WHERE code IN ('WITHDRAW_LOAN', 'DISBURSALUNDO_LOAN', 'WITHDRAW_LOAN_CHECKER', 'DISBURSALUNDO_LOAN_CHECKER');
