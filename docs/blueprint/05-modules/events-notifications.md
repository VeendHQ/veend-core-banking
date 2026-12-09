# Module: Events and Notifications (outbox, webhooks)

> Phase: P5 (the outbox itself is P0) · Priority: P1 · Status: Spec draft
> Capability: **Platform (L1)** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Fineract reference: `ExternalEventService`, `m_external_event`, `m_external_event_configuration`, `SendAsynchronousEventsTasklet`, Avro `MessageV1` ([V] D1.1 §8); webhooks `m_hook`
> veend-tenant touchpoints: none today. veend-tenant polls the CBA (`syncLoansFrom`, the closure check in the payroll jobs, the Aging report for arrears). It has webhook ingestion infrastructure (`Webhooks` model, `controllers/Webhooks.js`) ([V])

## 1. Overview & business purpose

This module reliably tells downstream systems (veend-tenant first) about CBA state changes, so they stop polling and mirroring balances. **Borrower notifications (SMS/email) stay in veend-tenant**: the CBA emits facts, and veend-tenant decides what to tell the borrower.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-EVT-01 | Outbox insert in the command transaction (ADR-006) |
| FR-EVT-02 | Event catalogue with JSON Schemas, versioned (`type: "loan.repayment_posted", version: 1`) |
| FR-EVT-03 | Webhook subscriptions per tenant: URL, secret, event filter, active flag, and per-tenant on/off by event type (Fineract `m_external_event_configuration` equivalent) |
| FR-EVT-04 | Delivery: HMAC-SHA256 signature, at least once, exponential backoff (1m → 12h, 15 attempts), DLQ, manual redeliver, test ping |
| FR-EVT-05 | Ordering per aggregate (loan id) within a subscription |
| FR-EVT-06 | A replay API to re-send events for a time range or aggregate (for consumer recovery) |
| FR-EVT-07 | Delivery log retained 30 days |

## 3. Event catalogue (MVP)

| Type | Key payload |
|---|---|
| `client.created` / `client.updated` / `client.closed` | `clientId, externalId, accountNo, changes` |
| `loan.submitted` / `loan.approved` / `loan.approval_undone` / `loan.rejected` / `loan.withdrawn` | `loanId, externalId, clientId, productId, principal, status` |
| `loan.disbursed` / `loan.disbursement_undone` | `loanId, amount, netDisbursed, feesAtDisbursement, valueDate, externalRef, schedule summary` |
| `loan.repayment_posted` | `loanId, transactionId, externalRef, paymentType, amount, valueDate, allocation{…}, outstanding{…}, status` |
| `loan.transaction_reversed` | `loanId, transactionId, reversalOf, externalRef` |
| `loan.closed` / `loan.overpaid` / `loan.reopened` | `loanId, status, closedOn, overpaidAmount` |
| `loan.installment_due` / `loan.overdue` / `loan.delinquency_changed` / `loan.npa_changed` | `loanId, dpd, bucket, overdue{…}` |
| `loan.written_off` / `loan.writeoff_undone` / `loan.recovery_posted` | `loanId, amount, date` |
| `loan.charge_applied` / `loan.charge_waived` | `loanId, chargeId, amount` |
| `deposit.opened` / `deposit.funded` / `deposit.activated` / `deposit.expired` / `deposit.payout_due` / `deposit.payout_settled` / `deposit.matured` / `deposit.closed` / `deposit.deployed` | `depositAccountId, externalId, amount, dueDate, status` (subscriber: Giro) |
| `journal.posted` | `entryId, date, lines` (finance subscribers only) |
| `cob.completed` | `cobDate, stats` |

Envelope:

```json
{ "id": "evt_01JC…", "type": "loan.repayment_posted", "version": 1, "tenant": "lenderA",
  "occurredAt": "2026-11-02T10:15:30Z", "businessDate": "2026-11-02", "commandId": 88123,
  "aggregate": {"type": "loan", "id": 48211, "externalId": "65f1c…"}, "data": { … } }
```

Headers: `X-FM-Event-Id`, `X-FM-Event-Type`, `X-FM-Signature: t=1730542530,v1=<hex(hmac_sha256(secret, t + "." + body))>`.

## 4. Business rules

| ID | Rule | Enforced at |
|---|---|---|
| BR-EVT-01 | Events are emitted only for committed state, which the outbox guarantees | Outbox in the command transaction |
| BR-EVT-02 | Consumers must deduplicate by `id`; the CBA never reuses ids | Event envelope |
| BR-EVT-03 | A subscription failing continuously for 24 h is auto-paused and alerts fire | Dispatcher |
| BR-EVT-04 | Delivery order is preserved per aggregate within a subscription; a failed delivery blocks later events for the same aggregate only | Dispatcher |
| BR-EVT-05 | Secret rotation: both the old and new secret sign deliveries for 7 days, then the old one is retired | Subscription config |
| BR-EVT-06 | Payloads carry identifiers and financial figures, never PII beyond `externalId` and `accountNo` [A] | Schema registry |
| BR-EVT-07 | Replay is limited to 90 days and is itself a command (audited, maker-checker optional) | Replay API |
| BR-EVT-08 | Capability events are the only integration path between capabilities (ADR-011); a capability never reads another's tables | Dependency rule |

## 5. Data model

```sql
-- [V] db/migrations/tenant/0004_outbox.sql (S9): plus aggregate_external_id; event_uid is evt_<ULID>; the tenant role may
-- insert and read events and set dispatched_at only. Subscriptions and deliveries come with P5.
CREATE TABLE outbox_event (id BIGSERIAL PRIMARY KEY, event_uid TEXT UNIQUE NOT NULL, type TEXT NOT NULL, version SMALLINT NOT NULL,
  aggregate_type TEXT, aggregate_id BIGINT, payload JSONB NOT NULL, command_id BIGINT, created_at TIMESTAMPTZ DEFAULT now(), dispatched_at TIMESTAMPTZ);
CREATE INDEX ix_outbox_pending ON outbox_event (id) WHERE dispatched_at IS NULL;
CREATE TABLE webhook_subscription (id BIGSERIAL PRIMARY KEY, url TEXT NOT NULL, secret_enc BYTEA NOT NULL, event_types TEXT[] NOT NULL,
  active BOOLEAN DEFAULT true, paused_reason TEXT);
CREATE TABLE webhook_delivery (id BIGSERIAL PRIMARY KEY, subscription_id BIGINT, outbox_id BIGINT, attempt INT, status TEXT, http_status INT,
  response_snippet TEXT, next_attempt_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now(), UNIQUE (subscription_id, outbox_id, attempt));
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET/POST/PUT/DELETE /hooks`, `/hooks/{id}`, `GET /hooks/template` | Fineract [V] | Web hooks: `name: 'Web'`, `config[{fieldName:'Payload URL'|'Content Type'}]`, `events[{entityName, actionName}]`; the HMAC secret is a config field |
| `GET/PUT /externalevents/configuration` | Fineract [V] | Per-tenant on/off per event type |
| `GET /notifications`, `PUT /notifications` (mark read) | Fineract [V] | In-app notifications for back-office users |
| `GET /hooks/{id}/deliveries?status=`, `POST /hooks/{id}/deliveries/{deliveryId}?command=redeliver` | [Extension] | Delivery log and redelivery |
| `POST /externalevents/replay` (`{fromDate, toDate, types[], aggregateId, hookId}`) | [Extension] | Replay window per BR-EVT-07 |
| `GET /externalevents/schemas` | [Extension] | JSON Schemas per event type and version |

## 7. Service-layer responsibilities

`Outbox.add()` (called by handlers; [V] S9 `ctx.emit` in command handlers, `addOutboxEvents` for jobs), `OutboxDispatcher` (worker; [V] S9 `src/platform/outbox`, with a `QueueSink` to the `outboxEvent` Bull queue), `WebhookDeliverer` (reuses the framework's Bull `sendWebhook` pattern, hardened), `Signer`, `SubscriptionService`.

## 8. Dependencies

platform-core. All domain modules produce events.

## 9. Integration

veend-tenant needs a new endpoint `POST /cba/events` that verifies the signature, deduplicates via an `event_uid` unique index, and dispatches to handlers (M4). A Kafka sink is P9.

## 10. Authorization

`CREATE/UPDATE/READ_WEBHOOK`, `REPLAY_EVENTS`.

## 11. Transactional & accounting implications

None. Events describe postings already committed.

## 12. Edge cases

- Consumer down for days: deliveries go to the DLQ after 15 attempts, and ops replays by range.
- Event schema evolution: add fields only; a breaking change means a `version` bump with dual emission for 3 months.

## 13. Testing

Outbox/commit atomicity (kill between commit and dispatch: the event is still delivered). Signature verification test vectors. Ordering per loan under concurrency.

## 14. Status & gaps

The outbox is implemented (S9, 2026-12-09): `outbox_event`, `ctx.emit`, and the dispatcher with SKIP LOCKED, NOTIFY and a queue sink. Crash tests are in `test/platform/outbox/` (ADR-006 implementation notes). Subscriptions, signing, delivery, the DLQ, replay and the APIs are P5. The framework has a basic `sendWebhook` job ([V] `src/services/queue/workers.ts`) with a 5-minute re-queue that can deliver twice ([V] D1.3 G5). It will be replaced with the design above.
