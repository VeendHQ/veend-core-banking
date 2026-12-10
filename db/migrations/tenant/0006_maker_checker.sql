-- Maker-checker (FR-PLT-06, BR-PLT-03, BR-PLT-04; platform-core §5, §6; Fineract /permissions and /makercheckers).
--
-- permission.can_maker_checker says a permission MAY be held for approval; maker_checker_config says it
-- IS (set with PUT /permissions), optionally only above an amount threshold in one currency.
--
-- A held command is recorded in command_log as a PENDING_APPROVAL row (append-only, like every row).
-- Its decision is a new row pointing back to it through held_command_id: SUCCEEDED or FAILED for an
-- approval (maker_id and checker_id set), REJECTED for a rejection or withdrawal, EXPIRED after the TTL.
-- maker_checker_request is the inbox: the one mutable record of where each held command stands.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('READ_PERMISSION',           'authorisation', 'PERMISSION', 'READ',           false),
  ('UPDATE_PERMISSION',         'authorisation', 'PERMISSION', 'UPDATE',         true),
  ('UPDATE_PERMISSION_CHECKER', 'authorisation', 'PERMISSION', 'UPDATE_CHECKER', false);

CREATE TABLE maker_checker_config (
  permission_code    TEXT          PRIMARY KEY REFERENCES permission (code),
  enabled            BOOLEAN       NOT NULL DEFAULT false,
  -- Amounts up to the threshold run at once; larger ones, and amounts in another currency, are held.
  threshold_amount   NUMERIC(19,6) CHECK (threshold_amount >= 0),
  threshold_currency CHAR(3)       CHECK (threshold_currency ~ '^[A-Z]{3}$'),
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CHECK ((threshold_amount IS NULL) = (threshold_currency IS NULL))
);

-- The catalogue is read from the trigger's own schema, whatever the session's search_path.
CREATE FUNCTION maker_checker_config_eligible() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  eligible BOOLEAN;
BEGIN
  EXECUTE format('SELECT can_maker_checker FROM %I.permission WHERE code = $1', TG_TABLE_SCHEMA)
    INTO eligible USING NEW.permission_code;
  IF eligible IS NOT TRUE THEN
    RAISE EXCEPTION 'permission % cannot be held for approval', NEW.permission_code
      USING ERRCODE = 'check_violation', CONSTRAINT = 'maker_checker_config_eligible';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER maker_checker_config_eligible BEFORE INSERT OR UPDATE ON maker_checker_config
  FOR EACH ROW EXECUTE FUNCTION maker_checker_config_eligible();

ALTER TABLE command_log ADD COLUMN held_command_id BIGINT REFERENCES command_log (id);
CREATE INDEX command_log_held_idx ON command_log (held_command_id) WHERE held_command_id IS NOT NULL;

CREATE TABLE maker_checker_request (
  command_id         BIGINT      PRIMARY KEY REFERENCES command_log (id),
  type               TEXT        NOT NULL,
  permission_code    TEXT        NOT NULL,
  -- The request as the maker sent it (canonical JSON); approval validates it again against the schema.
  input              JSONB       NOT NULL,
  maker_type         TEXT        NOT NULL CHECK (maker_type IN ('USER', 'SERVICE')),
  maker_id           TEXT        NOT NULL,
  status             TEXT        NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'FAILED', 'REJECTED', 'DELETED', 'EXPIRED')),
  submitted_at       TIMESTAMPTZ NOT NULL,
  expires_at         TIMESTAMPTZ NOT NULL CHECK (expires_at > submitted_at),
  checker_type       TEXT        CHECK (checker_type IN ('USER', 'SERVICE', 'PLATFORM')),
  checker_id         TEXT,
  decided_at         TIMESTAMPTZ,
  -- The command_log row that recorded the decision.
  outcome_command_id BIGINT      REFERENCES command_log (id),
  CHECK ((status = 'PENDING') = (decided_at IS NULL)),
  CHECK ((status = 'PENDING') = (outcome_command_id IS NULL)),
  CHECK ((checker_id IS NULL) = (checker_type IS NULL))
);
CREATE INDEX maker_checker_request_pending_idx ON maker_checker_request (expires_at) WHERE status = 'PENDING';

-- A decided request never goes back to PENDING, and its decision is never rewritten.
CREATE FUNCTION maker_checker_request_decide_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'maker-checker request % is already %', OLD.command_id, OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'maker_checker_request_decide_once';
  END IF;
  IF (NEW.command_id, NEW.type, NEW.permission_code, NEW.input, NEW.maker_type, NEW.maker_id, NEW.submitted_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.command_id, OLD.type, OLD.permission_code, OLD.input, OLD.maker_type, OLD.maker_id, OLD.submitted_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'only the decision of maker-checker request % may change', OLD.command_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'maker_checker_request_decide_once';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER maker_checker_request_decide_once BEFORE UPDATE ON maker_checker_request
  FOR EACH ROW EXECUTE FUNCTION maker_checker_request_decide_once();

DO $$ BEGIN
  EXECUTE format('REVOKE DELETE, TRUNCATE ON maker_checker_request FROM %I', current_setting('fineract_mod.tenant_role'));
END $$;

-- migrate:down
DROP TABLE maker_checker_request;
DROP FUNCTION maker_checker_request_decide_once();
DROP INDEX command_log_held_idx;
ALTER TABLE command_log DROP COLUMN held_command_id;
DROP TABLE maker_checker_config;
DROP FUNCTION maker_checker_config_eligible();
DELETE FROM permission WHERE code IN ('READ_PERMISSION', 'UPDATE_PERMISSION', 'UPDATE_PERMISSION_CHECKER');
