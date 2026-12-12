-- Credit risk's Loan Classification report (ADR-011 classification engine; `GET /runreports/LoanClassification`
-- [Extension]): READ_LOANCLASSIFICATION, named like the other report codes (0023). ALL_FUNCTIONS_READ
-- covers it.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('READ_LOANCLASSIFICATION', 'report', 'LOANCLASSIFICATION', 'READ', false);

-- migrate:down
DELETE FROM role_permission WHERE permission_code = 'READ_LOANCLASSIFICATION';
DELETE FROM permission WHERE code = 'READ_LOANCLASSIFICATION';
