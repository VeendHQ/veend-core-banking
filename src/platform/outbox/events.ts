/**
 * Outbox events (ADR-006; events-notifications §3–5).
 *
 * Command handlers emit events through `ctx.emit(...)`; the command bus writes them with
 * `addOutboxEvents` in the command's transaction (BR-EVT-01), together with a transactional
 * `pg_notify`, which PostgreSQL delivers only when the transaction commits. Jobs that change state
 * outside the bus (COB, later) call `addOutboxEvents` in their own transaction.
 */

import { randomBytes } from 'node:crypto';
import { canonicalJson } from '../commands/canonical.js';
import type { TxHandle } from '../tx/index.js';
import { readBusinessDate } from '../business-date/store.js';

/** The LISTEN/NOTIFY channel; the payload is the tenant key. */
export const OUTBOX_CHANNEL = 'fineract_mod_outbox';

const TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export interface OutboxEventInput {
  /** Dotted, lower case, e.g. `loan.repayment_posted`. */
  type: string;
  /** Schema version of `data`; defaults to 1 (a breaking change bumps it, events-notifications §12). */
  version?: number;
  aggregate?: { type: string; id?: number | string | bigint; externalId?: string };
  /** Identifiers and figures only, no PII beyond externalId and accountNo (BR-EVT-06). */
  data: unknown;
}

/** The body consumers receive (events-notifications §3 "Envelope"). */
export interface OutboxEnvelope {
  id: string;
  type: string;
  version: number;
  tenant: string;
  occurredAt: string;
  /** The tenant's business date when the event was written (`YYYY-MM-DD`). */
  businessDate?: string;
  commandId?: number;
  aggregate?: { type: string; id?: number; externalId?: string };
  data: unknown;
}

export class OutboxEventError extends TypeError {
  readonly name = 'OutboxEventError';
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A new event id: `evt_` + a ULID (48-bit millisecond time, 80 random bits), sortable by creation time. */
export function newEventUid(now = Date.now()): string {
  let time = '';
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = randomBytes(10);
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let random = '';
  for (let i = 0; i < 16; i++) {
    random = CROCKFORD[Number(bits & 31n)] + random;
    bits >>= 5n;
  }
  return `evt_${time}${random}`;
}

/** Check an event before it is written; throws OutboxEventError. */
export function checkEvent(event: OutboxEventInput): void {
  if (!TYPE.test(event.type)) throw new OutboxEventError(`Event type "${event.type}" must be dotted lower case, e.g. loan.repayment_posted`);
  if (event.version !== undefined && (!Number.isInteger(event.version) || event.version < 1 || event.version > 32767)) {
    throw new OutboxEventError(`Event ${event.type}: version must be a positive integer`);
  }
  const agg = event.aggregate;
  if (agg) {
    if (!/^[a-z][a-z0-9_]*$/.test(agg.type)) throw new OutboxEventError(`Event ${event.type}: aggregate type "${agg.type}" must be lower case`);
    if (agg.id !== undefined && !/^-?\d{1,19}$/.test(String(agg.id))) throw new OutboxEventError(`Event ${event.type}: aggregate id must be an integer`);
  }
}

/**
 * Write events in the open transaction and notify the dispatcher on commit. Returns their uids in order.
 */
export async function addOutboxEvents(
  tx: TxHandle,
  events: readonly OutboxEventInput[],
  options: { commandId?: number; businessDate?: string } = {}
): Promise<string[]> {
  if (events.length === 0) return [];
  if (tx.kind !== 'tenant' || !tx.tenantKey) throw new OutboxEventError('Outbox events belong to a tenant transaction');
  const businessDate = options.businessDate ?? (await readBusinessDate(tx));
  const uids: string[] = [];
  for (const event of events) {
    checkEvent(event);
    const uid = newEventUid();
    await tx.execute(
      `INSERT INTO outbox_event (event_uid, type, version, aggregate_type, aggregate_id, aggregate_external_id, payload, command_id, business_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
      [
        uid,
        event.type,
        event.version ?? 1,
        event.aggregate?.type ?? null,
        event.aggregate?.id === undefined ? null : String(event.aggregate.id),
        event.aggregate?.externalId ?? null,
        canonicalJson(event.data ?? null),
        options.commandId ?? null,
        businessDate
      ]
    );
    uids.push(uid);
  }
  await tx.query('SELECT pg_notify($1, $2)', [OUTBOX_CHANNEL, tx.tenantKey]);
  return uids;
}
