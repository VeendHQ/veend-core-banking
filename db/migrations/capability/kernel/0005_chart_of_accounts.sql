-- Chart of accounts (05-modules/accounting.md FR-ACC-01/02, BR-ACC-02; P3). Financial kernel (L2), so
-- every capability can read it; only kernel commands change it.
--
-- gl_account follows Fineract's acc_gl_account: type 1 ASSET, 2 LIABILITY, 3 EQUITY, 4 INCOME,
-- 5 EXPENSE; usage 1 DETAIL, 2 HEADER; a unique gl_code. Header accounts group, detail accounts carry
-- entries. The hierarchy path is computed by a trigger ('.' for a root, parent path || id || '.'), and
-- recomputed down the tree when an account moves. The trigger also keeps the tree sound, which Fineract
-- does not fully do: a parent must be a header account of the same type, an account cannot move under
-- itself or its own descendant, and a header with children cannot become a detail account.
-- tag_id is Fineract's tag (a code value); codes arrive later, so it stays empty until then.
--
-- The default template (FR-ACC-02) is seeded here, for every tenant whose coaTemplate is
-- 'veend-lending' (the default) and for schemas built without a registered tenant. A tenant provisioned
-- with coaTemplate 'none' starts with an empty chart: the Fineract migration loads its own accounts,
-- keeping their ids. [A] The template's names and codes are placeholders until the production CoA
-- export (D2); its ids are not: veend-tenant creates products with GL ids 5, 6, 7, 8, 9, 10, 19, 24,
-- 30, 31, 32 and 33 (lendlot/index.js:870-881), so each of those ids is a detail account of the type
-- its role needs.
--
-- payment_type.clearing_gl_account_id gets its foreign key now that gl_account exists (BR-ORG-03).

-- migrate:up
CREATE TABLE gl_account (
  id                     BIGSERIAL PRIMARY KEY,
  parent_id              BIGINT    REFERENCES gl_account (id),
  hierarchy              TEXT      NOT NULL,
  gl_code                TEXT      NOT NULL CHECK (length(btrim(gl_code)) BETWEEN 1 AND 45),
  name                   TEXT      NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  type                   SMALLINT  NOT NULL CHECK (type BETWEEN 1 AND 5),
  usage                  SMALLINT  NOT NULL CHECK (usage IN (1, 2)),
  manual_entries_allowed BOOLEAN   NOT NULL DEFAULT true,
  disabled               BOOLEAN   NOT NULL DEFAULT false,
  tag_id                 BIGINT    CHECK (tag_id > 0),
  description            TEXT      CHECK (length(description) <= 500),
  legacy_fineract_id     BIGINT,
  CONSTRAINT gl_account_gl_code_unique UNIQUE (gl_code),
  CONSTRAINT gl_account_legacy_id_unique UNIQUE (legacy_fineract_id),
  CONSTRAINT gl_account_not_own_parent CHECK (parent_id <> id)
);
CREATE INDEX gl_account_parent ON gl_account (parent_id);
CREATE INDEX gl_account_hierarchy ON gl_account (hierarchy text_pattern_ops);
CREATE INDEX gl_account_type_usage ON gl_account (type, usage);

CREATE FUNCTION gl_account_tree() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent RECORD;
  has_children BOOLEAN;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.id <> OLD.id THEN
    RAISE EXCEPTION 'gl_account.id cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.usage = 1 AND OLD.usage = 2 THEN
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.gl_account WHERE parent_id = $1)', TG_TABLE_SCHEMA) INTO has_children USING NEW.id;
    IF has_children THEN
      RAISE EXCEPTION 'GL account % has child accounts; it must stay a header account', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'gl_account_header_has_children';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.type <> OLD.type THEN
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.gl_account WHERE parent_id = $1)', TG_TABLE_SCHEMA) INTO has_children USING NEW.id;
    IF has_children THEN
      RAISE EXCEPTION 'GL account % has child accounts; its type cannot change', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'gl_account_type_fixed';
    END IF;
  END IF;
  IF NEW.parent_id IS NULL THEN
    NEW.hierarchy := '.';
    RETURN NEW;
  END IF;
  EXECUTE format('SELECT hierarchy, type, usage FROM %I.gl_account WHERE id = $1', TG_TABLE_SCHEMA) INTO parent USING NEW.parent_id;
  IF parent IS NULL THEN
    -- A missing parent is left to the foreign key, which reports it.
    NEW.hierarchy := '.?.' || NEW.id || '.';
    RETURN NEW;
  END IF;
  IF parent.usage <> 2 THEN
    RAISE EXCEPTION 'GL account % is a detail account and cannot be a parent', NEW.parent_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'gl_account_parent_header';
  END IF;
  IF parent.type <> NEW.type THEN
    RAISE EXCEPTION 'GL account % is of another type than its parent %', NEW.id, NEW.parent_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'gl_account_parent_type';
  END IF;
  IF TG_OP = 'UPDATE' AND parent.hierarchy LIKE '%.' || NEW.id || '.%' THEN
    RAISE EXCEPTION 'GL account % cannot move under its own descendant %', NEW.id, NEW.parent_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'gl_account_parent_cycle';
  END IF;
  NEW.hierarchy := parent.hierarchy || NEW.id || '.';
  RETURN NEW;
END $$;
CREATE TRIGGER gl_account_tree BEFORE INSERT OR UPDATE ON gl_account FOR EACH ROW EXECUTE FUNCTION gl_account_tree();

-- A moved account's children recompute their paths (each touch fires the trigger above, recursively).
CREATE FUNCTION gl_account_moved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.hierarchy IS DISTINCT FROM OLD.hierarchy THEN
    EXECUTE format('UPDATE %I.gl_account SET parent_id = parent_id WHERE parent_id = $1', TG_TABLE_SCHEMA) USING NEW.id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER gl_account_moved AFTER UPDATE OF parent_id ON gl_account FOR EACH ROW EXECUTE FUNCTION gl_account_moved();

-- The default template, 'veend-lending'. Rows go in id order so each parent exists first.
DO $$
DECLARE
  tenant_key TEXT := substring(current_schema() FROM '^t_(.+)__kernel$');
  template TEXT;
BEGIN
  IF to_regclass('platform.tenant') IS NOT NULL AND tenant_key IS NOT NULL THEN
    EXECUTE 'SELECT config->>''coaTemplate'' FROM platform.tenant WHERE key = $1' INTO template USING tenant_key;
  END IF;
  IF coalesce(template, 'veend-lending') <> 'veend-lending' THEN
    RETURN;
  END IF;
  INSERT INTO gl_account (id, parent_id, hierarchy, gl_code, name, type, usage, manual_entries_allowed) VALUES
    ( 1, NULL, '', '10000', 'Assets',                          1, 2, false),
    ( 2,    1, '', '11000', 'Cash and bank balances',          1, 2, false),
    ( 3,    1, '', '12000', 'Loans and advances',              1, 2, false),
    ( 4,    1, '', '13000', 'Other assets',                    1, 2, false),
    ( 5,    2, '', '11100', 'Bank: operating account',         1, 1, true),   -- FUND_SOURCE
    ( 6,    3, '', '12200', 'Interest receivable',             1, 1, false),  -- INTEREST_RECEIVABLE
    ( 7,    3, '', '12300', 'Penalties receivable',            1, 1, false),  -- PENALTIES_RECEIVABLE
    ( 8,    4, '', '13100', 'Transfers in suspense',           1, 1, false),  -- TRANSFERS_SUSPENSE
    ( 9,    3, '', '12100', 'Loan portfolio',                  1, 1, false),  -- LOAN_PORTFOLIO
    (10,    3, '', '12400', 'Fees receivable',                 1, 1, false),  -- FEES_RECEIVABLE
    (11,    2, '', '11200', 'Cash on hand',                    1, 1, true),
    (12,    4, '', '13200', 'Payment clearing',                1, 1, true),
    (13,    4, '', '13300', 'Prepayments and other assets',    1, 1, true),
    (14, NULL, '', '20000', 'Liabilities',                     2, 2, false),
    (15,   14, '', '21000', 'Other liabilities',               2, 2, false),
    (16,   15, '', '21200', 'Accrued expenses',                2, 1, true),
    (17,   14, '', '22000', 'Borrowings',                      2, 2, false),
    (18,   17, '', '22100', 'Borrowings from funders',         2, 1, true),
    (19,   15, '', '21100', 'Overpayments by borrowers',       2, 1, false),  -- OVERPAYMENT
    (20, NULL, '', '30000', 'Equity',                          3, 2, false),
    (21,   20, '', '31000', 'Share capital',                   3, 1, true),
    (22,   20, '', '32000', 'Retained earnings',               3, 1, true),
    (23, NULL, '', '50000', 'Expenses',                        5, 2, false),
    (24,   23, '', '51000', 'Loans written off',               5, 1, false),  -- LOSSES_WRITTEN_OFF
    (25,   23, '', '52000', 'Provision for loan losses',       5, 1, true),
    (26,   23, '', '53000', 'Staff costs',                     5, 1, true),
    (27,   23, '', '54000', 'Bank charges',                    5, 1, true),
    (28,   23, '', '55000', 'Other operating expenses',        5, 1, true),
    (29, NULL, '', '40000', 'Income',                          4, 2, false),
    (30,   29, '', '41000', 'Interest income on loans',        4, 1, false),  -- INTEREST_ON_LOANS
    (31,   29, '', '43000', 'Penalty income',                  4, 1, false),  -- INCOME_FROM_PENALTIES
    (32,   29, '', '42000', 'Fee income',                      4, 1, false),  -- INCOME_FROM_FEES
    (33,   29, '', '44000', 'Recoveries on loans written off', 4, 1, false),  -- INCOME_FROM_RECOVERY
    (34,   29, '', '45000', 'Other income',                    4, 1, true),
    (35,   20, '', '33000', 'Opening balance contra',          3, 1, true);
  PERFORM setval(pg_get_serial_sequence('gl_account', 'id'), (SELECT max(id) FROM gl_account));
END $$;

ALTER TABLE payment_type
  ADD CONSTRAINT payment_type_clearing_gl_account_fk FOREIGN KEY (clearing_gl_account_id) REFERENCES gl_account (id);

-- migrate:down
ALTER TABLE payment_type DROP CONSTRAINT payment_type_clearing_gl_account_fk;
DROP TABLE gl_account;
DROP FUNCTION gl_account_moved();
DROP FUNCTION gl_account_tree();
