-- Transactional outbox (ADR-006; events-notifications §5, FR-EVT-01, BR-EVT-01, BR-EVT-02).
--
-- Rows are inserted in the command's transaction, so an event exists only if its command committed.
-- The dispatcher claims pending rows with FOR UPDATE SKIP LOCKED, hands them to its sink and sets
-- dispatched_at in the same transaction. event_uid is the id consumers deduplicate on; it is never reused.
-- The application may insert and read events and set dispatched_at; it can never change an event.

-- migrate:up
CREATE TABLE outbox_event (
  id                    BIGSERIAL   PRIMARY KEY,
  event_uid             TEXT        NOT NULL UNIQUE CHECK (event_uid ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$'),
  type                  TEXT        NOT NULL CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  version               SMALLINT    NOT NULL DEFAULT 1 CHECK (version >= 1),
  aggregate_type        TEXT,
  aggregate_id          BIGINT,
  aggregate_external_id TEXT,
  payload               JSONB       NOT NULL,
  command_id            BIGINT      REFERENCES command_log (id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  dispatched_at         TIMESTAMPTZ,
  CHECK (aggregate_type IS NOT NULL OR (aggregate_id IS NULL AND aggregate_external_id IS NULL))
);
CREATE INDEX outbox_event_pending_idx ON outbox_event (id) WHERE dispatched_at IS NULL;
CREATE INDEX outbox_event_aggregate_idx ON outbox_event (aggregate_type, aggregate_id, id);

DO $$ BEGIN
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON outbox_event FROM %I', current_setting('fineract_mod.tenant_role'));
  EXECUTE format('GRANT UPDATE (dispatched_at) ON outbox_event TO %I', current_setting('fineract_mod.tenant_role'));
END $$;

-- migrate:down
DROP TABLE outbox_event;
