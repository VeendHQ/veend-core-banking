-- Recovery payments on written-off loans (05-modules/writeoff-provisioning.md FR-WO-03, BR-WO-02;
-- Fineract `?command=recoverypayment`).
--
-- - RECOVERYPAYMENT_LOAN and its checker code. Not granted to a baseline role: operations staff book
--   recoveries, and are granted it through /roles.
-- - route-repayments-to-recovery [Extension] (BR-WO-02): when enabled, a repayment on a written-off loan is
--   booked as a recovery instead of refused, because veend-tenant's collection jobs (Remita deductions)
--   keep sending repayments after a write-off. Enabled by default, as the spec recommends. On/off only.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('RECOVERYPAYMENT_LOAN', 'portfolio', 'LOAN', 'RECOVERYPAYMENT', true),
  ('RECOVERYPAYMENT_LOAN_CHECKER', 'portfolio', 'LOAN', 'RECOVERYPAYMENT_CHECKER', false);

INSERT INTO configuration (id, name, enabled, value, description) VALUES
  (3, 'route-repayments-to-recovery', true, NULL,
   'A repayment on a written-off loan is booked as a recovery payment instead of being refused. On or off; takes no value.');

-- migrate:down
DELETE FROM configuration WHERE name = 'route-repayments-to-recovery';
DELETE FROM role_permission WHERE permission_code IN ('RECOVERYPAYMENT_LOAN', 'RECOVERYPAYMENT_LOAN_CHECKER');
DELETE FROM permission WHERE code IN ('RECOVERYPAYMENT_LOAN', 'RECOVERYPAYMENT_LOAN_CHECKER');
