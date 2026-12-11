# Module: Loan Lifecycle (origination → closure)

> Phase: P3 · Priority: P0 · Status: Spec draft
> Capability: **Lending (`LoanEngine` on the account kernel)** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Fineract reference: `Loan`, `LoanStatus` ([V] `fineract-core/.../LoanStatus.java:28-39`), `LoansApiResource:688-698, 1357-1383`, `LoanWritePlatformServiceJpaRepositoryImpl.disburseLoan`, `LoanApplicationWritePlatformService`, `m_loan_topup`
> veend-tenant touchpoints: `createLoan` (15 call sites), `approveLoan` (25), `disburseLoan` (24), `undoApproval` (4), `rejectLoan` (4), `getLoan` (30), `getLoanSchedule` (12) ([V] D2.2)

## 1. Overview & business purpose

This module manages the loan aggregate from application to closure: submission, approval (with undo), rejection or withdrawal, disbursement (with undo), top-up, and closure. It owns `loan`, `loan_installment` (persisting the schedule-engine output) and `loan_charge` instances. Money-moving transactions after disbursement belong to [loan-transactions](loan-transactions.md).

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-LN-01 | **Submit** (`100`): client (ACTIVE), product (ACTIVE), principal, numberOfRepayments, optional rate override within the product range, expectedDisbursementDate, submittedOn (≤ business date), charges (default from the product), attributes (`loanReason`, `channel`), externalId |
| FR-LN-02 | **Approve** (`200`): approvedOn (≥ submittedOn, ≤ business date), optional `approvedLoanAmount` ≤ proposed. Freeze `terms` and the schedule |
| FR-LN-03 | **Undo approval** (`200 → 100`), only if not disbursed |
| FR-LN-04 | **Reject** (`100 → 500`) and **withdraw** (`100 → 400`) |
| FR-LN-05 | **Disburse** (`200 → 300`): `actualDisbursementDate` (≥ approvedOn, ≤ business date, within backdate limit), optional `transactionAmount` ≤ approved, `paymentType`, `externalRef` (the rail's transfer reference). Regenerate the schedule from the actual date. Post the DISBURSEMENT transaction and collect disbursement-time fees (`REPAYMENT_AT_DISBURSEMENT`). Under ACCRUAL_UPFRONT, recognise the interest and fee receivables |
| FR-LN-06 | **Undo disbursal** (`300 → 200`), only if there are no non-reversed repayments. Reverses all postings |
| FR-LN-07 | **Book** (composite, single command): submit + approve [+ disburse], used by veend-tenant's auto-approval flows. This replaces the copy-pasted sequence in at least 11 places ([V] DS-11) and is atomic |
| FR-LN-08 | **Top-up** (feature flag, product `canUseForTopup`): a new loan with `loanIdToClose`. At disbursement, an internal repayment closes the old loan using the payoff amount on the disbursement date. Net cash = principal − fees − payoff. Both happen in one command (fixes DF-07) |
| FR-LN-09 | **Status derivation** after every transaction: ACTIVE(300) / CLOSED_OBLIGATIONS_MET(600) / OVERPAID(700) / CLOSED_WRITTEN_OFF(601) |
| FR-LN-10 | **Read model** `GET /loans/{id}`: summary, status flags, timeline, schedule, transactions and charges. Compat shape per D2.2 §4 |
| FR-LN-11 | **Payoff quote** for a date: outstanding principal + interest due to date (per product method) + fees + penalties |
| FR-LN-12 | **Balance definitions** (RT-04; the recovery-team guide §3.3, §8). Every loan read model and report uses these exact fields, each documented in the API schema: `principalApproved`, `principalDisbursed`, `principalRepaid`, `principalNotYetDue` (BankOne's "Principal Bal."), `principalPastDue`, `totalPrincipalOutstanding` (= not-yet-due + past-due; BankOne's "Total Outst. Prin."), `interestAccrued`, `interestPastDue`, `feesUnpaid`, `penaltiesUnpaid`, `arrearsAmount` (= all past-due components), `totalOutstanding`, `daysPastDue`, `classification`, `eclStage`, `maturityDate`, `lastPaymentDate`, `lastPaymentAmount`, `nextDueDate`, `isRestructured`. **Never** substitute `totalPrincipalOutstanding` for `arrearsAmount` |
| FR-LN-14 | **Application and appraisal workflow** (recovery-team F-34). Configurable stages per product, e.g. APPLICATION → DOCUMENTS → APPRAISAL (credit analysis: income, DTI, bureau report via [regulatory-reporting](regulatory-reporting.md) FR-REG-08, collateral coverage, risk score) → RECOMMENDATION → APPROVAL (tiered authority by amount: officer / branch manager / credit committee) → OFFER → ACCEPTANCE → DISBURSEMENT. A checklist, comments and documents are kept per stage. Auto-approval stays available for veend-tenant's digital flow (`BookLoan`) |
| FR-LN-15 | **Loan tagging** for portfolio and regulatory reporting (F-63): account officer, economic sector (CBN sector list), lending model (individual/group/other), MDA and IPPIS number for payroll loans, repayment mode, region. As carried in the BankOne PAR [V structure] |
| FR-LN-13 | **Recovery read model** `GET /runreports/LoanRecoveryView?R_classification=&R_dpdGte=` (Fineract report mechanism): the fields above plus client contact, product, officer and collateral/guarantor references, for the recovery team's tools. Read-only; recovery activity (calls, promises-to-pay, visits) stays in the recovery system and never changes balances |

## 3. Features

| Feature | Sub-feature | MVP? |
|---|---|---|
| Origination | Submit, modify (pre-approval), approve/undo, reject, withdraw | Yes |
| Composite booking | `POST /batches?enclosingTransaction=true` (create → approve → disburse); separate calls still supported | Yes |
| Disbursement | Single tranche, undo, net-of-fees | Yes |
| Top-up | Atomic close of previous loan | Yes (flag; [A] business sign-off) |
| Multi-tranche | | No |
| Loan officer assignment | | No (recovery agents stay in veend-tenant) |
| Guarantors, collateral | | No |
| Loan sale / participation | | P9 ([future/investor](future/investor.md)) |

## 4. Business rules

| ID | Rule |
|---|---|
| BR-LN-01 | State machine (see the diagram). Any other transition is rejected with 403 and a Fineract state code (for example `error.msg.loan.disbursal.not.allowed` [A exact code]) |
| BR-LN-02 | Principal and repayments are within the product min/max. The rate is within min/max unless the product allows override [A] |
| BR-LN-03 | The client must be ACTIVE on submit and disburse |
| BR-LN-04 | Dates: `submittedOn ≤ approvedOn ≤ actualDisbursementDate ≤ businessDate`. A backdate beyond `max_backdate_days` needs maker-checker |
| BR-LN-05 | The disbursement amount must not exceed the approved principal |
| BR-LN-06 | On disbursement, the schedule is **regenerated** from `actualDisbursementDate`, matching Fineract. The compat GET reflects it |
| BR-LN-07 | `externalId` is unique per tenant. veend-tenant sends the Mongo `Loans._id` or `VidaBnplLoans._id` (M2) |
| BR-LN-08 | Closure: status → 600 when Σ outstanding (principal + interest + fees + penalties) = 0 and the overpaid amount is 0. Status → 700 when the overpaid amount > 0 |
| BR-LN-09 | Undo disbursal is not allowed after any repayment (reverse the repayments first) or in a closed GL period |
| BR-LN-10 | Account numbers are zero-padded 9 digits of `id` (Fineract default). veend-tenant strips leading zeros from the Aging report ([V] `jobs.js:7938`) |

```mermaid
stateDiagram-v2
    [*] --> SUBMITTED_100: submit
    SUBMITTED_100 --> APPROVED_200: approve
    APPROVED_200 --> SUBMITTED_100: undoApproval
    SUBMITTED_100 --> REJECTED_500: reject
    SUBMITTED_100 --> WITHDRAWN_400: withdraw
    APPROVED_200 --> ACTIVE_300: disburse
    ACTIVE_300 --> APPROVED_200: undoDisbursal (no repayments)
    ACTIVE_300 --> CLOSED_600: fully repaid
    ACTIVE_300 --> OVERPAID_700: repaid above obligations
    OVERPAID_700 --> CLOSED_600: refund overpayment
    CLOSED_600 --> ACTIVE_300: reversal reopens
    OVERPAID_700 --> ACTIVE_300: reversal
    ACTIVE_300 --> WRITTEN_OFF_601: write-off
    WRITTEN_OFF_601 --> ACTIVE_300: undo write-off
```

## 5. Data model

`loan` (see [data-architecture §3](../04-target-architecture/data-architecture.md#3-core-tenant-schema-mvp)), `loan_installment` (see [schedule engine §5](loan-schedule-engine.md#5-data-model)), `loan_charge` (see [charges](charges.md)), plus:

```sql
CREATE TABLE loan_topup (loan_id BIGINT PRIMARY KEY REFERENCES loan(id), closed_loan_id BIGINT NOT NULL REFERENCES loan(id),
  payoff_amount NUMERIC(19,6) NOT NULL, closing_txn_id BIGINT REFERENCES loan_transaction(id));
CREATE TABLE loan_status_history (id BIGSERIAL PRIMARY KEY, loan_id BIGINT REFERENCES loan(id), from_status SMALLINT, to_status SMALLINT,
  on_date DATE NOT NULL, command_id BIGINT NOT NULL, note TEXT);
CREATE INDEX ix_loan_client ON loan(client_id); CREATE INDEX ix_loan_status ON loan(status);
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `POST /loans` (L3) → `{officeId, clientId, loanId, resourceId}` | Fineract [V] | `externalId` unique per tenant; `Idempotency-Key`; `isTopup` + `loanIdToClose` for top-up/refinance |
| `GET /loans/{id}?associations=all|repaymentSchedule|transactions|charges&exclude=guarantors` (L8) | Fineract [V] | Minimum shape below |
| `GET /loans/external-id/{externalId}` [A version], `GET /loans?clientId=&externalId=&offset=&limit=` | Fineract [V] |  |
| `POST /loans/{id}?command=approve|undoapproval|reject|withdrawnByApplicant|disburse|undodisbursal|undolastdisbursal|disburseToSavings|assignloanofficer|unassignloanofficer` (L4–L7) | Fineract [V] (`LoansApiResource`) | Returns `{loanId, resourceId, changes}` |
| `PUT /loans/{id}` | Fineract [V] | Modify an application before approval |
| `PUT /loans/{id}/disbursements/editDisbursements` | Fineract [V] | Multi-tranche only; malformed bodies return 400 (DF-08) |
| `POST /batches?enclosingTransaction=true` with `POST /loans` → `POST /loans/$.loanId?command=approve` → `?command=disburse` | Fineract [V] (`BatchApiResource`) | Replaces the former bespoke `/loans/book`; one ACID transaction |
| `GET /loans/{id}/transactions/template?command=prepayLoan&transactionDate=` (payoff quote) | Fineract [V] | Used by veend-tenant's `payoff` once M2 lands |
| `POST /loans/{id}/transactions?command=close` | Fineract [V] | Close with obligations met where applicable |
| `GET /clients/{id}/accounts` | Fineract [V] | Loans per client |
| `GET /loans/{id}` additive fields: `delinquent`, `classification`, `restructureCount`, `appraisal` (FR-LN-12..15) | Additive fields | Optional extras |

## 7. Service-layer responsibilities

- Commands: `SubmitLoan`, `ModifyLoanApplication`, `ApproveLoan`, `UndoApproveLoan`, `RejectLoan`, `WithdrawLoan`, `DisburseLoan`, `UndoDisburseLoan`, `BookLoan` (composite), `TopUpDisburse`.
- Domain: `LoanAggregate` (pure state transitions), `LoanSummaryCalculator`, `LoanStatusDeriver`.
- Queries: `GetLoan`, `PayoffQuote`, `FindLoans`.

## 8. Dependencies

clients, loan-products, charges, schedule engine, accounting (PostingService), platform-core. Consumed by loan-transactions, COB, writeoff-provisioning, reporting and compat.

## 9. Integration

Events: `loan.submitted`, `loan.approved`, `loan.approval_undone`, `loan.rejected`, `loan.withdrawn`, `loan.disbursed`, `loan.disbursement_undone`, `loan.closed`, `loan.topup_closed_previous`.

## 10. Authorization

`CREATE_LOAN`, `UPDATE_LOAN`, `APPROVE_LOAN` (maker-checker option, with an amount threshold), `UNDOAPPROVAL_LOAN`, `REJECT_LOAN`, `WITHDRAW_LOAN`, `DISBURSE_LOAN`, `DISBURSALUNDO_LOAN` (maker-checker recommended), `READ_LOAN`.

## 11. Transactional & accounting implications

| Event | Postings (ACCRUAL_UPFRONT, the production rule) |
|---|---|
| Disburse principal P | Dr LOAN_PORTFOLIO P / Cr FUND_SOURCE or clearing P |
| Upfront fee F collected at disbursement | Dr FUND_SOURCE/clearing F / Cr INCOME_FROM_FEES F |
| Upfront accrual of the total schedule interest I and instalment fees Fi | Dr INTEREST_RECEIVABLE I, Dr FEES_RECEIVABLE Fi / Cr INTEREST_ON_LOANS I, Cr INCOME_FROM_FEES Fi |
| Undo disbursal | Exact reversal of all the above |
| Top-up | The disbursement entries above, plus an internal REPAYMENT on the old loan with payment type `TOPUP_INTERNAL`, whose clearing account nets to zero against the new disbursement |

[A] Confirm with finance that ACCRUAL_UPFRONT (full interest recognised at disbursement) is the intended policy. IFRS 9 generally expects effective-interest recognition over the term, i.e. periodic. This is a **policy decision** to flag, not a code decision (R-FIN-05).

All of a command's entries share one `journal_entry` per transaction, dated with `actualDisbursementDate`.

## 12. Error handling & edge cases

| Case | Behaviour |
|---|---|
| Disburse called twice (retry) | Idempotency replay. Without a key: 403 with Fineract's invalid-state code (already ACTIVE). Returned in Fineract's error shape |
| Rail transfer fails after CBA disbursement | `DELETE /disbursements/last` (undo) by ops (maker-checker). Replaces today's missing path |
| Booking composite fails at disbursement | The whole command rolls back; nothing is persisted. veend-tenant receives an error and can retry with the same key |
| Rate override outside the range | 422 |
| Client closed between approve and disburse | 422 |
| Top-up where payoff > new principal − fees | 422 `TOPUP_INSUFFICIENT_PRINCIPAL` |

## 13. Testing

- State-machine exhaustive tests (every state × every command).
- Golden: book → disburse for each live product, with the GET response compared field by field with Fineract for the fields in D2.2 §4.
- Concurrency: approve and reject racing gives one winner.
- Compat contract tests for L2–L10.

## 14. Status & gaps

- [V] P3 2026-12-11: the LoanEngine (`src/capabilities/lending/engine/`) has the state machine of §4 with Fineract's codes, the disbursement event (schedule regenerated from the actual date and amount, fees collected, upfront accrual) and undo disbursal.
- [V] P3 2026-12-11: FR-LN-01 to FR-LN-06 and FR-LN-10 are built. Tables `loan`, `loan_installment`, `loan_transaction` (lending migration 0003); a loan is a kernel account (ADR-011), so its number, status, terms and balances live in `financial_account`. Commands in `src/capabilities/lending/loans/commands.ts`; API in `src/api/fineract/loans.ts` and `loan-data.ts`; loandata rows on `loan.attributes` (L10). Schedules use the tenant's working days, without holiday moves, as calculateLoanSchedule does. Undo disbursal reverses every posting whose source is the disbursement transaction and marks the transactions reversed, never deleting them.
- [V] Served: `POST /loans` (L3), `POST /loans/{id}?command=approve|undoapproval|reject|withdrawnByApplicant|disburse|undodisbursal` (L4 to L7, verb case ignored as in Fineract), `GET /loans/{id}?associations=` (L8, L9), `GET /loans`, `GET /loans/external-id/{externalId}`.
- [V] P3 2026-12-11: FR-LN-07 composite booking is Fineract's `POST /batches?enclosingTransaction=true` (create → approve → disburse chained by `$.loanId`, all or nothing); see ADR-005's notes. veend-tenant can switch its copied create/approve sequences to it in M2 (migration strategy row 4).
- Not built yet: FR-LN-08 top-up, FR-LN-11 payoff quote, FR-LN-12 balance definitions beyond Fineract's summary, `PUT /loans/{id}`, `editDisbursements`, `undolastdisbursal`, `disburseToSavings`, loan officers, charges/guarantors/collateral in the read model, and the backdate limit for approval dates (BR-LN-04 is applied to disbursements; see below).
- [V] BR-LN-04 (decided 2026-12-11): a disbursement dated more than `max-backdate-days` before the business date waits for a checker with DISBURSE_LOAN_CHECKER, whatever DISBURSE_LOAN's maker-checker setting. It is a per-tenant setting (`/configurations`), seeded enabled with 3 days for weekend and holiday catch-up; disabled means no limit. Platform principals and CHECKER_SUPER_USER holders are never held, as elsewhere in maker-checker. The command bus applies it through the command's `requiresChecker` rule.
- [A] `editDisbursements` (L5): veend-tenant calls it before disbursing when it passes `approvedLoanAmount`, with a malformed body (DF-08). It is not served, so it gets 404 (Fineract refuses it for single-tranche loans too). To check in discovery whether veend-tenant stops on that failure.
- [A] Accounting-policy confirmation (upfront vs periodic).
- [A] Top-up business rules: payoff definition (interest to date vs full schedule interest).
