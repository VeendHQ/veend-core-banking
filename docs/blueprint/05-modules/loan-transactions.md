# Module: Loan Transactions (repayment, allocation, reversal, adjustments)

> Phase: P3 · Priority: P0 · Status: Repayment, replay, reversal, overpayment refund, interest waiver, write-off and recovery built (2026-12-11)
> Capability: **Lending** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Fineract reference: `LoanTransactionsApiResource:578-616`, `LoanAccountDomainServiceJpa.makeRepayment`, `LoanTransaction`, `LoanTransactionType` ([V] `:26-78`), `transactionprocessor/impl/*` (`FineractStyleLoanRepaymentScheduleTransactionProcessor` = `mifos-standard-strategy`), `m_loan_transaction_repayment_schedule_mapping`
> veend-tenant touchpoints: `makeRepayment` (all repayment channels; `paymentTypeId:1`, date = today), `undoRepayment` (match by amount) ([V] D2.2 T1–T2, D2.3 F3–F4)

## 1. Overview & business purpose

This module records every post-disbursement monetary event on a loan, allocates it to installment components using the product's strategy, keeps the summary and status current, and posts the matching journal entries. It is the module most exposed to the double-posting and value-date defects found in D2 (DF-01, DF-02, DF-05).

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-TXN-01 | **Repayment:** `amount > 0`, `valueDate` (default = business date; ≤ business date; ≥ disbursement date), `paymentType` (code), `externalRef` (Fineract `externalId`; required for OAuth2 clients, derived for Basic-auth consumers), `note`. Returns the transaction id, the allocation, the new status and outstanding |
| FR-TXN-02 | **Exactly-once:** `UNIQUE(payment_type_id, external_ref)` plus `Idempotency-Key` |
| FR-TXN-03 | **Allocation** by strategy (MVP: `mifos-standard-strategy` = Penalties → Fees → Interest → Principal per installment, oldest due first, then future installments in order, then overpayment). Other strategies are added as live products require [A] |
| FR-TXN-04 | **Backdated** transactions trigger replay of later transactions (see [processing §2](../04-target-architecture/processing.md#2-loan-transaction-processing-the-replay-model)) with delta postings |
| FR-TXN-05 | **Reversal** by transaction id, or by `(paymentType, externalRef)`. Marks the original reversed, replays later transactions, posts contra-entries, and may reopen a CLOSED loan. Policy guards: reversal window and maker-checker threshold |
| FR-TXN-06 | **Overpayment** → OVERPAID(700), with the excess held in the OVERPAYMENT liability. **Refund** of overpayment (by cash or transfer reference) |
| FR-TXN-07 | **Waive interest** (amount, date) and **waive charges** (see [charges](charges.md)) |
| FR-TXN-08 | **Goodwill credit / merchant refund**: not in MVP |
| FR-TXN-09 | Transaction list and detail with allocation |
| FR-TXN-10 | Compat T1: `POST /loans/{id}/transactions?command=repayment` returns `{officeId, clientId, loanId, resourceId, changes:{transactionDate, transactionAmount, …}}`. T2: `POST /loans/{id}/transactions/{txId}?command=undo` |

## 3. Features

| Feature | MVP? |
|---|---|
| Repayment (all channels via payment type) | Yes |
| Backdated repayment with replay | Yes |
| Reversal (by id or ref), reopen | Yes |
| Overpayment and refund | Yes |
| Interest waiver | Yes |
| Prepayment / foreclosure quote and payoff | Yes (via the payoff-quote and repayment of the quote) |
| Recovery repayment (after write-off) | Yes (see [writeoff-provisioning](writeoff-provisioning.md)) |
| Re-age, re-amortize | Yes (P7-R, [restructuring-rescheduling](restructuring-rescheduling.md)) |
| Charge-back, merchant refund, payout refund, goodwill | No (P9) |
| Bulk repayment import | Yes: `POST /batches` (up to 500 repayment requests, each idempotent; per-item results) for payroll files |

## 4. Business rules

| ID | Rule |
|---|---|
| BR-TXN-01 | `(payment_type, external_ref)` is unique per tenant **forever**. A duplicate returns the original transaction (compat: 200 with the original `resourceId`; native: 409 `DUPLICATE_EXTERNAL_REF` with a link) |
| BR-TXN-02 | `valueDate ≤ businessDate` and `≥ actualDisbursementDate`, and not in a closed GL period. Older than `max_backdate_days` needs approval |
| BR-TXN-03 | Repayments are only allowed on ACTIVE(300) or OVERPAID(700) loans. On WRITTEN_OFF(601) they are routed to a recovery repayment |
| BR-TXN-04 | **mifos-standard-strategy:** for installments in due-date order where `due_date ≤ valueDate` (in arrears or due), pay penalties → fees → interest → principal of that installment before the next. Then apply the remainder to future installments in order (same component order). Any remainder becomes overpayment. **Golden-test against Fineract.** |
| BR-TXN-05 | Rounding is not needed at allocation (amounts are already currency-scaled). The input amount is rounded to currency digits on intake; a sub-minor-unit amount is rejected |
| BR-TXN-06 | **Replay determinism:** order by `(value_date, booking sequence id)`. Re-allocation must equal what would have happened had the transactions arrived in value-date order |
| BR-TXN-07 | **Reversal policy:** by default allowed within `reversal_window_days` (30) without approval when the amount is ≤ threshold; otherwise maker-checker. Remita/IPPIS-sourced reversals are allowed only for OPS_SUPERVISOR (the current UI blocks them entirely; [V] `Loans.js:4557`) |
| BR-TXN-08 | Installment completion: `completed_on` is the value date of the transaction that zeroed it. It is reset on reversal |
| BR-TXN-09 | Inline COB catch-up runs before processing if `loan.last_cob_date < cobDate` |

## 5. Data model

`loan_transaction` (see [data-architecture](../04-target-architecture/data-architecture.md#3-core-tenant-schema-mvp)) plus:

```sql
CREATE TABLE loan_txn_allocation (txn_id BIGINT REFERENCES loan_transaction(id), installment_id BIGINT REFERENCES loan_installment(id),
  principal NUMERIC(19,6) DEFAULT 0, interest NUMERIC(19,6) DEFAULT 0, fee NUMERIC(19,6) DEFAULT 0, penalty NUMERIC(19,6) DEFAULT 0,
  PRIMARY KEY (txn_id, installment_id));
CREATE TABLE loan_txn_charge_paid (txn_id BIGINT REFERENCES loan_transaction(id), loan_charge_id BIGINT REFERENCES loan_charge(id),
  installment_number SMALLINT, amount NUMERIC(19,6) NOT NULL);
CREATE TABLE loan_txn_relation (from_txn_id BIGINT, to_txn_id BIGINT, relation TEXT CHECK (relation IN ('REVERSAL','REPLAYED','TOPUP_CLOSE','REFUND_OF')),
  PRIMARY KEY (from_txn_id, to_txn_id, relation));
CREATE INDEX ix_ltx_loan_date ON loan_transaction(loan_id, value_date, id) WHERE NOT reversed;
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `POST /loans/{id}/transactions?command=repayment` (T1) | Fineract [V] | `transactionDate`, `transactionAmount`, `paymentTypeId`, `externalId`, `note`; derived idempotency when `externalId` is absent (D6 §4) |
| `POST /loans/{id}/transactions?command=goodwillCredit|payoutRefund|merchantIssuedRefund|interestPaymentWaiver|waiveinterest|chargeRefund|creditBalanceRefund|refundByCash|foreclosure|prepayLoan` | Fineract [V] (`LoanTransactionsApiResource`) | Overpayment refund = `creditBalanceRefund`; interest waiver = `waiveinterest` |
| `GET /loans/{id}/transactions/{txId}`, `GET /loans/{id}/transactions/template?command=...` | Fineract [V] |  |
| `POST /loans/{id}/transactions/{txId}` (adjust; `transactionAmount: 0` reverses) (T2) | Fineract [V] | Reversal posts contra entries and reopens the loan where needed |
| `POST /loans/{id}/transactions/{txId}?command=undo` [A version] | Fineract [V] on newer releases | Explicit undo where the pinned version has it |
| `GET /loans/{id}/transactions/external-id/{externalId}` [A version] | Fineract [V] route family | Reverse-by-reference: look up by `externalId`, then adjust by id |
| `POST /batches` (non-enclosing) with repayment requests | Fineract [V] | Batch repayments; per-item result |
| `GET /loans/{id}?associations=transactions` with `type{id, code, repayment...}`, `date[y,m,d]`, portions | Fineract [V] |  |
| `GET /loans/{id}/transactions?paymentTypeId=&externalId=`  | [Extension] query parameters | Register lookup for reconciliation |

## 7. Service-layer responsibilities

- Commands: `MakeRepayment`, `ReverseTransaction`, `RefundOverpayment`, `WaiveInterest`, `BatchRepayments` (fan-out with per-item transactions).
- Domain: `AllocationStrategy` (interface: `allocate(loanState, txn) → allocations`), `MifosStandardStrategy`, `ReplayEngine`, `PostingDeltaCalculator`.

## 8. Dependencies

loan-lifecycle (aggregate), schedule engine (installment dues), charges, accounting, organisation (payment types), COB (inline catch-up).

## 9. Integration

Events: `loan.repayment_posted` (with allocation and `externalRef`), `loan.transaction_reversed`, `loan.closed`, `loan.overpaid`, `loan.reopened`. veend-tenant uses these to update its mirror and stop mandates (M4), replacing `payoff`'s local closure logic.

## 10. Authorization

`REPAYMENT_LOAN`, `ADJUST_LOAN` (reversal), `REFUND_LOAN`, `WAIVEINTERESTPORTION_LOAN`. Maker-checker on `ADJUST_LOAN` beyond the policy window or threshold.

## 11. Transactional & accounting implications

| Event | Debit | Credit |
|---|---|---|
| Repayment | Clearing (payment type) or FUND_SOURCE | LOAN_PORTFOLIO (principal), INTEREST_RECEIVABLE (interest), FEES_RECEIVABLE (fee), PENALTIES_RECEIVABLE (penalty), OVERPAYMENT (excess) |
| Repayment (CASH rule) | Clearing | LOAN_PORTFOLIO, INTEREST_ON_LOANS, INCOME_FROM_FEES, INCOME_FROM_PENALTIES, OVERPAYMENT |
| Reversal | Mirror of the original | |
| Replay delta | Only changed component amounts (e.g. principal → interest reclass: Dr LOAN_PORTFOLIO / Cr INTEREST_RECEIVABLE) | |
| Refund overpayment | OVERPAYMENT | Clearing |
| Interest waiver (accrual) | INTEREST_ON_LOANS | INTEREST_RECEIVABLE |

All lines carry `loan_id` and `client_id`. The entry date is the value date.

## 12. Error handling & edge cases

| Case | Behaviour |
|---|---|
| Same provider ref twice (webhook redelivery) | BR-TXN-01: the original is returned. Logged as a duplicate |
| Concurrent repayments on the same loan | Serialised by `FOR UPDATE`. Both succeed in order |
| Repayment on an APPROVED (not disbursed) loan | 403 with Fineract's invalid-state code |
| Backdated repayment before a penalty's trigger date | Replay removes the penalty, with an ACCRUAL_ADJUSTMENT posting (see charges §12) |
| Reverse a transaction on a CLOSED loan | Reopens to ACTIVE; emits `loan.reopened` |
| Reverse when a later transaction has been reversed already | Replay considers only non-reversed transactions |
| Value date in a closed period | 403 with Fineract's closed-period code |
| Repayment amount with 3 decimals for NGN | 400 |
| Remita deduction posted twice by veend-tenant with the same `${loanId}_${date}` | The facade replays the first (derived key) and returns the same `resourceId` |

## 13. Testing

- Golden fixtures: allocation sequences (on time, early, partial, late, overpay, multiple installments, backdated, reversal) for each live strategy, kobo-exact vs Fineract.
- Property tests: Σ allocations = amount − overpayment; outstanding never negative; replay(order permutation by value date) is idempotent.
- Concurrency: 50 parallel repayments with distinct refs give 50 transactions and correct totals; 50 parallel with the **same** ref give 1 transaction.
- Compat: recorded `makeRepayment` and `undoRepayment` payloads.

## 14. Status & gaps

- [V] P3 2026-12-11: the LoanEngine has the allocation of BR-TXN-04 for the three product strategies, overpayment, refund, interest waiver and write-off as pure events with their postings.
- [V] P3 2026-12-11, repayments (`src/capabilities/lending/loans/transactions.ts`, `engine/replay.ts`):
  - **T1** `POST /loans/{id}/transactions?command=repayment` (REPAYMENT_LOAN). FR-TXN-01 checks (BR-TXN-02, -03, -05), the allocation, status and outstanding in `changes` [Extension]. Exactly once (FR-TXN-02): an `Idempotency-Key` for OAuth2 callers, a key derived from loan, date, amount, payment type, external id and note for Basic callers (24 h). An external id is unique per tenant for good (BR-TXN-01; stricter than `(payment_type, external_ref)`): the same one again on the same loan answers with the original transaction, on another loan 403.
  - **Replay** (FR-TXN-04, BR-TXN-06, processing §2): every repayment, backdated or not, and every reversal re-runs allocation over the loan's repayments in `(value date, id)` order. A repayment whose allocation changes keeps its id: its new allocation is a new `allocation_version`, the old one is kept in `loan_transaction_reallocation` (lending migration 0004), and only the difference is posted, as REPAYMENT for parts that grew and REPAYMENT_ADJUSTMENT (the mirror, kernel migration 0008) for parts that shrank, sourced to the repayment. [A version] Fineract 1.9 instead reverses a re-allocated transaction and books a new one with a new id; keeping the id means a caller that stored it can still undo it.
  - **T2** `POST /loans/{id}/transactions/{txId}[?command=undo]` and `/transactions/external-id/{ref}` (ADJUST_LOAN): amount 0 undoes (reverses the repayment's entries with its adjustments, replays, reopens a closed or overpaid loan); a non-zero amount adjusts (undo plus a replacement repayment). Installment `completed_on` and the loan's closing date follow the repayment that settled them (BR-TXN-08).
  - **Policy:** a repayment dated more than `max-backdate-days` back waits for REPAYMENT_LOAN_CHECKER (BR-TXN-02). An undo or adjustment waits for ADJUST_LOAN_CHECKER when the repayment is older than `reversal-window-days` (configuration id 2, default 30), or came by REMITA or IPPIS (BR-TXN-07: a checker stands in for the OPS_SUPERVISOR role).
  - **Batch repayments:** `POST /batches` without `enclosingTransaction`, one item per repayment, each in its own transaction.
  - Tests: `test/platform/capabilities/lending/replay.test.ts` (arrival-order permutation property, conservation) and the repayment section of `loans-api.test.ts` (backdated replay with delta postings, reversal and reopen, overpayment and adjustment, checker holds, batch).
- [V] P3 2026-12-11, waivers and refunds:
  - **Waive interest** (FR-TXN-07): `POST /loans/{id}/transactions?command=waiveinterest` (WAIVEINTERESTPORTION_LOAN). Takes interest off the installments in due-date order as of its value date; only an active loan, not more than the interest then outstanding. A waiver that clears what is owed closes the loan.
  - **Refund of an overpayment** (FR-TXN-06): `?command=creditBalanceRefund` (CREDITBALANCEREFUND_LOAN, Fineract type 20). Only an overpaid loan, not more than the overpayment held; refunding all of it closes the loan (700 → 600), and undoing that refund holds it again (600 → 700, a new `reopenOverpaid` move).
  - Both take their place in the replay's value-date order with repayments, are undone through ADJUST_LOAN (amount 0 only), and never change amount: a backdated repayment or a reversal that would leave a waiver waiving interest already paid, or a refund refunding more than is held, is refused (403 `error.msg.loan.transaction.conflicts.with.waiver` / `.conflicts.with.refund`, [Extension]); the waiver or refund is undone first. [A version] Fineract re-processes them silently instead.
  - Permissions (tenant migration 0015) are granted to no baseline role: operations staff get them through `/roles`.
- [V] P3 2026-12-11, write-off (decided 2026-12-11, option (a): only what was booked is a loss):
  - `?command=writeoff` (WRITEOFF_LOAN): everything owed comes off every installment (`*_written_off`) and the loan closes as written off (601), dated not before its last repayment, waiver or refund. The loss posted is the principal plus the interest, fees and penalties its receivable roles hold, read from the ledger (`loanRoleBalances`, kernel accounting): what was booked and is unpaid. Under ACCRUAL_PERIODIC, interest not yet accrued was never income and is dropped without a posting; under ACCRUAL_UPFRONT everything was booked at disbursement; under CASH only principal posts. `changes` reports writtenOffAmount, lossPosted and notBooked [Extension].
  - `?command=undowriteoff` (UNDOWRITEOFF_LOAN, tenant migration 0016): reverses the write-off's entries, puts back what it took off the installments, and reopens the loan (601 → 300). It always waits for a checker (writeoff-provisioning BR-WO-03), unless the caller holds CHECKER_SUPER_USER.
  - `writeoffReasonId` (FR-WO-01) is stored on the loan (lending migration 0005) and cleared by the undo; it is not checked until the codes module lands.
  - A written-off loan takes no repayments, and its transactions cannot be undone until the write-off is (BR-TXN-03).
  - [A version] Check against Fineract's write-off journal entries for an accrual-periodic loan once D12 pins the version.
  - Until the end-of-day runner accrues periodic loans, their receivables hold only what was posted at disbursement, so a write-off posts principal only; the catch-up of BR-TXN-09 comes with the runner.
- [V] P3 2026-12-11, recovery payments (writeoff-provisioning FR-WO-03, BR-WO-02, BR-WO-03):
  - `?command=recoverypayment` (RECOVERYPAYMENT_LOAN, tenant migration 0017; transaction type 8): Dr fund source or the rail's clearing account, Cr INCOME_FROM_RECOVERY (the RECOVERY posting rule, TOTAL part). The loan stays written off. Dated from the write-off to the business date; not more than the write-off less what was recovered (Fineract 1.9 compares with the whole write-off only). Exactly once like a repayment; backdated beyond `max-backdate-days` waits for a checker.
  - `route-repayments-to-recovery` (configuration id 3, on by default, BR-WO-02): a repayment on a written-off loan is booked as a recovery (`changes.routedToRecovery`), because veend-tenant's collections keep coming after a write-off. Off, it is refused as before.
  - A recovery can be undone by `?command=undo` (amount 0), not adjusted. The write-off cannot be undone while a recovery stands (BR-WO-03; Fineract 1.9 does not check this).
  - `GET /loans/{id}` shows `summary.totalRecovered` and `summary.writeoffReasonId` when set, as Fineract does.
  - Commands now name the tenant settings they read (`settings` on the definition), and the bus hands them in as `ctx.settings`: a capability's role cannot read the settings table.
- Not built yet: waiving charges (with loan charges); the reversal amount threshold of BR-TXN-07 (no amount set); inline COB catch-up (BR-TXN-09, with the COB runner); transaction limits on repayments (FR-PLT-11 needs the amount's currency, which the request does not carry).
- [A] The strategy codes of live products.
- [A] Whether any loans in production use interest recalculation (which changes allocation semantics).
- [A] Finance policy on reversal windows and thresholds.
