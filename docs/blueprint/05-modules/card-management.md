# Module: Card Management

> Phase: **P7-K** · Priority: P2 · Status: Spec draft
> Capability: **Payments (cards reuse the shared payment lifecycle and dispute workflow)** · Build depth: **minimum: processor-hosted issuance, auth-hold adapter, disputes on the shared workflow; no in-house PAN handling** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Scope origin: F-57 ([register](../03-gap-analysis/recovery-team-feature-register.md)); guide §3.7 "connect card profiles, card/cash disputes and card-related reports to the relevant customer accounts and payment transactions"
> Fineract reference: none. Related existing code: Giro `Cardrequests`, `Cardprograms`, `Cardfiles`, `services/vervecard` ([V] `bill-payment-portal/controllers`, `services`)

## 1. Overview & business purpose

This module manages debit/prepaid cards linked to CASA accounts:
- card programmes and products;
- card requests, issuance files and activation;
- PIN and limits;
- block/unblock and replacement;
- authorisation and settlement postings received from the card processor/switch;
- **card and cash (ATM) disputes**;
- card reports.

Card data is tokenised. Fineract-Mod never stores a full PAN or PIN (PCI-DSS scope minimisation).

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-CRD-01 | Card programmes/products: scheme (Verve, Mastercard, Visa), BIN range, fees (issuance, maintenance), limits (ATM, POS, web, per day), linked account types |
| FR-CRD-02 | Card profile: customer, linked CASA, token/masked PAN, expiry, status (requested, issued, active, blocked, hot-listed, expired), channels enabled |
| FR-CRD-03 | Requests and issuance: request → approval → card file to the bureau/processor → delivery → activation. Bulk requests (e.g. staff or payroll cards) |
| FR-CRD-04 | Authorisation interface with the processor: balance enquiry, hold on authorisation, release/settle on clearing (holds via [savings-current-accounts](savings-current-accounts.md) FR-SAV-06) |
| FR-CRD-05 | Settlement: daily scheme/switch settlement file → postings → reconciliation (registered control) |
| FR-CRD-06 | **Disputes**: customer card or ATM cash disputes (dispense errors, double debits, fraud) → logging, chargeback/arbitration workflow with the switch, provisional credit (optional), resolution and posting |
| FR-CRD-07 | Card controls: block/unblock, limit changes, channel toggles, replacement/renewal |
| FR-CRD-08 | Reports: cards issued, active, by status, card fees, transactions, dispute ageing |

## 3. Features & sub-features

Programmes · profiles · requests and issuance · authorisation holds · settlement · disputes · controls · reports.

## 4. Business rules & validations

| ID | Rule | Enforced at |
|---|---|---|
| BR-CRD-01 | The PAN is tokenised by the processor. Fineract-Mod stores only the token, last 4 digits and expiry. No PAN, PIN or CVV ever appears in the database, logs, events or exports (PCI-DSS scope minimisation) | Schema, log redaction test |
| BR-CRD-02 | An authorisation places a hold through the CASA holds model (FR-SAV-06) against **available** balance. If available balance is below the amount plus fees, the authorisation is declined with the scheme decline code; no partial holds | `ProcessorAdapter` |
| BR-CRD-03 | A hold with no clearing expires at T+N days [A scheme rules] and is released automatically at COB. A late clearing after expiry posts against the account and raises a reconciliation exception; it never re-creates the hold | COB step |
| BR-CRD-04 | Clearing matches an authorisation on `(rrn, stan)`. Duplicate settlement lines are rejected by the unique key. A clearing without an authorisation (offline) is posted, flagged `FORCE_POST`, and logged as an exception | Settlement poster |
| BR-CRD-05 | Daily ATM, POS and web limits are enforced at authorisation. Card limits may not exceed product limits. Raising a card limit needs a checker | Authorisation, command |
| BR-CRD-06 | Status machine: `REQUESTED → APPROVED → ISSUED → ACTIVE`, `ACTIVE ↔ BLOCKED`, and `ACTIVE/BLOCKED → HOT_LISTED | EXPIRED | CLOSED`. Hot-listing is irreversible. Only `ACTIVE` cards authorise | Kernel status-machine infrastructure |
| BR-CRD-07 | A card is linked to one `ACTIVE` CASA account of the same client; one primary card per account per product [A]. Closing or freezing the account blocks the card | Command validation |
| BR-CRD-08 | Disputes run on the **shared** dispute workflow (payments FR-PAY-12): one case table, one SLA clock per CBN consumer-protection timelines [A]. A provisional credit is optional, needs a checker, and is reversed automatically if the dispute is lost | Dispute workflow |
| BR-CRD-09 | The daily settlement file for date D must reconcile to the clearings posted for D. Any variance is an exception (reconciliation module); it is never plugged in the GL | Reconciliation control |
| BR-CRD-10 | A replacement card inherits the account, limits and channels; the old token is hot-listed in the same command | Command |
| BR-CRD-11 | Card fees follow the product fee table and post through the charges module; a failed fee debit (insufficient funds) is queued, not forced | Charges, COB |

## 5. Data model

```sql
CREATE TABLE card_product (id BIGSERIAL PRIMARY KEY, scheme TEXT, bin TEXT, name TEXT, fees JSONB, limits JSONB, active BOOLEAN);
CREATE TABLE card (id BIGSERIAL PRIMARY KEY, product_id BIGINT, client_id BIGINT, account_id BIGINT, token TEXT UNIQUE, last4 CHAR(4),
  expiry CHAR(4), status TEXT, limits JSONB, issued_on DATE);
CREATE TABLE card_request (id BIGSERIAL PRIMARY KEY, client_id BIGINT, product_id BIGINT, account_id BIGINT, status TEXT, batch_ref TEXT);
CREATE TABLE card_auth (id BIGSERIAL PRIMARY KEY, card_id BIGINT, stan TEXT, rrn TEXT, amount NUMERIC(19,6), hold_id BIGINT, status TEXT, UNIQUE (rrn, stan));
CREATE TABLE card_dispute (id BIGSERIAL PRIMARY KEY, card_id BIGINT, auth_id BIGINT, type TEXT, amount NUMERIC(19,6), status TEXT,
  provisional_credit_txn BIGINT, opened_on DATE, resolved_on DATE, resolution TEXT);
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET/POST/PUT /cardproducts`, `/cardproducts/{id}`, `/cardproducts/template` | [Extension] | Scheme, BIN, fees, limits |
| `POST /cardrequests`, `GET /cardrequests/{id}`, `POST /cardrequests/{id}?command=approve|reject|issue|activate`, `POST /batches` with card requests | [Extension] | Issuance workflow; bulk via `/batches` |
| `GET /cards/{id}`, `GET /cards?clientId=&accountId=&status=`, `PUT /cards/{id}` (limits, channels) | [Extension] | Token and last 4 only |
| `POST /cards/{id}?command=block|unblock|hotlist|replace|renew` | [Extension] commands |  |
| `POST /internal/cardprocessor/authorisations`, `POST /internal/cardprocessor/reversals` | Fineract `/internal/*` convention [V] | mTLS; holds through `savingsaccounts ... holdAmount|releaseAmount` internally |
| `POST /cardsettlements` (file), `GET /cardsettlements/{id}` | [Extension] | Daily scheme settlement |
| `POST /paymentdisputes` with `channel: CARD|ATM`, `?command=...` | [Extension] (shared with payments) | No separate card-dispute resource |
| `GET /runreports/CardsIssued`, `/runreports/CardDisputeAgeing` | Fineract [V] mechanism |  |

## 7. Service-layer responsibilities

`CardLifecycleService`, `ProcessorAdapter` (authorisation, issuance files), `CardSettlementPoster`, `DisputeWorkflow` (shared with [payments disputes](payments-transfers-bills.md) FR-PAY-12).

## 8. Dependencies

clients, savings-current-accounts (holds, debits), charges, accounting, reconciliation-exceptions, payments-transfers-bills.

## 9. Integration requirements

Card processor/switch (e.g. the Interswitch/Verve ecosystem) [A]; card bureau. Giro's existing card programme integration may be reused or migrated [A].

## 10. Authorization & permissions

`MANAGE_CARDPRODUCTS`, `REQUEST_CARD`, `APPROVE_CARDREQUEST` (`_CHECKER`), `BLOCK_CARD`, `RESOLVE_CARDDISPUTE` (+ `_CHECKER` for credits).

## 11. Transactional & accounting implications

| Event | Debit | Credit |
|---|---|---|
| Auth hold | (no posting; hold only) | |
| Clearing (POS/ATM) | SAVINGS_CONTROL | CARD_SETTLEMENT (switch) |
| Card fee | SAVINGS_CONTROL | INCOME_FROM_FEES |
| Provisional credit | DISPUTE_SUSPENSE | SAVINGS_CONTROL |
| Dispute won (switch refunds) | CARD_SETTLEMENT | DISPUTE_SUSPENSE |

## 12. Error handling & edge cases

Clearing without an auth (offline), partial reversals, duplicate settlement lines (unique RRN/STAN), and an expired hold followed by late clearing.

## 13. Testing requirements

Processor simulator; settlement reconciliation; PCI scope review (no PAN in logs/DB).

## 14. Implementation status & outstanding gaps

Not implemented. [A] Processor and scheme choice; whether Pettysave or Giro currently issue cards and on which platform.
