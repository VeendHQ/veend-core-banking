-- Arrears and delinquency (05-modules/cob-jobs.md FR-COB-07, BR-COB-01..03; Fineract's delinquency
-- ranges, buckets and loan delinquency tags).
--
-- - delinquency_range: a band of delinquent days (`minimum_age_days` from 1; no maximum for the last).
-- - delinquency_bucket: a set of non-overlapping ranges; a loan product names one. The seeded bucket is
--   the CBN MFB prudential classification (BR-WO-04): PASS_AND_WATCH 1-30, SUBSTANDARD 31-60, DOUBTFUL
--   61-90, LOST 91 and over. Performing (0 days) is no range, as in Fineract. It is the default for
--   products created without `delinquencyBucketId`, and existing products are given it.
-- - loan_delinquency: each loan's arrears as last classified (by COB or after a command on it).
-- - loan_delinquency_tag: the history of a loan's ranges (Fineract's m_loan_delinquency_tag_history);
--   at most one open (not lifted) tag per loan.

-- migrate:up
CREATE TABLE delinquency_range (
  id               BIGSERIAL   PRIMARY KEY,
  classification   TEXT        NOT NULL CHECK (length(btrim(classification)) BETWEEN 1 AND 100),
  minimum_age_days INTEGER     NOT NULL CHECK (minimum_age_days >= 1),
  maximum_age_days INTEGER     CHECK (maximum_age_days >= minimum_age_days),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX delinquency_range_classification ON delinquency_range (classification);

CREATE TABLE delinquency_bucket (
  id         BIGSERIAL   PRIMARY KEY,
  name       TEXT        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  -- The bucket new products get when they name none (at most one).
  is_default BOOLEAN     NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX delinquency_bucket_name ON delinquency_bucket (name);
CREATE UNIQUE INDEX delinquency_bucket_one_default ON delinquency_bucket (is_default) WHERE is_default;

CREATE TABLE delinquency_bucket_range (
  bucket_id BIGINT NOT NULL REFERENCES delinquency_bucket (id) ON DELETE CASCADE,
  range_id  BIGINT NOT NULL REFERENCES delinquency_range (id),
  PRIMARY KEY (bucket_id, range_id)
);
CREATE INDEX delinquency_bucket_range_by_range ON delinquency_bucket_range (range_id);

ALTER TABLE loan_product ADD COLUMN delinquency_bucket_id BIGINT REFERENCES delinquency_bucket (id);
CREATE INDEX loan_product_by_delinquency_bucket ON loan_product (delinquency_bucket_id);

INSERT INTO delinquency_range (id, classification, minimum_age_days, maximum_age_days) VALUES
  (1, 'PASS_AND_WATCH', 1, 30),
  (2, 'SUBSTANDARD', 31, 60),
  (3, 'DOUBTFUL', 61, 90),
  (4, 'LOST', 91, NULL);
INSERT INTO delinquency_bucket (id, name, is_default) VALUES (1, 'CBN MFB prudential', true);
INSERT INTO delinquency_bucket_range (bucket_id, range_id) VALUES (1, 1), (1, 2), (1, 3), (1, 4);
SELECT setval(pg_get_serial_sequence('delinquency_range', 'id'), 4);
SELECT setval(pg_get_serial_sequence('delinquency_bucket', 'id'), 1);
UPDATE loan_product SET delinquency_bucket_id = 1;

CREATE TABLE loan_delinquency (
  loan_id            BIGINT        PRIMARY KEY REFERENCES loan (id),
  -- The business date the loan was classified as of: COB for date D classifies as of D + 1, as Fineract's
  -- COB step does, so an instalment due on D is 1 day past due.
  as_of              DATE          NOT NULL,
  past_due_days      INTEGER       NOT NULL CHECK (past_due_days >= 0),
  -- Past-due days less the product's graceOnArrearsAgeing; what the range is looked up by.
  delinquent_days    INTEGER       NOT NULL CHECK (delinquent_days >= 0 AND delinquent_days <= past_due_days),
  overdue_since      DATE,
  overdue_principal  NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (overdue_principal >= 0),
  overdue_interest   NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (overdue_interest >= 0),
  overdue_fee        NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (overdue_fee >= 0),
  overdue_penalty    NUMERIC(19,6) NOT NULL DEFAULT 0 CHECK (overdue_penalty >= 0),
  range_id           BIGINT        REFERENCES delinquency_range (id),
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CHECK ((past_due_days = 0) = (overdue_since IS NULL)),
  CHECK (range_id IS NULL OR delinquent_days > 0)
);
CREATE INDEX loan_delinquency_by_range ON loan_delinquency (range_id) WHERE range_id IS NOT NULL;

CREATE TABLE loan_delinquency_tag (
  id         BIGSERIAL   PRIMARY KEY,
  loan_id    BIGINT      NOT NULL REFERENCES loan (id),
  range_id   BIGINT      NOT NULL REFERENCES delinquency_range (id),
  added_on   DATE        NOT NULL,
  lifted_on  DATE        CHECK (lifted_on >= added_on),
  command_id BIGINT      NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX loan_delinquency_tag_by_loan ON loan_delinquency_tag (loan_id, added_on DESC, id DESC);
CREATE UNIQUE INDEX loan_delinquency_tag_open ON loan_delinquency_tag (loan_id) WHERE lifted_on IS NULL;
CREATE INDEX loan_delinquency_tag_by_range ON loan_delinquency_tag (range_id);

DO $$
BEGIN
  -- The tag history is a record: tags are lifted (an UPDATE), never deleted.
  EXECUTE format('REVOKE DELETE, TRUNCATE ON loan_delinquency_tag FROM %I', current_setting('fineract_mod.capability_role'));
  EXECUTE format('REVOKE DELETE, TRUNCATE ON loan_delinquency FROM %I', current_setting('fineract_mod.capability_role'));
END $$;

-- migrate:down
DROP TABLE loan_delinquency_tag;
DROP TABLE loan_delinquency;
ALTER TABLE loan_product DROP COLUMN delinquency_bucket_id;
DROP TABLE delinquency_bucket_range;
DROP TABLE delinquency_bucket;
DROP TABLE delinquency_range;
