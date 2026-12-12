# Module: Write-off, Recovery, Charge-off and Provisioning

> Phase: P4 · Priority: P0 (fixes DF-04) · Status: Write-off, undo and recovery payments built in P3 (2026-12-11; see [loan-transactions](loan-transactions.md) §14); interest in suspense, provisioning, bulk write-off and the classification engine built in P4 (2026-12-11/12, §14); charge-off and ECL to come
> Capability: **Credit risk (owns the single classification engine for loans and overdrafts, provisioning and ECL)** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Fineract reference: `LoanTransactionsApiResource` commands `writeoff`, `undowriteoff`, `recoverypayment`, `chargeOff`, `undoChargeOff` ([V] `:592-610`); `ChargeOffLoanCommandHandler`; `AccrualBasedAccountingProcessorForLoan.createJournalEntriesForWriteOffs` (`:1379`), `createJournalEntriesForRecoveryRepayments` (`:1983`); `ProvisioningCriteria`, `ProvisioningCategory` (seed: STANDARD, SUB-STANDARD, DOUBTFUL, LOSS; [V] `0002_initial_data.xml:10141-10156`), `ProvisioningEntry`
> veend-tenant touchpoints: `jobs.writeOffLoan` (local flag only), `jobs.insuranceClaimed` (local only), `markLoanDefaulted` ([V] D2.3 F7)

## 1. Overview & business purpose

This module recognises credit losses correctly in the books. It covers:
- **write-off**: derecognising the outstanding balance as a loss
- **recovery**: income from collections after write-off, including insurance claims
- **charge-off**: an accounting classification that keeps the loan collectable while moving it off performing income
- **provisioning**: a periodic loan-loss allowance by aging category

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-WO-01 | **Write-off** a loan (status 300 → 601) as of a date, with a reason code and note. All outstanding principal, interest, fees and penalties are written off. Decided 2026-12-11: the loss *posted* is only what was booked and is unpaid; interest never accrued (ACCRUAL_PERIODIC) is dropped without a posting |
| FR-WO-02 | **Undo write-off** (the latest one, if no recoveries posted after it) |
| FR-WO-03 | **Recovery repayment** on a 601 loan: amount, value date, payment type (incl. `INSURANCE`), external ref. Income goes to INCOME_FROM_RECOVERY. Idempotent like repayments |
| FR-WO-04 | **Charge-off** (status stays 300, flag `charged_off`), with GL reclassification per Fineract's charge-off accounts. Optional in MVP (enabled per tenant) [A] |
| FR-WO-05 | **Provisioning criteria**: categories × DPD ranges × % per product group, with the provision expense and allowance GL accounts. The default template is the CBN MFB set (PERFORMING, PASS_AND_WATCH, SUBSTANDARD, DOUBTFUL, LOST; BR-WO-04). Fineract's seeded STANDARD/SUB-STANDARD/DOUBTFUL/LOSS categories map onto it at migration |
| FR-WO-06 | **Provisioning run** (monthly): compute the required allowance per loan (outstanding principal × category %). Post the **delta** versus the previous run as one journal entry per category/product. Maker-checker to post |
| FR-WO-07 | Reports: write-off register, recovery register, provisioning schedule |
| FR-WO-09 | **Expected credit loss** (recovery-team F-37; phase P7-G): `ECL = EAD × PD × LGD (× discount)`. 12-month PD for Stage 1, lifetime PD for Stages 2–3. PD from roll-rate/transition matrices per product segment (from COB delinquency history), LGD from recovery history and collateral coverage. Forward-looking overlay as a management input. A monthly ECL run produces the IFRS impairment allowance; the **regulatory risk reserve** = max(0, prudential provision − IFRS ECL), transferred via [shareholder-management](shareholder-management.md) FR-SHR-07. Model parameters are versioned and approved [A: model validation by finance/risk] |
| FR-WO-10 | **Provision billing / provision loans / provision overdrawn accounts** (F-31–F-33): the monthly run covers loans and overdrawn CASA (classification from FR-SAV-07), with per-account provision detail ("provision loans") and a posted summary ("provision billing") |
| FR-WO-08 | Bulk write-off: `POST /batches` with `writeoff` requests (up to 500 loans, per-item results) for the portfolio clean-up during migration |

## 3. Features

| Feature | MVP? |
|---|---|
| Write-off, undo | Yes |
| Recovery repayment (incl. insurance) | Yes |
| Provisioning criteria + monthly run | Yes |
| Charge-off / undo charge-off | Optional (tenant flag) |
| Fraud classification | No |
| Partial write-off | No (Fineract also writes off the full outstanding) |

## 4. Business rules

| ID | Rule |
|---|---|
| BR-WO-01 | Write-off is allowed only on ACTIVE loans with outstanding > 0. The write-off date is ≥ the last transaction value date and ≤ the business date |
| BR-WO-02 | After write-off, standard repayments are rejected (or auto-routed to recovery when `route_repayments_to_recovery=true`; recommended because veend-tenant's collection jobs keep running) |
| BR-WO-03 | Undo write-off is allowed only if no recovery came after it, and is maker-checker |
| BR-WO-04 | Provisioning category by DPD at the run date. The **default template is the CBN MFB prudential classification**: PERFORMING 0 DPD; PASS_AND_WATCH 1–30; SUBSTANDARD 31–60; DOUBTFUL 61–90; LOST ≥ 91. Rates are 1% general on PERFORMING and specific 5% / 20% / 50% / 100%. [V] These reproduce Pettysave MFB's booked provision exactly: specific ₦14,184.05k and general ₦1,997.98k on its MMFBR 761 buckets ([input review §2.2](../09-input-reviews/recovery-team-2026-10.md#22-loan-classification-the-cbn-return-and-the-par-report-disagree-materially)). Templates for other licence types (e.g. finance company) are configurable [A: confirm with compliance per licence] |
| BR-WO-04a | **Exposure basis** is an explicit criteria parameter: `TOTAL_OUTSTANDING_PRINCIPAL` (default), `TOTAL_OUTSTANDING` (principal + interest + fees), or `PAST_DUE_ONLY`. It is printed on every provisioning entry and on the CBN 761 output, so a classification report and a regulatory return can never silently use different bases (the Pettysave discrepancy) |
| BR-WO-04b | **IFRS 9 stage** is derived alongside: Stage 1 = 0–30 DPD; Stage 2 = 31–90 (or significant increase in credit risk, e.g. restructured within the cure period); Stage 3 = ≥ 91 or written off. ECL is measured per FR-WO-09 |
| BR-WO-04c | **Interest in suspense**: from SUBSTANDARD onward, newly due interest is not taken to income. It is booked Dr INTEREST_RECEIVABLE / Cr INTEREST_IN_SUSPENSE (liability), and released to income only when collected. For ACCRUAL_UPFRONT products, interest already recognised for those installments is reclassified to suspense on the classification change [A: finance policy] |
| BR-WO-05 | Written-off loans carry 0 provision (already derecognised) |
| BR-WO-06 | A provisioning run is idempotent per run date. Re-running replaces the unposted draft; a posted run can only be reversed by the next run's delta |

## 5. Data model

```sql
-- write-off and recovery use loan_transaction types WRITEOFF(6) and RECOVERY_REPAYMENT(8)
ALTER TABLE loan ADD COLUMN written_off_on DATE, ADD COLUMN writeoff_reason TEXT, ADD COLUMN charged_off BOOLEAN DEFAULT false;
CREATE TABLE provision_category (id SMALLSERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL);
CREATE TABLE provisioning_criteria (id BIGSERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL);
CREATE TABLE provisioning_criteria_definition (criteria_id BIGINT REFERENCES provisioning_criteria(id), category_id SMALLINT REFERENCES provision_category(id),
  min_days INT NOT NULL, max_days INT NOT NULL, provision_pct NUMERIC(9,6) NOT NULL,
  liability_account_id BIGINT REFERENCES gl_account(id), expense_account_id BIGINT REFERENCES gl_account(id),
  PRIMARY KEY (criteria_id, category_id));
CREATE TABLE provisioning_criteria_product (criteria_id BIGINT REFERENCES provisioning_criteria(id), product_id BIGINT REFERENCES loan_product(id), PRIMARY KEY (product_id));
CREATE TABLE provisioning_entry (id BIGSERIAL PRIMARY KEY, run_date DATE UNIQUE NOT NULL, status TEXT NOT NULL CHECK (status IN ('DRAFT','POSTED')),
  journal_entry_id BIGINT, command_id BIGINT);
CREATE TABLE provisioning_entry_line (entry_id BIGINT REFERENCES provisioning_entry(id), product_id BIGINT, category_id SMALLINT, office_id BIGINT,
  outstanding NUMERIC(19,6), required NUMERIC(19,6), previous NUMERIC(19,6), delta NUMERIC(19,6), PRIMARY KEY (entry_id, product_id, category_id, office_id));
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `POST /loans/{id}/transactions?command=writeoff` (`transactionDate`, `note`) | Fineract [V] | Maker-checker; status 601 |
| `POST /loans/{id}/transactions?command=undowriteoff` | Fineract [V] |  |
| `POST /loans/{id}/transactions?command=recoverypayment` | Fineract [V] | Repayments on a written-off loan are routed here (D6 §4) |
| `POST /loans/{id}/transactions?command=chargeOff|undoChargeOff` [A version] | Fineract [V] on newer releases | Charge-off where policy uses it |
| `POST /batches` with `writeoff` requests | Fineract [V] | Bulk write-off |
| `GET/POST/PUT/DELETE /provisioningcriteria`, `/provisioningcriteria/{id}`, `/provisioningcriteria/template` | Fineract [V] | CBN buckets and rates (BR-WO-04a basis recorded) |
| `GET/POST /provisioningentries`, `GET /provisioningentries/{id}`, `GET /provisioningentries/{id}/entries`, `POST /provisioningentries/{id}?command=createjournalentry|recreateprovisioningentry` | Fineract [V] | Draft → posted |
| `GET /provisioningcategory` | Fineract [V] |  |
| `GET /loans/{id}/classification`, `GET /runreports/LoanClassification?R_asOf=&R_basis=` | [Extension] (Credit-risk engine output) | Single classification source for PAR, provisioning and CBN 761 |
| `GET/POST /eclmodels`, `POST /eclruns`, `POST /eclruns/{id}?command=approve|post` | [Extension] | IFRS 9 ECL (FR-WO-09/10) |

## 7. Service-layer responsibilities

Commands `WriteOffLoan`, `UndoWriteOff`, `RecoveryRepayment`, `ChargeOff`, `UndoChargeOff`, `CreateProvisioningEntry`, `PostProvisioningEntry`. `ProvisioningCalculator` (pure).

## 8. Dependencies

loan-lifecycle, loan-transactions, cob-jobs (DPD), accounting.

## 9. Integration

Events `loan.written_off`, `loan.writeoff_undone`, `loan.recovery_posted`, `provisioning.posted`. veend-tenant's `writeOffLoan` job becomes: call the CBA write-off, then set the local flag on success (M3).

## 10. Authorization

`WRITEOFF_LOAN` (+ `_CHECKER`, mandatory), `UNDOWRITEOFF_LOAN` (+ `_CHECKER`), `RECOVERYPAYMENT_LOAN`, `CHARGEOFF_LOAN` (+ `_CHECKER`), `CREATE_PROVISIONING`, `POST_PROVISIONING` (+ `_CHECKER`).

## 11. Transactional & accounting implications

| Event | Debit | Credit |
|---|---|---|
| Write-off (accrual) | LOSSES_WRITTEN_OFF (principal + accrued interest/fees/penalties) | LOAN_PORTFOLIO, INTEREST_/FEES_/PENALTIES_RECEIVABLE |
| Write-off (accrual-upfront, unearned interest) | INTEREST_ON_LOANS (reverse unearned portion) [A finance policy] | INTEREST_RECEIVABLE |
| Recovery | Clearing (payment type, e.g. INSURANCE clearing) | INCOME_FROM_RECOVERY |
| Interest to suspense (Substandard or worse) | INTEREST_RECEIVABLE (or INTEREST_ON_LOANS when reclassifying upfront-recognised interest) | INTEREST_IN_SUSPENSE (liability) |
| Suspended interest collected | INTEREST_IN_SUSPENSE | INTEREST_ON_LOANS |
| Provision increase | PROVISION_EXPENSE | PROVISION_ALLOWANCE (contra-asset) |
| Provision release | PROVISION_ALLOWANCE | PROVISION_EXPENSE (or recovery income) |

If the loan was provisioned, finance may prefer write-off against the allowance (Dr PROVISION_ALLOWANCE) rather than straight to expense. **[A] Policy decision.** It is configurable: `writeoff_against_allowance` (bool).

## 12. Edge cases

- Write-off on a loan with an unposted overpayment: invalid, since an overpaid loan has no outstanding.
- Collections arriving through veend-tenant's normal repayment pipeline after write-off: routed to recovery when the flag is on. The compat `repayment` on a 601 loan returns 200 with a recovery transaction.
- Migration: loans flagged `isWriteOff` in veend-tenant but ACTIVE in LendLot are **written off at migration** with value date `writeOffDate`, after finance approval (D6 §5 step T6).

## 13. Testing

Golden: write-off and recovery journals versus Fineract. Provisioning delta property (Σ deltas over runs = current required). Bulk write-off idempotency.

## 14. Status & gaps

- **Built (P3, 2026-12-11):** write-off, undo write-off and recovery payments (FR-WO-01–03, BR-WO-01–03); see [loan-transactions](loan-transactions.md) §14.
- **Built (P4, 2026-12-11): interest in suspense (BR-WO-04c), on Fineract's NPA flag** (`src/capabilities/lending/loans/npa.ts`; migrations `capability/lending/0009_npa.sql`, `capability/kernel/0011_interest_in_suspense.sql`; tests `test/platform/capabilities/lending/npa.test.ts`).
  - When suspension starts: the COB NPA step flags a loan non-performing while its oldest overdue instalment is more than the product's `overdueDaysForNPA` days past due (Fineract 1.9's rule). A product without it never suspends.
  - What is suspended: every bit of interest the loan owes that was booked (its INTEREST_RECEIVABLE balance) is held in INTEREST_IN_SUSPENSE (a liability), under both accrual rules. Under accrual-upfront that reclassifies the interest recognised at disbursement (Dr interest income, Cr suspense); under accrual-periodic, later accruals post Dr receivable, Cr suspense. Fees and penalties are not suspended. Cash loans book no interest before it is paid, so there is nothing to suspend.
  - Release: collected interest goes back to income straight after the repayment; all of it when the loan stops being NPA. A write-off takes the suspense off the receivable (WRITEOFF_SUSPENDED), so suspended interest is neither income nor a loss (`changes.interestFromSuspense` [Extension]). Undoing the disbursement reverses the suspense entries.
  - GL: accrual products with `overdueDaysForNPA` must map `interestInSuspenseAccountId` [Extension] to a liability (the default chart has 36, "Interest in suspense", 21300).
- **Built (P4, 2026-12-12): provisioning (FR-WO-05/06, BR-WO-04/04a/05/06)** in Fineract's shapes, `/provisioningcategory`, `/provisioningcriteria` and `/provisioningentries` (`src/capabilities/lending/provisioning/`, `src/api/fineract/provisioning.ts`; migrations `capability/lending/0012_provisioning.sql`, `capability/kernel/0013_loan_loss_allowance.sql`, `tenant/0024_provisioning_permissions.sql`; tests `test/platform/capabilities/lending/provisioning.test.ts`).
  - Categories: seeded with the CBN classes (1 PERFORMING … 5 LOST) in place of Fineract's STANDARD/SUB-STANDARD/DOUBTFUL/LOSS. Criteria give each category an inclusive days-past-due range, a percentage and two accounts; a loan product is in at most one criteria. The default chart gets 12900 "Allowance for loan losses" (a contra-asset under 12000) and criteria 1 "CBN MFB prudential" with BR-WO-04's rates on 12900 and 52000, mapping no product.
  - A run (one per date, BR-WO-06) classifies every active loan of a mapped product by its days past due at the run date (Fineract's: the date less the oldest unpaid instalment's due date), takes the criteria's exposure basis (BR-WO-04a: outstanding principal by default, or total outstanding, or past due only), and sums the required allowance per office, currency, product, category and pair of accounts, rounded half-even to the currency. Written-off loans are not active, so they carry none (BR-WO-05).
  - Where the loans come from: the business date reads them live; an earlier date reads that day's COB snapshot (kept 31 days and every month-end), and is refused without one.
  - Posting (`?command=createjournalentry`) always waits for a checker. It sets the run against the latest posted run and posts each line's delta as one journal entry (`P<entryId>`; Dr provision expense / Cr allowance, or the reverse); a key the previous run had and this one has not is released in full. So a key's posted deltas always add up to its latest allowance (a property test). Posting a run dated on or before the latest posted one is refused; a posted run is never rebuilt or posted again; a draft can be rebuilt (`?command=recreateprovisioningentry`). Event `provisioning.posted`.
  - Departures from Fineract (ADR-012 extensions, marked in the code): delta posting instead of reversing the previous run and posting in full; the exposure basis; a one-day range (maxAge = minAge) allowed; account types checked; reads ask for READ_PROVISIONCATEGORY / READ_PROVISIONCRITERIA / READ_PROVISIONENTRIES; Fineract rounds each loan's amount before summing, here each line is rounded [A version].
  - Owner: Credit risk (`src/capabilities/risk/provisioning/`), since the classification engine below (first built in lending; its tables moved by `capability/risk/0001_classification.sql`).
- Built (P4, 2026-12-12): the classification engine (ADR-011; roadmap "Classification engine"), in Credit risk (`src/capabilities/risk/classification/`).
  - Classes: the provision categories with a days-past-due range [Extension]; the five seeded CBN MFB categories are the classes (PERFORMING 0, PASS_AND_WATCH 1–30, SUBSTANDARD 31–60, DOUBTFUL 61–90, LOST 91–99999), disjoint by a database constraint. Categories made through the API have no range and class no loan; a class cannot be deleted.
  - COB step CLASSIFICATION (slot 50, after arrears, penalties and accrual): each active loan's exposure as of the COB date is read from lending through the kernel (`registerExposureSource`/`readExposure`, kernel API 1.3.0) under lending's role: days past due (the date less the oldest overdue due date, from lending's arrears step), outstanding principal, total outstanding, past due, NPA. The class goes with the three amounts into `classification_snapshot` for that date; a class change emits `risk.classification_changed`; a loan with no exposure (written off, closed) leaves the snapshot. A tenant step marks the date complete (`classification_run`) and keeps dailies 31 days, month-ends always.
  - One set of figures (R-REG-01): provisioning runs read the snapshot of their date and take each loan's class from it (a run for a date whose COB has not run, the business date included, is refused); a criteria's definitions must name a class and repeat its range, so a criteria cannot class loans differently from the return. `GET /runreports/LoanClassification` [Extension] totals the same snapshot per class, with `R_exposureBasis` and the basis and date printed in `x-report-metadata` (BR-WO-04a): the source of PAR-by-class and of CBN 761 when regulatory reporting is built (BR-REG-09).
  - Days past due are as of the COB date. The veend-tenant reports (`Aging Detail`, `ActiveLoansSummary`) keep Fineract's count as of the next morning, one day more, from the same overdue date; a test holds the two together.
  - Not yet: CASA overdrafts (FR-WO-10, with deposits: they register an exposure source and a COB target), the IFRS 9 stage (BR-WO-04b), and moving veend-tenant's PAR reports onto the snapshot (with Insight, which owns report snapshots under ADR-011).
- Built (P4, 2026-12-12): bulk write-off (FR-WO-08). `POST /batches` already took 500 requests with per-item results, so the write-off itself was the change: a write-off sent again with an `externalId` it already holds for that loan answers as the original did (`changes.duplicate: true` [Extension], the same transaction id) and writes nothing (BR-TXN-01, as repayments). Without an `externalId`, per-item `Idempotency-Key` headers replay the same way; a resend with neither is refused per loan (403 `error.msg.loan.writeoff.not.allowed`, the loan is no longer active), as in Fineract. Without `enclosingTransaction` each loan stands alone; with it, one refusal leaves every loan active. Measured: 500 loans in about 10 s in one batch, a full resend in about 3 s (`test/platform/capabilities/lending/bulk-writeoff.test.ts`). Each item is held separately where maker-checker is on for WRITEOFF_LOAN, so the migration's clean-up runs as a caller holding CHECKER_SUPER_USER.
- Not built yet: the IFRS 9 stage (BR-WO-04b) and ECL (FR-WO-09), overdrawn current accounts (FR-WO-10), the reports (FR-WO-07), charge-off, and `entityType` 4 (PROVISIONING) on the run's lines in `GET /journalentries`.
- veend-tenant uses local flags only ([V] DF-04).
- [A] Finance policies: unearned-interest treatment under upfront accrual; write-off against allowance; provisioning percentages; charge-off usage.
