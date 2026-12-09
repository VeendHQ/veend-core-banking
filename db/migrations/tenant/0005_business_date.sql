-- Business date and COB date (FR-PLT-08, BR-PLT-05; processing §5).
--
-- One row per type. BUSINESS starts as today in the tenant's timezone and COB the day before. A date
-- never moves backwards (a trigger refuses it whoever runs the UPDATE), COB stays before BUSINESS
-- (checked at commit, so both rows can move in one transaction), and the application may only change
-- the dates, never add or remove rows. command_log and outbox_event record the business date their
-- rows were written on: daily transaction limits count per business day (FR-PLT-11), and events carry it.

-- migrate:up
CREATE TABLE business_date (
  type       TEXT        PRIMARY KEY CHECK (type IN ('BUSINESS', 'COB')),
  date       DATE        NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE FUNCTION business_date_forward_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type <> OLD.type THEN
    RAISE EXCEPTION 'business_date.type cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.date < OLD.date THEN
    RAISE EXCEPTION 'The % date cannot move backwards from % to %', OLD.type, OLD.date, NEW.date
      USING ERRCODE = 'check_violation', CONSTRAINT = 'business_date_forward_only';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER business_date_forward_only BEFORE UPDATE ON business_date
  FOR EACH ROW EXECUTE FUNCTION business_date_forward_only();

CREATE FUNCTION business_date_cob_before_business() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  business DATE;
  cob DATE;
BEGIN
  SELECT date INTO business FROM business_date WHERE type = 'BUSINESS';
  SELECT date INTO cob FROM business_date WHERE type = 'COB';
  IF business IS NOT NULL AND cob IS NOT NULL AND cob >= business THEN
    RAISE EXCEPTION 'The COB date % must be before the business date %', cob, business
      USING ERRCODE = 'check_violation', CONSTRAINT = 'business_date_cob_before_business';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER business_date_cob_before_business AFTER INSERT OR UPDATE ON business_date
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION business_date_cob_before_business();

-- Today in the tenant's timezone (UTC when the schema is migrated outside the tenant registry).
DO $$
DECLARE
  tz TEXT;
BEGIN
  IF to_regclass('platform.tenant') IS NOT NULL THEN
    EXECUTE 'SELECT timezone FROM platform.tenant WHERE schema = current_schema()' INTO tz;
  END IF;
  tz := COALESCE(tz, 'UTC');
  INSERT INTO business_date (type, date)
  VALUES ('BUSINESS', (now() AT TIME ZONE tz)::date), ('COB', (now() AT TIME ZONE tz)::date - 1);
END $$;

DO $$ BEGIN
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON business_date FROM %I', current_setting('fineract_mod.tenant_role'));
  EXECUTE format('GRANT UPDATE (date) ON business_date TO %I', current_setting('fineract_mod.tenant_role'));
END $$;

ALTER TABLE command_log ADD COLUMN business_date DATE;
ALTER TABLE outbox_event ADD COLUMN business_date DATE;
DROP INDEX command_log_limit_idx;
CREATE INDEX command_log_limit_idx ON command_log (actor_type, actor_id, permission_code, currency, business_date)
  WHERE status = 'SUCCEEDED' AND amount IS NOT NULL;

-- migrate:down
DROP INDEX command_log_limit_idx;
CREATE INDEX command_log_limit_idx ON command_log (actor_type, actor_id, permission_code, currency, finished_at)
  WHERE status = 'SUCCEEDED' AND amount IS NOT NULL;
ALTER TABLE outbox_event DROP COLUMN business_date;
ALTER TABLE command_log DROP COLUMN business_date;
DROP TABLE business_date;
DROP FUNCTION business_date_cob_before_business();
DROP FUNCTION business_date_forward_only();
