-- Non-performing loans (05-modules/cob-jobs.md BR-COB-04, FR-COB-09; Fineract `m_loan.is_npa`): close of
-- business flags an active loan NPA while its oldest overdue instalment is more than the product's
-- `overdueDaysForNPA` days past due, and clears the flag when it no longer is. `npa_since`: the COB date it
-- became NPA.

-- migrate:up
ALTER TABLE loan
  ADD COLUMN npa BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN npa_since DATE,
  ADD CONSTRAINT loan_npa_since CHECK (npa = (npa_since IS NOT NULL));

-- migrate:down
ALTER TABLE loan DROP CONSTRAINT loan_npa_since, DROP COLUMN npa_since, DROP COLUMN npa;
