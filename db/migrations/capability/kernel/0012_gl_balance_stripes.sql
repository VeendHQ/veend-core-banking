-- gl_balance stripes per transaction, and more of them (BR-ACC-05; cob-jobs.md §13 NFR-COB-01).
--
-- Close of business posts every loan's accrual to the same few GL accounts, and each item's transaction
-- holds the stripe rows it updated until it commits. Two findings from the performance run (scripts/perf):
-- - With the stripe taken from the journal entry (entry id mod 8), a transaction that posts two entries
--   (the accrual, then moving a non-performing loan's interest to suspense) updates the same account on two
--   stripes; two such items lock them in opposite orders and deadlock (83 of 20,000 loans on the day the
--   loans went NPA).
-- - With 8 stripes, 24 items in flight queued on them.
-- So the stripe is now the transaction's (its id mod 64): every balance a transaction moves is on one
-- stripe, and two transactions meet only when they share one (1 in 64). Readers already sum the stripes.

-- migrate:up
ALTER TABLE gl_balance DROP CONSTRAINT gl_balance_stripe_check;
ALTER TABLE gl_balance ADD CONSTRAINT gl_balance_stripe_check CHECK (stripe BETWEEN 0 AND 63);

CREATE OR REPLACE FUNCTION gl_balance_apply() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  EXECUTE format(
    'INSERT INTO %1$I.gl_balance AS b (gl_account_id, office_id, currency_code, stripe, balance)
       SELECT $1, e.office_id, e.currency_code, (pg_current_xact_id()::text::bigint %% 64)::smallint, $2 FROM %1$I.journal_entry e WHERE e.id = $3
     ON CONFLICT (gl_account_id, office_id, currency_code, stripe) DO UPDATE SET balance = b.balance + EXCLUDED.balance',
    TG_TABLE_SCHEMA) USING NEW.gl_account_id, NEW.debit - NEW.credit, NEW.entry_id;
  RETURN NULL;
END $$;

-- migrate:down
CREATE OR REPLACE FUNCTION gl_balance_apply() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  EXECUTE format(
    'INSERT INTO %1$I.gl_balance AS b (gl_account_id, office_id, currency_code, stripe, balance)
       SELECT $1, e.office_id, e.currency_code, (e.id %% 8)::smallint, $2 FROM %1$I.journal_entry e WHERE e.id = $3
     ON CONFLICT (gl_account_id, office_id, currency_code, stripe) DO UPDATE SET balance = b.balance + EXCLUDED.balance',
    TG_TABLE_SCHEMA) USING NEW.gl_account_id, NEW.debit - NEW.credit, NEW.entry_id;
  RETURN NULL;
END $$;

-- Fold stripes 8..63 back into 0..7 (same account, office and currency; the sums are unchanged).
INSERT INTO gl_balance AS b (gl_account_id, office_id, currency_code, stripe, balance)
SELECT gl_account_id, office_id, currency_code, (stripe % 8)::smallint, sum(balance)
  FROM gl_balance WHERE stripe >= 8 GROUP BY gl_account_id, office_id, currency_code, stripe % 8
ON CONFLICT (gl_account_id, office_id, currency_code, stripe) DO UPDATE SET balance = b.balance + EXCLUDED.balance;
DELETE FROM gl_balance WHERE stripe >= 8;
ALTER TABLE gl_balance DROP CONSTRAINT gl_balance_stripe_check;
ALTER TABLE gl_balance ADD CONSTRAINT gl_balance_stripe_check CHECK (stripe BETWEEN 0 AND 7);
