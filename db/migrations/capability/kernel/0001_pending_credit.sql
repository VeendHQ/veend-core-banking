-- The kernel's pending-credit queue (modular strategy §3.7, BR-COB-09 as amended; S12 channel-api skeleton).
-- An inbound credit (NIP, card refund, ...) that arrives while COB holds the target account is queued
-- here with its value date instead of being refused; the COB partition applies it when it releases the
-- lock, or inline catch-up after COB does. channel-api writes it from P6-C.
-- [A] Provisional columns: the target is a rail account reference until financial_account exists (P3);
-- an expand migration then adds the account id. Kernel API freeze (G3) fixes the shape.

-- migrate:up
CREATE TABLE pending_credit (
  id                 BIGSERIAL     PRIMARY KEY,
  rail               TEXT          NOT NULL CHECK (rail ~ '^[A-Z][A-Z0-9_]{1,19}$'),
  rail_reference     TEXT          NOT NULL CHECK (length(rail_reference) BETWEEN 1 AND 100),
  account_ref        TEXT          NOT NULL CHECK (length(account_ref) BETWEEN 1 AND 50),
  amount             NUMERIC(19,6) NOT NULL CHECK (amount > 0),
  currency           CHAR(3)       NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  value_date         DATE          NOT NULL,
  received_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  status             TEXT          NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPLIED', 'RETURNED')),
  settled_at         TIMESTAMPTZ,
  settled_command_id BIGINT,
  -- A rail retries; the same message must queue once.
  CONSTRAINT pending_credit_once UNIQUE (rail, rail_reference),
  CONSTRAINT pending_credit_settled CHECK ((status = 'PENDING') = (settled_at IS NULL))
);

-- The queue is drained oldest first.
CREATE INDEX pending_credit_queue ON pending_credit (received_at) WHERE status = 'PENDING';

-- Money received is never deleted: it is applied or returned. Capabilities inherit this narrowing.
DO $$ BEGIN
  EXECUTE format('REVOKE DELETE, TRUNCATE ON pending_credit FROM %I', current_setting('fineract_mod.capability_role'));
END $$;

-- migrate:down
DROP TABLE pending_credit;
