# ADR-006: Transactional outbox with signed webhooks (Kafka optional later)

- Status: **Accepted** for the outbox (2026-12-09, P0 slice S9: `src/platform/outbox`). Webhook delivery, signing and the DLQ follow in P5.

## Context

- Fineract uses an outbox (`m_external_event`) with Avro over Kafka or JMS ([V]).
- veend-tenant currently **polls** Fineract (`getLoan`, the aging report) to learn about state changes ([V] D2.3). It has no message broker, but it does have a webhook-receiving infrastructure (`Webhooks` collection, [V]).
- The framework has a `sendWebhook` Bull job ([V] `src/services/queue/workers.ts`).

## Decision

- Write the `outbox_event` row in the command transaction. A dispatcher worker uses `FOR UPDATE SKIP LOCKED` plus `LISTEN/NOTIFY` and fans each event out to webhook subscriptions through Bull.
- Payloads are JSON with a versioned `type` (e.g. `loan.repayment_posted.v1`), signed with HMAC-SHA256, and delivered at least once with exponential backoff and a DLQ.
- Kafka/Avro is a later, additive sink (P9) if external consumers need it.

## Consequences

- veend-tenant can replace polling jobs (`syncLoansFrom`, `checkOverdueTenureLoans`, closure detection inside the payroll jobs) with event handlers in M4 (D6).
- Consumers must deduplicate on event `id`.

## Implementation notes (S9, 2026-12-09)

- **Writing.** Command handlers call `ctx.emit({type, version, aggregate, data})`. The bus writes the events after `command_log`, in the command's transaction, with the command's id. Jobs outside the bus call `addOutboxEvents(tx, ...)`. The `pg_notify` is issued inside the transaction, so PostgreSQL sends it only on commit.
- **Ids.** `event_uid` is `evt_` followed by a ULID: sortable by time and never reused (BR-EVT-02).
- **Immutability.** The tenant role may insert and read events and set `dispatched_at`, nothing else.
- **Dispatching.** `OutboxDispatcher` wakes on the notification and polls every second.
  - Per tenant (ACTIVE or SUSPENDED), it claims up to 500 pending events with `FOR UPDATE SKIP LOCKED`, passes them to its sink, and sets `dispatched_at`, all in one transaction.
  - A sink failure leaves the events pending.
  - A crash after the sink accepted a batch sends it again. Delivery is at least once, and consumers deduplicate on `id`.
  - Several dispatchers may run, but only per-dispatcher id order is guaranteed. Per-aggregate ordering (BR-EVT-04) is the job of the delivery layer (P5).
- **Sink.** `QueueSink` adds one Bull job per event to the `outboxEvent` queue, with the event id as the job id.
- **Running it.** The workers process runs the dispatcher when `OUTBOX_DISPATCH_ENABLED=true`. That stays off until the P5 webhook workers consume the queue. Until then, events wait safely in `outbox_event`.
- **Not yet.** Purging dispatched events. Since S10, envelopes carry `businessDate`: the tenant's business date when the event was written.

