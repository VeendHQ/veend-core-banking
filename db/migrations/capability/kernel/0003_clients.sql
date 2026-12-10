-- Clients: the party record for each borrower (05-modules/clients.md, P1). Financial kernel (L2).
--
-- - Status (FR-CLI-05, Fineract ClientStatus): 100 pending, 300 active, 600 closed, 700 rejected,
--   800 withdrawn. An active client has an activation date.
-- - The account number is the id, zero-padded to 9 digits, set by a trigger (BR-CLI-06; [A] confirm the
--   production format).
-- - mobile_no is stored as E.164 (BR-CLI-01). An active client's mobile number and BVN are unique in the
--   tenant (FR-CLI-06): partial unique indexes back the check the create command makes.
-- - BVN and NIN are stored sealed (AES-256-GCM, src/platform/pii) with an HMAC lookup hash (FR-CLI-02).
--   Plaintext never reaches the database.
-- - display_name is computed: the full name for entities, else "first [middle] last", as Fineract.
-- - attributes holds custom fields (Extensibility, P1): until that module validates them, the `userdata`
--   datatable's keys other than email are kept under attributes._legacy (BR-EXT-01).

-- migrate:up
CREATE TABLE client (
  id                   BIGSERIAL   PRIMARY KEY,
  account_no           TEXT        NOT NULL,
  external_id          TEXT        CHECK (length(external_id) BETWEEN 1 AND 100),
  legacy_fineract_id   BIGINT,
  office_id            BIGINT      NOT NULL REFERENCES office (id),
  staff_id             BIGINT      REFERENCES staff (id),
  status               SMALLINT    NOT NULL CHECK (status IN (100, 300, 600, 700, 800)),
  legal_form           SMALLINT    NOT NULL DEFAULT 1 CHECK (legal_form IN (1, 2)),
  firstname            TEXT        CHECK (length(btrim(firstname)) BETWEEN 1 AND 50),
  middlename           TEXT        CHECK (length(btrim(middlename)) BETWEEN 1 AND 50),
  lastname             TEXT        CHECK (length(btrim(lastname)) BETWEEN 1 AND 50),
  fullname             TEXT        CHECK (length(btrim(fullname)) BETWEEN 1 AND 100),
  display_name         TEXT        GENERATED ALWAYS AS
                                     (coalesce(fullname, firstname || coalesce(' ' || middlename, '') || ' ' || lastname)) STORED,
  mobile_no            TEXT        CHECK (mobile_no ~ '^\+[1-9][0-9]{7,14}$'),
  email                TEXT        CHECK (length(email) <= 100),
  date_of_birth        DATE,
  bvn_enc              BYTEA,
  bvn_hash             CHAR(64),
  nin_enc              BYTEA,
  nin_hash             CHAR(64),
  submitted_on         DATE        NOT NULL,
  submitted_by         TEXT,
  activation_date      DATE,
  activated_by         TEXT,
  closed_on            DATE,
  closed_by            TEXT,
  closure_reason_id    BIGINT,
  rejected_on          DATE,
  rejected_by          TEXT,
  rejection_reason_id  BIGINT,
  withdrawn_on         DATE,
  withdrawn_by         TEXT,
  withdrawal_reason_id BIGINT,
  reactivated_on       DATE,
  reactivated_by       TEXT,
  reopened_on          DATE,
  reopened_by          TEXT,
  attributes           JSONB       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attributes) = 'object'),
  version              INTEGER     NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT client_account_no_unique UNIQUE (account_no),
  CONSTRAINT client_external_id_unique UNIQUE (external_id),
  CONSTRAINT client_legacy_id_unique UNIQUE (legacy_fineract_id),
  CONSTRAINT client_name CHECK (fullname IS NOT NULL OR (firstname IS NOT NULL AND lastname IS NOT NULL)),
  CONSTRAINT client_entity_name CHECK (legal_form = 1 OR fullname IS NOT NULL),
  CONSTRAINT client_active_dated CHECK (status <> 300 OR activation_date IS NOT NULL),
  CONSTRAINT client_bvn_pair CHECK ((bvn_enc IS NULL) = (bvn_hash IS NULL)),
  CONSTRAINT client_nin_pair CHECK ((nin_enc IS NULL) = (nin_hash IS NULL))
);

CREATE UNIQUE INDEX client_mobile_active_unique ON client (mobile_no) WHERE status = 300 AND mobile_no IS NOT NULL;
CREATE UNIQUE INDEX client_bvn_active_unique ON client (bvn_hash) WHERE status = 300 AND bvn_hash IS NOT NULL;
CREATE INDEX client_name ON client (lower(display_name) text_pattern_ops);
CREATE INDEX client_mobile ON client (mobile_no);
CREATE INDEX client_bvn ON client (bvn_hash);
CREATE INDEX client_nin ON client (nin_hash);
CREATE INDEX client_office ON client (office_id);

CREATE FUNCTION client_account_no() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.account_no := coalesce(NEW.account_no, lpad(NEW.id::text, 9, '0'));
  ELSE
    IF NEW.account_no <> OLD.account_no OR NEW.id <> OLD.id THEN
      RAISE EXCEPTION 'A client''s id and account number never change' USING ERRCODE = 'check_violation';
    END IF;
    NEW.version := OLD.version + 1;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER client_account_no BEFORE INSERT OR UPDATE ON client FOR EACH ROW EXECUTE FUNCTION client_account_no();

-- The office hierarchy is fixed once an office has clients, as it is for staff (BR-ORG-02).
CREATE OR REPLACE FUNCTION office_hierarchy() RETURNS trigger LANGUAGE plpgsql AS $$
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
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %1$I.office WHERE parent_id = $1)
                        OR EXISTS (SELECT 1 FROM %1$I.staff WHERE office_id = $1)
                        OR EXISTS (SELECT 1 FROM %1$I.client WHERE office_id = $1)', TG_TABLE_SCHEMA)
      INTO in_use USING OLD.id;
    IF in_use THEN
      RAISE EXCEPTION 'Office % has child offices, staff or clients; its place in the hierarchy cannot change', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'office_hierarchy_fixed';
    END IF;
  END IF;
  IF NEW.parent_id IS NULL THEN
    NEW.hierarchy := '.';
  ELSE
    EXECUTE format('SELECT hierarchy FROM %I.office WHERE id = $1', TG_TABLE_SCHEMA) INTO parent_path USING NEW.parent_id;
    NEW.hierarchy := coalesce(parent_path, '.?.') || NEW.id || '.';
  END IF;
  RETURN NEW;
END $$;

-- Clients are closed, rejected or withdrawn, never deleted.
DO $$ BEGIN
  EXECUTE format('REVOKE DELETE, TRUNCATE ON client FROM %I', current_setting('fineract_mod.capability_role'));
END $$;

-- migrate:down
DROP TABLE client;
DROP FUNCTION client_account_no();
-- The office trigger as 0002 defined it.
CREATE OR REPLACE FUNCTION office_hierarchy() RETURNS trigger LANGUAGE plpgsql AS $$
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
