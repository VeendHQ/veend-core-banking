-- Organisation reference data (05-modules/organisation.md, P1): offices, staff, currencies, payment
-- types, holidays and working days. Financial kernel (L2), so every capability reads it.
--
-- Office hierarchy (FR-ORG-01, BR-ORG-02): the head office is the only root, hierarchy '.'; a child's
-- path is parent.hierarchy || id || '.'. A trigger computes the path, so no caller can write a wrong
-- one, and refuses to move an office (change its parent) once it has child offices or staff.
-- Currencies (FR-ORG-03): seeded with the ISO list Money knows (src/platform/money/iso-currencies.ts; a
-- test checks they agree). The application may only switch them on and off.
-- Payment types (FR-ORG-04): the rails are seeded in a fixed order, so ids are stable per tenant
-- (veend-tenant sends paymentTypeId 1 for MANUAL). [A] The clearing GL account (BR-ORG-03) gets its
-- foreign key and ASSET check when gl_account exists (P3); until then the column stays empty.
-- Holidays and working days (FR-ORG-05) feed the due-date adjustment (FR-ORG-06,
-- src/kernel/organisation/calendar.ts). A holiday is deleted by status, as in Fineract.

-- migrate:up
CREATE TABLE office (
  id                 BIGSERIAL PRIMARY KEY,
  parent_id          BIGINT    REFERENCES office (id),
  hierarchy          TEXT      NOT NULL,
  name               TEXT      NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 50),
  external_id        TEXT      CHECK (length(external_id) BETWEEN 1 AND 100),
  opening_date       DATE      NOT NULL,
  legacy_fineract_id BIGINT,
  CONSTRAINT office_name_unique UNIQUE (name),
  CONSTRAINT office_external_id_unique UNIQUE (external_id),
  CONSTRAINT office_legacy_id_unique UNIQUE (legacy_fineract_id),
  CONSTRAINT office_not_own_parent CHECK (parent_id <> id),
  CONSTRAINT office_root_path CHECK ((parent_id IS NULL) = (hierarchy = '.'))
);
-- One head office per tenant.
CREATE UNIQUE INDEX office_one_root ON office ((true)) WHERE parent_id IS NULL;
CREATE INDEX office_parent ON office (parent_id);
CREATE INDEX office_hierarchy ON office (hierarchy text_pattern_ops);

CREATE TABLE staff (
  id                 BIGSERIAL PRIMARY KEY,
  office_id          BIGINT    NOT NULL REFERENCES office (id),
  firstname          TEXT      NOT NULL CHECK (length(btrim(firstname)) BETWEEN 1 AND 50),
  lastname           TEXT      NOT NULL CHECK (length(btrim(lastname)) BETWEEN 1 AND 50),
  display_name       TEXT      GENERATED ALWAYS AS (lastname || ', ' || firstname) STORED,
  mobile_no          TEXT      CHECK (length(mobile_no) <= 50),
  email              TEXT      CHECK (length(email) <= 100),
  is_loan_officer    BOOLEAN   NOT NULL DEFAULT false,
  active             BOOLEAN   NOT NULL DEFAULT true,
  joining_date       DATE,
  external_id        TEXT      CHECK (length(external_id) BETWEEN 1 AND 100),
  legacy_fineract_id BIGINT,
  -- [A] Fineract keeps m_staff.display_name unique across the tenant; unverified against D12.
  CONSTRAINT staff_display_name_unique UNIQUE (display_name),
  CONSTRAINT staff_external_id_unique UNIQUE (external_id),
  CONSTRAINT staff_legacy_id_unique UNIQUE (legacy_fineract_id)
);
CREATE INDEX staff_office ON staff (office_id);

CREATE FUNCTION office_hierarchy() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_path TEXT;
  in_use BOOLEAN;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id THEN
      RAISE EXCEPTION 'office.id cannot change' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id THEN
      NEW.hierarchy := OLD.hierarchy;
      RETURN NEW;
    END IF;
    IF OLD.parent_id IS NULL THEN
      RAISE EXCEPTION 'The head office cannot be given a parent'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'office_root_fixed';
    END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %1$I.office WHERE parent_id = $1) OR EXISTS (SELECT 1 FROM %1$I.staff WHERE office_id = $1)',
                   TG_TABLE_SCHEMA)
      INTO in_use USING OLD.id;
    IF in_use THEN
      RAISE EXCEPTION 'Office % has child offices or staff; its place in the hierarchy cannot change', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'office_hierarchy_fixed';
    END IF;
  END IF;
  IF NEW.parent_id IS NULL THEN
    NEW.hierarchy := '.';
  ELSE
    EXECUTE format('SELECT hierarchy FROM %I.office WHERE id = $1', TG_TABLE_SCHEMA) INTO parent_path USING NEW.parent_id;
    -- A missing parent is left to the foreign key, which reports it.
    NEW.hierarchy := coalesce(parent_path, '.?.') || NEW.id || '.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER office_hierarchy BEFORE INSERT OR UPDATE ON office FOR EACH ROW EXECUTE FUNCTION office_hierarchy();

-- FR-ORG-01: the head office, id 1. [A] Fineract seeds 2009-01-01; the tenant may change the date.
INSERT INTO office (parent_id, hierarchy, name, opening_date) VALUES (NULL, '.', 'Head Office', DATE '2009-01-01');

CREATE TABLE currency (
  code                 CHAR(3)  PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
  name                 TEXT     NOT NULL,
  digits_after_decimal SMALLINT NOT NULL CHECK (digits_after_decimal BETWEEN 0 AND 6),
  in_multiples_of      SMALLINT CHECK (in_multiples_of >= 0),
  display_symbol       TEXT,
  enabled              BOOLEAN  NOT NULL DEFAULT false
);
INSERT INTO currency (code, name, digits_after_decimal, display_symbol) VALUES
  ('AED', 'UAE Dirham', 2, 'د.إ'),
  ('AUD', 'Australian Dollar', 2, 'A$'),
  ('BHD', 'Bahraini Dinar', 3, 'BD'),
  ('BRL', 'Brazilian Real', 2, 'R$'),
  ('CAD', 'Canadian Dollar', 2, 'CA$'),
  ('CHF', 'Swiss Franc', 2, 'CHF'),
  ('CNY', 'Yuan Renminbi', 2, '¥'),
  ('DKK', 'Danish Krone', 2, 'kr'),
  ('EGP', 'Egyptian Pound', 2, 'E£'),
  ('ETB', 'Ethiopian Birr', 2, 'Br'),
  ('EUR', 'Euro', 2, '€'),
  ('GBP', 'Pound Sterling', 2, '£'),
  ('GHS', 'Ghana Cedi', 2, 'GH₵'),
  ('GMD', 'Dalasi', 2, 'D'),
  ('HKD', 'Hong Kong Dollar', 2, 'HK$'),
  ('INR', 'Indian Rupee', 2, '₹'),
  ('JPY', 'Yen', 0, '¥'),
  ('KES', 'Kenyan Shilling', 2, 'KSh'),
  ('KWD', 'Kuwaiti Dinar', 3, 'KD'),
  ('LRD', 'Liberian Dollar', 2, 'L$'),
  ('MAD', 'Moroccan Dirham', 2, 'MAD'),
  ('MXN', 'Mexican Peso', 2, 'MX$'),
  ('NGN', 'Nigerian Naira', 2, '₦'),
  ('NOK', 'Norwegian Krone', 2, 'kr'),
  ('OMR', 'Rial Omani', 3, 'OMR'),
  ('RWF', 'Rwanda Franc', 0, 'FRw'),
  ('SAR', 'Saudi Riyal', 2, 'SAR'),
  ('SEK', 'Swedish Krona', 2, 'kr'),
  ('SGD', 'Singapore Dollar', 2, 'S$'),
  ('SLE', 'Leone', 2, 'Le'),
  ('TND', 'Tunisian Dinar', 3, 'DT'),
  ('TZS', 'Tanzanian Shilling', 2, 'TSh'),
  ('UGX', 'Uganda Shilling', 0, 'USh'),
  ('USD', 'US Dollar', 2, '$'),
  ('XAF', 'CFA Franc BEAC', 0, 'FCFA'),
  ('XOF', 'CFA Franc BCEAO', 0, 'CFA'),
  ('ZAR', 'Rand', 2, 'R'),
  ('ZMW', 'Zambian Kwacha', 2, 'ZK');

-- NGN is enabled for every tenant (FR-ORG-03), and so is the tenant's base currency.
DO $$
DECLARE
  base TEXT;
BEGIN
  IF to_regclass('platform.tenant') IS NOT NULL THEN
    EXECUTE 'SELECT base_currency FROM platform.tenant WHERE schema = $1' INTO base
      USING regexp_replace(current_schema(), '__kernel$', '');
  END IF;
  UPDATE currency SET enabled = true WHERE code IN ('NGN', coalesce(base, 'NGN'));
END $$;

CREATE TABLE payment_type (
  id                     BIGSERIAL PRIMARY KEY,
  code                   TEXT      NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{0,49}$'),
  name                   TEXT      NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  description            TEXT      CHECK (length(description) <= 500),
  is_cash                BOOLEAN   NOT NULL DEFAULT false,
  position               INTEGER   NOT NULL DEFAULT 0 CHECK (position >= 0),
  clearing_gl_account_id BIGINT,
  active                 BOOLEAN   NOT NULL DEFAULT true,
  is_system_defined      BOOLEAN   NOT NULL DEFAULT false,
  legacy_fineract_id     BIGINT,
  CONSTRAINT payment_type_code_unique UNIQUE (code),
  CONSTRAINT payment_type_name_unique UNIQUE (name),
  CONSTRAINT payment_type_legacy_id_unique UNIQUE (legacy_fineract_id)
);
-- [A] Which rails are cash, and the order, are to be confirmed against production m_payment_type (D3).
INSERT INTO payment_type (code, name, position, is_system_defined) VALUES
  ('MANUAL', 'Manual', 1, true),
  ('GIRO', 'Giro', 2, true),
  ('REMITA', 'Remita', 3, true),
  ('IPPIS', 'IPPIS', 4, true),
  ('PAYSTACK', 'Paystack', 5, true),
  ('FLUTTERWAVE', 'Flutterwave', 6, true),
  ('CORALPAY', 'CoralPay', 7, true),
  ('CGATE', 'CGate', 8, true),
  ('ONEPIPE', 'OnePipe', 9, true),
  ('VIDA', 'Vida', 10, true),
  ('INSURANCE', 'Insurance', 11, true),
  ('MIGRATION', 'Migration', 12, true);

CREATE TABLE holiday (
  id                        BIGSERIAL PRIMARY KEY,
  name                      TEXT      NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  description               TEXT      CHECK (length(description) <= 100),
  from_date                 DATE      NOT NULL,
  to_date                   DATE      NOT NULL,
  -- Fineract RescheduleType: 1 to the next repayment date, 2 to the date given.
  rescheduling_type         SMALLINT  NOT NULL CHECK (rescheduling_type IN (1, 2)),
  repayments_rescheduled_to DATE,
  status                    TEXT      NOT NULL DEFAULT 'PENDING_FOR_ACTIVATION'
                                      CHECK (status IN ('PENDING_FOR_ACTIVATION', 'ACTIVE', 'DELETED')),
  CONSTRAINT holiday_dates CHECK (from_date <= to_date),
  CONSTRAINT holiday_rescheduled_to CHECK (
    (rescheduling_type = 2) = (repayments_rescheduled_to IS NOT NULL)
    AND (repayments_rescheduled_to IS NULL OR repayments_rescheduled_to NOT BETWEEN from_date AND to_date))
);
-- A deleted holiday frees its name.
CREATE UNIQUE INDEX holiday_name_unique ON holiday (name) WHERE status <> 'DELETED';
CREATE INDEX holiday_active ON holiday (from_date, to_date) WHERE status = 'ACTIVE';

CREATE TABLE holiday_office (
  holiday_id BIGINT NOT NULL REFERENCES holiday (id),
  office_id  BIGINT NOT NULL REFERENCES office (id),
  PRIMARY KEY (holiday_id, office_id)
);
CREATE INDEX holiday_office_office ON holiday_office (office_id);

-- The tenant's working days: one row. Fineract's default: every day works, repayments stay on the day.
CREATE TABLE working_days (
  id                                     SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  recurrence                             TEXT     NOT NULL DEFAULT 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR,SA,SU',
  -- Fineract RepaymentRescheduleType: 1 same day, 2 next working day, 3 next repayment day, 4 previous working day.
  repayment_reschedule_type              SMALLINT NOT NULL DEFAULT 1 CHECK (repayment_reschedule_type BETWEEN 1 AND 4),
  extend_term_daily_repayments           BOOLEAN  NOT NULL DEFAULT false,
  extend_term_holiday_repayments         BOOLEAN  NOT NULL DEFAULT false
);
INSERT INTO working_days DEFAULT VALUES;

-- What the application may do (capabilities inherit the kernel role's narrowing):
--   offices and staff are never deleted (Fineract has no delete; staff are deactivated);
--   currencies are seeded here, only switched on and off;
--   the working-days row is updated, never added or removed;
--   holidays are deleted by status.
DO $$
DECLARE
  r TEXT := current_setting('fineract_mod.capability_role');
BEGIN
  EXECUTE format('REVOKE DELETE, TRUNCATE ON office, staff, holiday FROM %I', r);
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON currency FROM %I', r);
  EXECUTE format('GRANT UPDATE (enabled) ON currency TO %I', r);
  EXECUTE format('REVOKE INSERT, DELETE, TRUNCATE ON working_days FROM %I', r);
  EXECUTE format('REVOKE TRUNCATE ON payment_type, holiday_office FROM %I', r);
END $$;

-- migrate:down
DROP TABLE working_days;
DROP TABLE holiday_office;
DROP TABLE holiday;
DROP TABLE payment_type;
DROP TABLE currency;
DROP TABLE staff;
DROP TABLE office;
DROP FUNCTION office_hierarchy();
