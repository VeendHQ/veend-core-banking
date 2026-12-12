-- The allowance account provisioning credits (05-modules/writeoff-provisioning.md FR-WO-05/06).
--
-- On the default chart (`veend-lending`): 12900 "Allowance for loan losses", a contra-asset under 12000
-- "Loans and advances", as IFRS presents the allowance netted against the loans. Fineract calls the
-- account a provisioning criteria credits its "liability account"; a tenant whose policy books it as a
-- liability names a liability account in its criteria instead. Not open to manual entries: only
-- provisioning runs move it.

-- migrate:up
DO $$
BEGIN
  -- Only the default template's chart, unchanged where account 37 would go.
  IF EXISTS (SELECT 1 FROM gl_account WHERE id = 3 AND gl_code = '12000' AND usage = 2)
     AND NOT EXISTS (SELECT 1 FROM gl_account WHERE id = 37 OR gl_code = '12900') THEN
    INSERT INTO gl_account (id, parent_id, hierarchy, gl_code, name, type, usage, manual_entries_allowed)
    VALUES (37, 3, '', '12900', 'Allowance for loan losses', 1, 1, false);
    PERFORM setval(pg_get_serial_sequence('gl_account', 'id'), (SELECT max(id) FROM gl_account));
  END IF;
END $$;

-- migrate:down
DELETE FROM gl_account WHERE id = 37 AND gl_code = '12900'
  AND NOT EXISTS (SELECT 1 FROM journal_line WHERE gl_account_id = 37);
