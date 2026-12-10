-- Charge definitions and loan products (05-modules/charges.md §5, loan-products.md §5; P2). Lending capability.
--
-- - charge: Fineract's m_charge for loans. Ids are Fineract's enum ids (time type, calculation type,
--   payment mode, fee frequency) so compat payloads map directly. Delete is soft (BR-CHG-07): the row
--   stays for loans that snapshot it.
-- - loan_product: the product's identity and status; its terms live in versions (FR-LP-04). Each change
--   to the terms adds a loan_product_version; loans will reference the version they were approved under
--   (BR-LP-05). Versions are never changed or deleted.
-- - loan_product_charge: the charges a product attaches to new loans.
-- - loan_product_gl_mapping: GL account per accounting role (BR-LP-03), optionally per payment type or
--   charge. gl_account_id has no foreign key yet: the chart of accounts arrives with the ledger (P3),
--   whose migration checks every stored id.

-- migrate:up
CREATE TABLE charge (
  id                 BIGSERIAL     PRIMARY KEY,
  name               TEXT          NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  applies_to         SMALLINT      NOT NULL DEFAULT 1 CHECK (applies_to = 1),
  currency_code      CHAR(3)       NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  amount             NUMERIC(19,6) NOT NULL CHECK (amount >= 0),
  time_type          SMALLINT      NOT NULL CHECK (time_type IN (1, 2, 8, 9)),
  calculation_type   SMALLINT      NOT NULL CHECK (calculation_type BETWEEN 1 AND 5),
  payment_mode       SMALLINT      NOT NULL DEFAULT 0 CHECK (payment_mode = 0),
  is_penalty         BOOLEAN       NOT NULL DEFAULT false,
  active             BOOLEAN       NOT NULL DEFAULT true,
  min_cap            NUMERIC(19,6) CHECK (min_cap >= 0),
  max_cap            NUMERIC(19,6) CHECK (max_cap >= 0),
  fee_interval       SMALLINT      CHECK (fee_interval > 0),
  fee_frequency      SMALLINT      CHECK (fee_frequency BETWEEN 0 AND 3),
  legacy_fineract_id BIGINT        UNIQUE,
  deleted            BOOLEAN       NOT NULL DEFAULT false,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CHECK (min_cap IS NULL OR max_cap IS NULL OR min_cap <= max_cap),
  CHECK ((fee_interval IS NULL) = (fee_frequency IS NULL)),
  CHECK (NOT deleted OR NOT active)
);
-- Names are unique among charges that are not deleted.
CREATE UNIQUE INDEX charge_name_unique ON charge (name) WHERE NOT deleted;

CREATE TABLE loan_product (
  id                 BIGSERIAL   PRIMARY KEY,
  name               TEXT        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  short_name         VARCHAR(4)  NOT NULL CHECK (length(btrim(short_name)) BETWEEN 1 AND 4),
  description        TEXT        CHECK (length(description) <= 500),
  external_id        TEXT        UNIQUE CHECK (length(external_id) BETWEEN 1 AND 100),
  legacy_fineract_id BIGINT      UNIQUE,
  is_system          BOOLEAN     NOT NULL DEFAULT false,
  start_date         DATE,
  close_date         DATE,
  current_version    INTEGER     NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (start_date IS NULL OR close_date IS NULL OR start_date <= close_date)
);
CREATE UNIQUE INDEX loan_product_name_unique ON loan_product (name);
CREATE UNIQUE INDEX loan_product_short_name_unique ON loan_product (upper(short_name));

CREATE TABLE loan_product_version (
  product_id BIGINT      NOT NULL REFERENCES loan_product (id),
  version    INTEGER     NOT NULL CHECK (version >= 1),
  terms      JSONB       NOT NULL CHECK (jsonb_typeof(terms) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by TEXT        NOT NULL,
  command_id BIGINT,
  PRIMARY KEY (product_id, version)
);

CREATE TABLE loan_product_charge (
  product_id BIGINT NOT NULL REFERENCES loan_product (id),
  charge_id  BIGINT NOT NULL REFERENCES charge (id),
  PRIMARY KEY (product_id, charge_id)
);
CREATE INDEX loan_product_charge_charge_idx ON loan_product_charge (charge_id);

CREATE TABLE loan_product_gl_mapping (
  id              BIGSERIAL PRIMARY KEY,
  product_id      BIGINT    NOT NULL REFERENCES loan_product (id),
  role            TEXT      NOT NULL CHECK (role ~ '^[A-Z][A-Z_]*$'),
  gl_account_id   BIGINT    NOT NULL CHECK (gl_account_id > 0),
  payment_type_id BIGINT    CHECK (payment_type_id > 0),
  charge_id       BIGINT    REFERENCES charge (id)
);
CREATE UNIQUE INDEX loan_product_gl_mapping_unique
  ON loan_product_gl_mapping (product_id, role, COALESCE(payment_type_id, 0), COALESCE(charge_id, 0));

DO $$ BEGIN
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON loan_product_version FROM %I', current_setting('fineract_mod.capability_role'));
  EXECUTE format('REVOKE DELETE, TRUNCATE ON charge, loan_product FROM %I', current_setting('fineract_mod.capability_role'));
END $$;

-- migrate:down
DROP TABLE loan_product_gl_mapping;
DROP TABLE loan_product_charge;
DROP TABLE loan_product_version;
DROP TABLE loan_product;
DROP TABLE charge;
