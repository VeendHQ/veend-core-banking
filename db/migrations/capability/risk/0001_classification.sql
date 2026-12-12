-- Credit risk's classification engine (ADR-011: one classification owner for loans and overdrafts;
-- roadmap "Classification engine"; writeoff-provisioning.md BR-WO-04/04a, regulatory-reporting BR-REG-09).
--
-- 1. Provisioning moves here from lending (it was built there first, lending/0012): its six tables change
--    schema with their data, sequences, indexes and constraints, and change hands from lending's role to
--    this capability's. Their foreign keys to lending's loan_product stay (checked as the tables' owner).
-- 2. The classification classes are provision categories with a days-past-due range [Extension]: the five
--    seeded CBN MFB classes get BR-WO-04's ranges (LOST 91 to 99999, the seeded criteria's "no limit");
--    categories created through the API have none and are not classes. Ranges may not overlap.
-- 3. classification_snapshot: COB's CLASSIFICATION step (slot 50) writes one row per active exposure per
--    COB date: its class, days past due as of that date, and all three exposure amounts (BR-WO-04a), so
--    provisioning, the PAR-by-class report and the CBN 761 return read the same figures.
--    classification_run marks a date's snapshot complete (written by the tenant step after the items), so
--    a date with no exposures still has a snapshot. Daily snapshots are kept 31 days, month-ends always.

-- migrate:up
DO $$
DECLARE
  risk_schema  TEXT := current_schema();
  risk_role    TEXT := current_setting('fineract_mod.capability_role');
  from_schema  TEXT := regexp_replace(current_schema(), '__risk$', '__lending');
  from_role    TEXT := regexp_replace(current_setting('fineract_mod.capability_role'), '__risk$', '__lending');
  t            TEXT;
BEGIN
  IF from_schema = risk_schema OR from_role = risk_role THEN
    RAISE EXCEPTION 'unexpected capability schema %', risk_schema;
  END IF;
  FOREACH t IN ARRAY ARRAY['provision_category', 'provisioning_criteria', 'provisioning_criteria_definition',
                           'provisioning_criteria_product', 'provisioning_entry', 'provisioning_entry_line'] LOOP
    EXECUTE format('ALTER TABLE %I.%I SET SCHEMA %I', from_schema, t, risk_schema);
    EXECUTE format('REVOKE ALL ON %I.%I FROM %I', risk_schema, t, from_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.%I TO %I', risk_schema, t, risk_role);
  END LOOP;
  EXECUTE format('GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %I TO %I', risk_schema, risk_role);
  EXECUTE format('REVOKE TRUNCATE ON %I.provisioning_entry, %I.provisioning_entry_line FROM %I', risk_schema, risk_schema, risk_role);
END $$;

ALTER TABLE provision_category
  ADD COLUMN min_days_past_due INTEGER,
  ADD COLUMN max_days_past_due INTEGER,
  ADD CONSTRAINT provision_category_range CHECK (
    (min_days_past_due IS NULL) = (max_days_past_due IS NULL)
    AND (min_days_past_due IS NULL OR (min_days_past_due >= 0 AND max_days_past_due >= min_days_past_due))
  ),
  ADD CONSTRAINT provision_category_ranges_disjoint EXCLUDE USING gist (int4range(min_days_past_due, max_days_past_due, '[]') WITH &&)
    WHERE (min_days_past_due IS NOT NULL);

UPDATE provision_category c SET min_days_past_due = r.lo, max_days_past_due = r.hi
  FROM (VALUES (1, 0, 0), (2, 1, 30), (3, 31, 60), (4, 61, 90), (5, 91, 99999)) AS r (id, lo, hi)
 WHERE c.id = r.id;

CREATE TABLE classification_snapshot (
  cob_date              DATE          NOT NULL,
  account_kind          TEXT          NOT NULL,
  account_id            BIGINT        NOT NULL,
  product_id            BIGINT        NOT NULL,
  office_id             BIGINT        NOT NULL,
  currency_code         CHAR(3)       NOT NULL,
  days_past_due         INTEGER       NOT NULL CHECK (days_past_due >= 0),
  -- The class (a provision category with a range); null only if the scheme leaves the days uncovered.
  category_id           BIGINT        REFERENCES provision_category (id),
  principal_outstanding NUMERIC(19,6) NOT NULL,
  total_outstanding     NUMERIC(19,6) NOT NULL,
  past_due              NUMERIC(19,6) NOT NULL,
  npa                   BOOLEAN       NOT NULL,
  classified_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  PRIMARY KEY (cob_date, account_kind, account_id)
);
CREATE INDEX classification_snapshot_by_account ON classification_snapshot (account_kind, account_id, cob_date DESC);

CREATE TABLE classification_run (
  cob_date     DATE        PRIMARY KEY,
  accounts     INTEGER     NOT NULL CHECK (accounts >= 0),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON classification_snapshot, classification_run FROM %I', current_setting('fineract_mod.capability_role'));
END $$;

-- migrate:down
DROP TABLE classification_run;
DROP TABLE classification_snapshot;
ALTER TABLE provision_category
  DROP CONSTRAINT provision_category_ranges_disjoint,
  DROP CONSTRAINT provision_category_range,
  DROP COLUMN max_days_past_due,
  DROP COLUMN min_days_past_due;
DO $$
DECLARE
  risk_schema  TEXT := current_schema();
  risk_role    TEXT := current_setting('fineract_mod.capability_role');
  to_schema    TEXT := regexp_replace(current_schema(), '__risk$', '__lending');
  to_role      TEXT := regexp_replace(current_setting('fineract_mod.capability_role'), '__risk$', '__lending');
  t            TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['provision_category', 'provisioning_criteria', 'provisioning_criteria_definition',
                           'provisioning_criteria_product', 'provisioning_entry', 'provisioning_entry_line'] LOOP
    EXECUTE format('REVOKE ALL ON %I.%I FROM %I', risk_schema, t, risk_role);
    EXECUTE format('ALTER TABLE %I.%I SET SCHEMA %I', risk_schema, t, to_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.%I TO %I', to_schema, t, to_role);
  END LOOP;
  EXECUTE format('GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %I TO %I', to_schema, to_role);
  EXECUTE format('REVOKE TRUNCATE ON %I.provisioning_entry, %I.provisioning_entry_line FROM %I', to_schema, to_schema, to_role);
END $$;
