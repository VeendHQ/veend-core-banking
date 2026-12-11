-- Interest waivers and overpayment refunds (05-modules/loan-transactions.md FR-TXN-06, FR-TXN-07): Fineract's
-- codes WAIVEINTERESTPORTION_LOAN (`?command=waiveinterest`) and CREDITBALANCEREFUND_LOAN
-- (`?command=creditBalanceRefund`), each with its *_CHECKER code. Neither is granted to a baseline role:
-- veend-tenant does neither (compat T1-T2); operations staff are granted them through /roles.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('WAIVEINTERESTPORTION_LOAN', 'portfolio', 'LOAN', 'WAIVEINTERESTPORTION', true),
  ('CREDITBALANCEREFUND_LOAN', 'portfolio', 'LOAN', 'CREDITBALANCEREFUND', true),
  ('WAIVEINTERESTPORTION_LOAN_CHECKER', 'portfolio', 'LOAN', 'WAIVEINTERESTPORTION_CHECKER', false),
  ('CREDITBALANCEREFUND_LOAN_CHECKER', 'portfolio', 'LOAN', 'CREDITBALANCEREFUND_CHECKER', false);

-- migrate:down
DELETE FROM role_permission WHERE permission_code IN ('WAIVEINTERESTPORTION_LOAN', 'CREDITBALANCEREFUND_LOAN', 'WAIVEINTERESTPORTION_LOAN_CHECKER', 'CREDITBALANCEREFUND_LOAN_CHECKER');
DELETE FROM permission WHERE code IN ('WAIVEINTERESTPORTION_LOAN', 'CREDITBALANCEREFUND_LOAN', 'WAIVEINTERESTPORTION_LOAN_CHECKER', 'CREDITBALANCEREFUND_LOAN_CHECKER');
