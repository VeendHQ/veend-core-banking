-- Close of business (05-modules/cob-jobs.md FR-COB-01..06, BR-COB-08; P4 orchestrator).
--
-- - cob_run: one per COB date, started by the START_COB command (its command id names every posting the
--   run makes). A date runs only after the one before it succeeded (BR-COB-08).
-- - cob_partition: a run's work, per target (LOAN, ...) in id ranges. Any process may claim a PENDING
--   partition, or a RUNNING one whose claim has expired (a process that died), with SKIP LOCKED.
-- - cob_item: how far each item (loan, ...) has been closed. Each item is processed in its own
--   transaction, which stamps it, so a retry or a restart skips what is done (resumability), and inline COB
--   (FR-COB-05) can tell a lagging item.
-- - cob_item_failure: an item whose steps failed in a run; the run fails, the item is retried with it.
-- - cob_control: one row; COB paused for the tenant (FR-COB-06).
-- - Permissions READ_COB (ALL_FUNCTIONS_READ covers it), EXECUTE_COB (retry) and PAUSE_COB (pause and
--   resume); TENANT_ADMIN gets the last two (baseline roles for new tenants, here for existing ones).

-- migrate:up
CREATE TABLE cob_run (
  id              BIGSERIAL   PRIMARY KEY,
  cob_date        DATE        NOT NULL UNIQUE,
  status          TEXT        NOT NULL CHECK (status IN ('RUNNING', 'SUCCEEDED', 'FAILED')),
  command_id      BIGINT      NOT NULL,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ,
  items_total     INTEGER     NOT NULL DEFAULT 0,
  items_done      INTEGER     NOT NULL DEFAULT 0,
  items_failed    INTEGER     NOT NULL DEFAULT 0,
  stats           JSONB       NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE cob_partition (
  run_id      BIGINT      NOT NULL REFERENCES cob_run (id),
  target      TEXT        NOT NULL,
  idx         INTEGER     NOT NULL CHECK (idx >= 0),
  from_id     BIGINT      NOT NULL,
  to_id       BIGINT      NOT NULL CHECK (to_id >= from_id),
  items       INTEGER     NOT NULL CHECK (items >= 0),
  status      TEXT        NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED')),
  attempts    INTEGER     NOT NULL DEFAULT 0,
  claimed_by  TEXT,
  claimed_at  TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (run_id, target, idx)
);
CREATE INDEX cob_partition_open ON cob_partition (run_id, status);

CREATE TABLE cob_item (
  target        TEXT   NOT NULL,
  item_id       BIGINT NOT NULL,
  last_cob_date DATE   NOT NULL,
  PRIMARY KEY (target, item_id)
);

CREATE TABLE cob_item_failure (
  run_id    BIGINT      NOT NULL REFERENCES cob_run (id),
  target    TEXT        NOT NULL,
  item_id   BIGINT      NOT NULL,
  step      TEXT,
  error     JSONB       NOT NULL,
  failed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts  INTEGER     NOT NULL DEFAULT 1,
  PRIMARY KEY (run_id, target, item_id)
);

CREATE TABLE cob_control (
  id         SMALLINT    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  paused     BOOLEAN     NOT NULL DEFAULT false,
  changed_by TEXT,
  changed_at TIMESTAMPTZ
);
INSERT INTO cob_control (id) VALUES (1);

-- An item never goes back in time.
CREATE FUNCTION cob_item_forward() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.last_cob_date < OLD.last_cob_date THEN
    RAISE EXCEPTION 'cob_item % % cannot move back from % to %', OLD.target, OLD.item_id, OLD.last_cob_date, NEW.last_cob_date;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cob_item_forward BEFORE UPDATE ON cob_item FOR EACH ROW EXECUTE FUNCTION cob_item_forward();

DO $$ BEGIN
  EXECUTE format('REVOKE DELETE, TRUNCATE ON cob_run, cob_partition, cob_item, cob_control FROM %I', current_setting('fineract_mod.tenant_role'));
  EXECUTE format('REVOKE INSERT, DELETE, TRUNCATE ON cob_control FROM %I', current_setting('fineract_mod.tenant_role'));
END $$;

INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('READ_COB', 'jobs', 'COB', 'READ', false),
  ('EXECUTE_COB', 'jobs', 'COB', 'EXECUTE', false),
  ('PAUSE_COB', 'jobs', 'COB', 'PAUSE', false);
INSERT INTO role_permission (role_id, permission_code)
  SELECT r.id, p.code FROM role r CROSS JOIN (VALUES ('EXECUTE_COB'), ('PAUSE_COB')) AS p (code) WHERE r.name = 'TENANT_ADMIN'
  ON CONFLICT DO NOTHING;

-- migrate:down
DELETE FROM role_permission WHERE permission_code IN ('READ_COB', 'EXECUTE_COB', 'PAUSE_COB');
DELETE FROM permission WHERE code IN ('READ_COB', 'EXECUTE_COB', 'PAUSE_COB');
DROP TABLE cob_control;
DROP TABLE cob_item_failure;
DROP TABLE cob_item;
DROP FUNCTION cob_item_forward();
DROP TABLE cob_partition;
DROP TABLE cob_run;
