-- Loan product GL mappings reference real accounts now that the chart of accounts exists
-- (capability/kernel/0005, 05-modules/loan-products.md BR-LP-03). Adding the key checks every stored id:
-- the migration fails, naming the mapping, if one points at no account. A mapped account cannot be
-- deleted; the kernel's GL account commands also refuse to disable it or change its type or usage
-- while a product uses it (accounting BR-ACC-06).

-- migrate:up
ALTER TABLE loan_product_gl_mapping
  ADD CONSTRAINT loan_product_gl_mapping_gl_account_fk FOREIGN KEY (gl_account_id) REFERENCES gl_account (id);
CREATE INDEX loan_product_gl_mapping_gl_account ON loan_product_gl_mapping (gl_account_id);

-- migrate:down
DROP INDEX loan_product_gl_mapping_gl_account;
ALTER TABLE loan_product_gl_mapping DROP CONSTRAINT loan_product_gl_mapping_gl_account_fk;
