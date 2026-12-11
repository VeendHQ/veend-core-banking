-- Undoing a loan write-off (05-modules/loan-transactions.md; Fineract `?command=undowriteoff`):
-- UNDOWRITEOFF_LOAN and its checker code. WRITEOFF_LOAN is seeded with the loan permissions (0002).
-- Neither is granted to a baseline role: veend-tenant writes off no loans; operations staff are granted them
-- through /roles.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('UNDOWRITEOFF_LOAN', 'portfolio', 'LOAN', 'UNDOWRITEOFF', true),
  ('UNDOWRITEOFF_LOAN_CHECKER', 'portfolio', 'LOAN', 'UNDOWRITEOFF_CHECKER', false);

-- migrate:down
DELETE FROM role_permission WHERE permission_code IN ('UNDOWRITEOFF_LOAN', 'UNDOWRITEOFF_LOAN_CHECKER');
DELETE FROM permission WHERE code IN ('UNDOWRITEOFF_LOAN', 'UNDOWRITEOFF_LOAN_CHECKER');
