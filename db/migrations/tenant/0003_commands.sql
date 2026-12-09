-- Command bus (ADR-005; platform-core §5, FR-PLT-07, FR-PLT-11, BR-PLT-02, BR-PLT-06).
--
-- command_log is append-only for the application: a row is written once, at its final status, inside
-- the command's transaction (or, for a failure, in a transaction of its own), so the tenant role may
-- insert and read it but never change or delete it. Each finished row extends a per-tenant hash chain:
--   hash = sha256(prev_hash ‖ id ‖ type ‖ payload_hash ‖ status ‖ finished_at)
-- with the fields joined by U+001F and finished_at as ISO-8601 UTC with milliseconds; the genesis
-- prev_hash is sha256(tenant key). command_chain holds the head; appending locks it, so chain order is
-- commit order. chain_seq numbers the chain; it differs from id because commands finish out of order.

-- migrate:up
CREATE TABLE command_log (
  id                BIGSERIAL     PRIMARY KEY,
  chain_seq         BIGINT        UNIQUE,
  type              TEXT          NOT NULL CHECK (type ~ '^[A-Z][A-Z0-9_]*$'),
  permission_code   TEXT          NOT NULL,
  entity            TEXT,
  entity_id         BIGINT,
  actor_type        TEXT          NOT NULL CHECK (actor_type IN ('USER', 'SERVICE', 'PLATFORM')),
  actor_id          TEXT          NOT NULL,
  maker_id          TEXT,
  checker_id        TEXT,
  status            TEXT          NOT NULL
                    CHECK (status IN ('PENDING_APPROVAL', 'RUNNING', 'SUCCEEDED', 'FAILED', 'REJECTED', 'EXPIRED')),
  payload_canonical JSONB         NOT NULL,
  payload_hash      TEXT          NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  idempotency_key   TEXT,
  amount            NUMERIC(19,6),
  currency          CHAR(3),
  result            JSONB,
  error             JSONB,
  submitted_at      TIMESTAMPTZ   NOT NULL,
  approved_at       TIMESTAMPTZ,
  finished_at       TIMESTAMPTZ,
  prev_hash         TEXT,
  hash              TEXT,
  CHECK ((amount IS NULL) = (currency IS NULL)),
  CHECK ((hash IS NULL) = (chain_seq IS NULL) AND (hash IS NULL) = (prev_hash IS NULL)),
  CHECK (hash IS NULL OR finished_at IS NOT NULL)
);
CREATE INDEX command_log_entity_idx ON command_log (entity, entity_id);
CREATE INDEX command_log_pending_idx ON command_log (status) WHERE status = 'PENDING_APPROVAL';
-- Daily transaction limits sum an actor's successful amounts for a permission since the start of the day.
CREATE INDEX command_log_limit_idx ON command_log (actor_type, actor_id, permission_code, currency, finished_at)
  WHERE status = 'SUCCEEDED' AND amount IS NOT NULL;

CREATE TABLE command_chain (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  last_seq  BIGINT  NOT NULL CHECK (last_seq >= 0),
  last_hash TEXT    NOT NULL CHECK (last_hash ~ '^[0-9a-f]{64}$')
);
-- Genesis: sha256 of the tenant key (the schema is t_<key>).
INSERT INTO command_chain (last_seq, last_hash)
VALUES (0, encode(sha256(convert_to(substr(current_schema(), 3), 'UTF8')), 'hex'));

-- Before/after state of each entity a command changed (FR-PLT-07).
CREATE TABLE entity_audit (
  id         BIGSERIAL PRIMARY KEY,
  command_id BIGINT    NOT NULL REFERENCES command_log (id),
  entity     TEXT      NOT NULL,
  entity_id  BIGINT,
  before     JSONB,
  after      JSONB,
  CHECK (before IS NOT NULL OR after IS NOT NULL)
);
CREATE INDEX entity_audit_command_idx ON entity_audit (command_id);
CREATE INDEX entity_audit_entity_idx ON entity_audit (entity, entity_id);

-- Stored responses for idempotent replays (BR-PLT-02). Written only when the command commits.
-- response is JSON, not JSONB, so a replay returns the original bytes.
CREATE TABLE idempotency_key (
  client_id    TEXT        NOT NULL,
  key          TEXT        NOT NULL CHECK (length(key) BETWEEN 1 AND 250),
  derived      BOOLEAN     NOT NULL DEFAULT false,
  request_hash TEXT        NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  status_code  INTEGER     NOT NULL,
  response     JSON        NOT NULL,
  command_id   BIGINT      REFERENCES command_log (id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, key)
);

-- Transaction limits per role and permission (FR-PLT-11). A null maximum means no limit of that kind.
-- Limits are per currency: an amount is only compared with limits in its own currency.
CREATE TABLE transaction_limit (
  role_id         BIGINT        NOT NULL REFERENCES role (id) ON DELETE CASCADE,
  permission_code TEXT          NOT NULL REFERENCES permission (code),
  currency        CHAR(3)       NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  per_txn_max     NUMERIC(19,6) CHECK (per_txn_max >= 0),
  per_day_max     NUMERIC(19,6) CHECK (per_day_max >= 0),
  CHECK (per_txn_max IS NOT NULL OR per_day_max IS NOT NULL),
  PRIMARY KEY (role_id, permission_code, currency)
);

-- The audit trail is append-only for the application; only the chain head is ever updated.
DO $$ BEGIN
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON command_log, entity_audit FROM %I', current_setting('fineract_mod.tenant_role'));
  EXECUTE format('REVOKE INSERT, DELETE, TRUNCATE ON command_chain FROM %I', current_setting('fineract_mod.tenant_role'));
END $$;

-- migrate:down
DROP TABLE transaction_limit;
DROP TABLE idempotency_key;
DROP TABLE entity_audit;
DROP TABLE command_chain;
DROP TABLE command_log;
