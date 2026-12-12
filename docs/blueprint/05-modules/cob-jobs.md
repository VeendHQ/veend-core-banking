# Module: Close of Business (COB) and Scheduled Jobs

> Phase: P4 · Priority: P0 · Status: Spec draft
> Capability: **Platform (L1) for the runner; classification steps (FR-COB-07/09) belong to Credit risk** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Fineract reference: `fineract-cob`, `fineract-provider/.../cob/loan/*` ([V] `CheckLoanRepaymentOverdueBusinessStep`, `UpdateLoanArrearsAgingBusinessStep`, `SetLoanDelinquencyTagsBusinessStep`, `ApplyChargeToOverdueLoansBusinessStep`, `AddPeriodicAccrualEntriesBusinessStep`), `LoanCOBPartitioner`, `InlineLoanCOBExecutorServiceImpl`, `DelinquencyBucket`/`DelinquencyRange` ([V] `fineract-core/.../delinquency/domain/`), `m_business_date`, `m_loan_arrears_aging`
> veend-tenant touchpoints: none in the CBA today. veend-tenant computes arrears and defaults locally (`sweepLoanDefaults`, `markLoanDefaulted`, `checkOverdueTenureLoans` from the Aging report) ([V] D2.3 F7). [A] Whether LendLot runs Fineract's COB jobs in production is unknown; check `job` and `job_run_history`.

## 1. Overview & business purpose

End-of-day processing that keeps every active loan's financial state correct as of the business date:
- detect due and overdue installments
- compute arrears aging and delinquency classification
- apply overdue penalties
- post periodic accruals
- verify invariants
- produce report snapshots

It also hosts the scheduler for other periodic jobs.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-COB-01 | Run COB per tenant for the COB date (business date − 1), triggered automatically after the business-date roll |
| FR-COB-02 | Partition active loans (status 300/700, and 601 for recovery tracking) into chunks. Process them in parallel with bounded concurrency. Resumable |
| FR-COB-03 | Per-loan steps (in order): due check → overdue/arrears aging → overdue penalties → periodic accrual → delinquency classification → NPA/interest-suspension → invariant check → stamp `last_cob_date` |
| FR-COB-04 | Tenant steps: report snapshots (`rpt_aging_detail`, `rpt_active_loans_summary`), trial-balance check, `cob.completed` event |
| FR-COB-05 | Inline COB for a single loan before any online command when it lags behind |
| FR-COB-06 | Operations: view run status, retry failed partitions, re-run a date (idempotent), pause COB per tenant |
| FR-COB-07 | Delinquency buckets per product. The default set is the **CBN MFB prudential bands**: Performing (0), Pass & Watch (1–30), Substandard (31–60), Doubtful (61–90), Lost (≥ 91), with an IFRS 9 stage per band (see [writeoff-provisioning BR-WO-04/04b](writeoff-provisioning.md#4-business-rules)). Reporting bands for aging and maturity profiles (1–30, 31–60, 61–90, 91–180, 181–360, > 360, as in CBN MMFBR 763) are separate from classification. Tag history per loan |
| FR-COB-09 | **Interest-in-suspense step** after classification: moves newly due interest on Substandard-or-worse loans to INTEREST_IN_SUSPENSE (BR-WO-04c), and reverses it on cure |
| FR-COB-08 | Emit events: `loan.installment_due`, `loan.overdue` (first day), `loan.delinquency_changed`, `loan.npa_changed` |

## 3. Features

| Feature | MVP? |
|---|---|
| Business-date roll per tenant timezone | Yes |
| Partitioned, resumable COB | Yes |
| Arrears aging + delinquency buckets | Yes: replaces the local `daysOverdue` and `isDefaulted` logic over time (M4) |
| Overdue penalties | Yes (enabled per product) |
| Periodic accrual | Yes (for ACCRUAL_PERIODIC products) |
| NPA flag + interest suspension | Yes (policy configurable; [A] CBN prudential guidelines: 90 days) |
| Invariant check | Yes |
| Deposit steps (accrual, payout due, maturity, funding-window expiry) | Yes (P5-D; see [fixed-deposits](fixed-deposits.md)) |
| Loan interest recalculation step | No |
| Capitalised income / buy-down amortisation | No |

## 4. Business rules

| ID | Rule |
|---|---|
| BR-COB-01 | **Days past due** (DPD) = `cobDate − oldest_unpaid_installment.due_date`, where an installment is unpaid when its outstanding exceeds `graceOnArrearsAgeing` tolerance (the product's `arrearsTolerance` amount) |
| BR-COB-02 | **Overdue** when DPD > `graceOnArrearsAgeing` days. `loan.overdue` is emitted on transition only |
| BR-COB-03 | **Bucket** = the range containing DPD. On a change, write a `loan_delinquency_history` row and emit an event |
| BR-COB-04 | **NPA** when DPD ≥ `npaAfterDays` (default 90). For ACCRUAL_PERIODIC, stop accruing interest on NPA loans and track suspended interest off-balance. For ACCRUAL_UPFRONT, [A] finance must decide on reversal of accrued but unpaid interest on NPA (R-FIN-05) |
| BR-COB-05 | **Periodic accrual** (ACCRUAL_PERIODIC): for each installment, accrue `interest_due × elapsedDays/periodDays` up to the COB date, minus already accrued. Post an ACCRUAL transaction (type 10) with a unique key `(loan, cobDate, 'ACCRUAL')`. Fees and penalties accrue on their due date |
| BR-COB-06 | **Penalties** per [charges BR-CHG-05], unique per (loan_charge source, installment, occurrence) |
| BR-COB-07 | **Invariant:** `loan.*_outstanding = Σ installments(due − paid − waived − written_off)`, and `Σ journal_line(LOAN_PORTFOLIO role accounts, loan_id) = principal_outstanding`. A violation sets the loan `integrity_hold=true` (blocking further commands except reads) and raises a P1 alert |
| BR-COB-08 | COB for date D cannot start until COB for D−1 has SUCCEEDED for that tenant |
| BR-COB-09 | During a partition's processing, online commands on its loans wait up to 3 s for the lock, then return 409, as Fineract's `COBApiFilter` does, with `Retry-After` |

## 5. Data model

```sql
CREATE TABLE cob_run (id BIGSERIAL PRIMARY KEY, cob_date DATE UNIQUE NOT NULL, status TEXT NOT NULL, started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ,
  partitions_total INT, partitions_ok INT, partitions_failed INT, stats JSONB);
CREATE TABLE cob_partition (run_id BIGINT REFERENCES cob_run(id), idx INT, loan_id_from BIGINT, loan_id_to BIGINT,
  status TEXT NOT NULL, attempts INT DEFAULT 0, error JSONB, PRIMARY KEY (run_id, idx));
CREATE TABLE delinquency_bucket (id BIGSERIAL PRIMARY KEY, name TEXT UNIQUE);
CREATE TABLE delinquency_range (id BIGSERIAL PRIMARY KEY, bucket_id BIGINT REFERENCES delinquency_bucket(id), classification TEXT, min_days INT, max_days INT);
CREATE TABLE loan_delinquency (loan_id BIGINT PRIMARY KEY REFERENCES loan(id), dpd INT NOT NULL, range_id BIGINT, overdue_since DATE,
  overdue_principal NUMERIC(19,6), overdue_interest NUMERIC(19,6), overdue_fee NUMERIC(19,6), overdue_penalty NUMERIC(19,6),
  is_npa BOOLEAN DEFAULT false, npa_since DATE, as_of DATE NOT NULL);
CREATE TABLE loan_delinquency_history (id BIGSERIAL PRIMARY KEY, loan_id BIGINT, range_id BIGINT, from_date DATE, to_date DATE);
-- loan_product.terms.delinquencyBucketId references delinquency_bucket
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET /jobs`, `POST /jobs/{jobId}?command=executeJob`, `GET /jobs/{jobId}/runhistory` | Fineract [V] | The COB job (`Loan COB`) and periodic jobs are listed here |
| `GET /businessdate`, `POST /businessdate` | Fineract [V] | `COB_DATE` advances when the run completes |
| `GET/POST/PUT/DELETE /delinquency/ranges`, `/delinquency/buckets` | Fineract [V] | DPD buckets |
| `GET /loans/{id}?associations=delinquency` [A version]; `POST /loans/{id}/delinquency-actions` [A version] | Fineract [V] route family | Delinquency tags and pauses |
| `POST /internal/cob/...` | Fineract [V] (`/v1/internal/cob`) | Internal only: retry a partition, pause/resume, catch up one loan |
| `GET /cobruns?fromDate=&toDate=`, `GET /cobruns/{date}` | [Extension] | Run and partition status; also as `/runreports/COBRunStatus` |

## 7. Service-layer responsibilities

- `CobOrchestrator` (clock-side): creates the run and partitions, enqueues Bull jobs.
- `CobPartitionWorker`: per loan, runs `LoanCobPipeline` steps in **one transaction per loan**, so a failure only affects that loan.
- `DelinquencyClassifier`, `AccrualCalculator`, `PenaltyApplier`, `InvariantChecker`, `ReportSnapshotter`.

## 8. Dependencies

platform-core (business date), loan-lifecycle, loan-transactions, charges, schedule engine, accounting, reporting (snapshots), events.

## 9. Integration

Events listed in FR-COB-08 and `cob.completed`. veend-tenant can drive arrears notifications and recovery assignment from `loan.overdue` and `loan.delinquency_changed` (M4), replacing the Aging-report polling.

## 10. Authorization

`READ_COB`, `EXECUTE_COB` (retry, catch-up), `UPDATE_DELINQUENCY_BUCKET`, `PAUSE_COB` (PLATFORM_ADMIN or TENANT_ADMIN).

## 11. Transactional & accounting implications

| Step | Postings |
|---|---|
| Periodic accrual | Dr INTEREST_RECEIVABLE / Cr INTEREST_ON_LOANS (and fees/penalties similarly) |
| Penalty applied (accrual) | Dr PENALTIES_RECEIVABLE / Cr INCOME_FROM_PENALTIES |
| NPA interest suspension (periodic) | No accrual; suspended interest tracked in `loan.attributes.suspendedInterest` and memo account [A] |
| Provisioning | Monthly, not daily (see [writeoff-provisioning](writeoff-provisioning.md)) |

## 12. Edge cases

| Case | Behaviour |
|---|---|
| Worker crash mid-partition | Per-loan transactions mean finished loans keep their `last_cob_date`. A retry skips them (`WHERE last_cob_date < cobDate`) |
| Business date advanced several days (outage) | One COB run per missed date, sequentially. Inline COB covers loans touched in between |
| Backdated repayment after COB has run for later dates | The replay recomputes allocations. The next COB re-derives DPD and bucket from current state (DPD is not incremental) |
| A loan in integrity hold | Skipped by COB and listed in the run report |

## 13. Testing

- Time-travel tests: fixed product, simulate 400 days of COB with repayment patterns, and compare DPD, bucket, accrual and penalties with Fineract golden output.
- Resumability: kill a worker at random points; the end state is identical to a clean run.
- Performance: 1M synthetic loans, 30-minute target (overview §5).

## 14. Status & gaps

**Built (P4, 2026-12-11): the orchestrator, inline COB and the periodic-accrual step.**

- **Runs** (`src/platform/cob/`, migration `tenant/0019_cob.sql`): `START_COB` creates the run for a date and its partitions of up to 500 items per target. BR-COB-08 is enforced: one run per date, after D−1 succeeded, never past the COB date, not while paused (403 `error.msg.cob.previous.date.not.closed`, `.date.already.closed`, `.date.not.closed`, `.paused`). Starting a date again returns its run.
- **Processing:** processes claim partitions with `SKIP LOCKED` and a lease (15 min), so a dead process's partition is taken over. Each item closes in its own transaction under an advisory lock and is stamped in `cob_item.last_cob_date`, so a rerun or a takeover skips it. A failing item is recorded in `cob_item_failure`; the run ends FAILED and the scheduler stops for the tenant until `RETRY_COB`. A succeeded run runs the tenant steps (the kernel's trial-balance check, FR-COB-04, into `stats.trialBalance`) and emits `cob.completed`.
- **Scheduling (FR-COB-01):** the clock leader catches each tenant up after every tick, one date at a time, in the background (`src/jobs/cob.ts`). Shutdown hands partitions back as PENDING.
- **Step slots:** capabilities register targets, steps (slots: due 10, arrears 20, penalties 30, accrual 40, classification 50, NPA 60, invariants 90) and tenant steps in `cobRegistry`. Lending registers the LOAN target (statuses 300, 700, 601, activated on or before the date) and the ACCRUAL step (BR-COB-05, one type-10 transaction per loan per date, unique index). Undoing a disbursement reverses the accruals too.
- **Inline COB (FR-COB-05):** every loan command names its loan; the command bus first closes it for the latest run's date, in the command's transaction. A loan COB holds answers Fineract's 409 `error.msg.loan.locked` with `Retry-After: 5` after the 3 s lock timeout (BR-COB-09).
- **API [Extension]:** `GET /cobruns`, `GET /cobruns/{id or date}` (with partitions and failed items), `POST /cobruns?command=pause|resume` (PAUSE_COB), `POST /cobruns/{id or date}?command=retry` (EXECUTE_COB).
- **Tests:** `test/platform/cob/cob.test.ts`, including the kill-anywhere test: processes die at a different item on each date and one item fails once mid-transaction; the end state (transactions, ledger, stamps, runs) equals a clean run on an identical tenant.

**Built (P4, 2026-12-11): the due and arrears steps, delinquency classification (FR-COB-07, BR-COB-01–03).**

- **Arrears** (`src/capabilities/lending/engine/arrears.ts`, pure): days past due run from the oldest instalment due before the day whose outstanding exceeds the product version's `inArrearsTolerance`; delinquent days are days past due less `graceOnArrearsAgeing`, never below 0. The range is the bucket's band that holds the delinquent days; 0 days is performing (no range).
- **Ranges and buckets** (migration `capability/lending/0007_delinquency.sql`): each tenant is seeded with the CBN ranges (1 PASS_AND_WATCH 1–30, 2 SUBSTANDARD 31–60, 3 DOUBTFUL 61–90, 4 LOST 91+) and bucket 1 "CBN MFB prudential", marked default. A product created without `delinquencyBucketId` gets the default bucket; `null` means none. The bucket is a product column, not part of its versioned terms, as in Fineract: a change applies to every loan of the product at its next classification. Grace and tolerance come from the loan's product version.
- **Steps:** the DUE step (slot 10) emits `loan.installment_due` for each unsettled instalment due the next day. The ARREARS step (slot 20) classifies each active loan as of the run's date + 1, as Fineract's COB classifies as of the business date. Every loan command also reclassifies its loan as of the business date, so a repayment moves it back at once. Classification never goes back in time.
- **Records and events:** `loan_delinquency` holds the latest classification (days, overdue by component, range). `loan_delinquency_tag` is the range history (added on, lifted on; one open tag per loan; no deletes). Events: `loan.overdue` when delinquent days leave 0, `loan.overdue_cleared` when they return to 0, `loan.delinquency_changed` with the previous and current range.
- **API:** Fineract's `/delinquency/ranges` and `/delinquency/buckets` (READ/CREATE/UPDATE/DELETE_DELINQUENCY_BUCKET and _RANGE; tenant admins hold them), with its validation codes and 403s (`error.msg.loan.delinquency.age.days,invalid`, `error.msg.loan.delinquency.bucket.ages.overlaped`, entity duplicated or linked). `GET /loans/{id}` gains `delinquent` (Fineract's CollectionData) and `delinquencyRange`; `inArrears` is now `delinquent.delinquentDays > 0`. `GET /loans/{id}/delinquencytags` (READ_DELINQUENCY_TAGS) lists the history. Loan products take `delinquencyBucketId` and show `delinquencyBucket` and `delinquencyBucketOptions`.
- **Tests:** `test/platform/capabilities/lending/delinquency.test.ts`: the pure rules at the band edges; the API and its errors; and one loan carried by the scheduler through about six months of COB runs (Pass & Watch, Substandard, back on repayment, Lost after maturity, lifted at payoff), with the tag history and events. The loan engine's conformance scenarios now classify on four dates.

**Built (P4, 2026-12-11): overdue penalties (BR-COB-06, charges BR-CHG-05).**

- The PENALTIES step (slot 30) applies the product's overdue charge as Fineract 1.9's `ApplyChargeToOverdueLoansBusinessStep`: Fineract's `penalty-wait-period`, `grace-on-penalty-posting` and `backdate-penalties-enabled` settings (configurations 4–6), recurring occurrences, and an additional instalment for dates after maturity. Details and departures: [charges §14](charges.md).
- Idempotent: each penalty is a `loan_overdue_charge` row unique per loan, charge, instalment and occurrence, and the item stamp skips a loan already closed for the date.
- Steps read tenant settings through the step's `settings` list: the runner reads them under the owner role before the steps run, because capability roles cannot read the configuration table.
- Accrual-periodic loans book penalties in the ACCRUAL step (slot 40) the day they are applied; the schedule-based accrual leaves them out so they are not counted twice.

**Built (P4, 2026-12-11): the NPA flag and interest in suspense (BR-COB-04, FR-COB-09).**

- The NPA step (slot 60) flags an active loan non-performing while its oldest overdue instalment, as the arrears step classified it for the COB date + 1, is more than the product's `overdueDaysForNPA` days past due (Fineract 1.9's "Update Non Performing Assets" rule), and clears the flag when it no longer is. `GET /loans/{id}` shows `isNPA`; event `loan.npa_changed`.
- Interest in suspense follows [writeoff-provisioning BR-WO-04c](writeoff-provisioning.md): while NPA, the loan's booked, unpaid interest is held in INTEREST_IN_SUSPENSE instead of income, reconciled by the NPA step and after every repayment, reversal, waiver or refund; the periodic accrual of an NPA loan books into suspense directly (ACCRUAL_SUSPENDED). Details: writeoff-provisioning §14.

**NPA departures, for review:**

- BR-COB-04 says to stop accruing NPA interest and track it off-balance (Fineract skips NPA loans in its accrual job). The built step follows BR-WO-04c and FR-COB-09 instead: accrual continues into a liability, so the receivable shows what the borrower owes and the GL shows what is suspended.
- BR-COB-04's default of 90 days is not applied: as in Fineract, a product without `overdueDaysForNPA` has no NPA loans. Onboarding sets it per product.
- Fineract's `accountMovesOutOfNPAOnlyOnArrearsCompletion` is not offered (only `false` is accepted): a loan leaves NPA as soon as it is no longer more than the NPA days past due.
- [A version] Entering or leaving NPA is decided at close of business only, as Fineract's job; a repayment releases collected interest at once but the flag changes at the next run.

**Built (P4, 2026-12-11): the invariant check and integrity hold (BR-COB-07).**

- The INVARIANTS step (slot 90; `src/capabilities/lending/loans/integrity.ts`, pure check in `engine/integrity.ts`; migrations `capability/lending/0010_integrity_hold.sql`, `tenant/0022_loan_integrity_hold_permission.sql`) checks every disbursed loan: each schedule component's balance equals its instalments' due − paid − waived − written off; under any accounting rule but NONE, the loan's LOAN_PORTFOLIO lines equal its principal balance and its OVERPAYMENT lines its overpayment balance; under ACCRUAL_UPFRONT, each receivable equals the matching balance.
- A loan that disagrees is held (`loan.integrity_hold`, with what disagreed): every command on it but reads gets 403 `error.msg.loan.integrity.hold` [Extension]; close of business skips it without stamping it (the target's `held` hook), so it is closed again once released; the run's report lists held loans (`stats.integrityHolds`); event `loan.integrity_hold_placed` (`severity: 'P1'`) is the alert. `GET /loans/{id}` shows `integrityHold` [Extension].
- Release [Extension]: `POST /loans/{id}?command=releaseintegrityhold` (RELEASEINTEGRITYHOLD_LOAN), always with a checker, refused while the records still disagree (403 `error.msg.loan.integrity.issues.remain`). Event `loan.integrity_hold_released`.
- Tests: `test/platform/capabilities/lending/integrity.test.ts` injects drift into a loan's instalments and into its account balance. A probe run of the COB, penalty, NPA, delinquency, G3 and loan API suites with violations made fatal found none.

**Integrity departures, for review:**

- Accrual-periodic receivables are not compared: they follow the days accrued, and interest collected before it is accrued can leave them below the balance (the open accrual-periodic decision).
- The loan's custom fields (`/datatables/loandata`) can still be written while it is held: they hold no money.
- The alert is the outbox event; wiring it to the on-call pager comes with the operations alerting work.

**Delinquency departures from Fineract, for review:**

- [A version] The arrears tolerance applies to classification; Fineract 1.9's classification ignores it and uses it only for arrears ageing. With the default tolerance of 0 they agree.
- [A version] A bucket naming an unknown range id is refused with 404; Fineract ignores the id. Changes to ranges are checked against the range permissions; Fineract checks DELINQUENCY_BUCKET for both.
- [A version] `GET /loans/{id}/delinquencytags` answers 404 for an unknown loan; Fineract answers `[]`.
- [A version] A loan that leaves ACTIVE (paid off, overpaid, written off) has its tag lifted. Whether Fineract keeps the last tag on a written-off loan needs checking against D12.
- Not built: Fineract's delinquency pauses (`/loans/{id}/delinquency-actions`), installment-level delinquency, and the IFRS 9 stage per band (with provisioning, writeoff-provisioning BR-WO-04b).

**Departures from §5–§7, for review:**

- Partitions are claimed from the database by the clock process, not Bull jobs; extra worker processes can join by claiming the same way, without a queue. A partition names its target, so deposits (P5-D) get their own.
- The item stamp is `cob_item (target, item_id, last_cob_date)`, not a column on `loan`, so any target can be stamped without touching its tables.
- Pause, resume and retry are `?command=` verbs on `/cobruns`, not `/internal/cob`: they need the caller's permissions and the command log, which `/internal` callbacks don't have. A new top-level extension needs an architect review (api-design §3 rule 10).

**Built (P4, 2026-12-11): the report snapshot (FR-COB-04), `/jobs` and `/runreports/COBRunStatus` (§6).**

- **REPORT_SNAPSHOTS** (lending tenant step, order 85, after INTEGRITY_HOLDS and before the trial-balance check): one `rpt_loan_snapshot` row per active loan for the COB date, with the loan summary's figures, the arrears step's overdue amounts and days, and the office, client and account names as they were. A rerun replaces the date's rows. Dailies older than 31 days are pruned; month-ends are kept. The run's closing transaction now has a 10-minute statement timeout (the tenant steps work over the whole portfolio).
- **The compat reports** `Aging Detail` and `ActiveLoansSummary` read the latest snapshot ([reporting §14](reporting.md#14-status--gaps)).
- **`/jobs`** (Fineract): jobs are code (`src/platform/jobs`); Loan COB is job 1 (`LA_COB`). Its history is the finished `cob_run` rows (`cron` when the clock started them, `application` when a user did); a RUNNING run shows as `currentlyRunning`. `POST /jobs/1?command=executeJob` (EXECUTEJOB_SCHEDULER) starts the next due COB date as the caller and answers 202; the clock carries it on within a minute. Unknown job: Fineract's 404 `error.msg.sheduler.job.id.invalid` (sic).
- **`/runreports/COBRunStatus`** [Extension]: the `/cobruns` list as a report (READ_COB).

**Departures, for review:**

- One per-loan snapshot table instead of §5's two (`rpt_aging_detail`, `rpt_active_loans_summary`): the summary's filters (product, and later officer, fund and purpose) and its distinct-client count cannot be answered from rows summed per office.
- Not served: `PUT /jobs/{jobId}` (cron and active flag: jobs are fixed in code) and Fineract's `/scheduler` start/stop (pause COB through `/cobruns`).
- executeJob refuses with 403 `error.msg.cob.run.failed` [Extension] while the last run is FAILED; Fineract would start the job and record a failure.
- [A version] Job date-times are ISO-8601 UTC; runhistory `limit` is 1 to 1000 (default 200).

**Performance run (P4, 2026-12-12; target: 1M active loans in under 30 minutes, §13 and overview §5).**

`scripts/perf/cob-perf.ts` builds a throwaway database, books five template loans through the API (cash, accrual-periodic with a 1-day NPA threshold and a suspense account, accrual-upfront with an overdue penalty, and two partly repaid), clones them to N loans, and runs close of business day by day with worker processes. Each day it records time, loans per second, failures, integrity holds, the trial balance and whether every GL account's striped balance equals its journal lines. It was run on the development laptop (8 cores, 16 GB, Postgres.app 17 with stock settings, editor and other apps open), so the figures are a floor, not a sizing.

| Run | Loans/s | Notes |
|---|---|---|
| Before tuning: 20,000 loans, 4 workers × 6 | 105 | 90 statements per loan per night; on the NPA day 66–83 loans failed with deadlocks |
| After tuning: 20,000 loans, 4 × 6 | 172–216 | 40–48 statements per loan; every day succeeded |
| 100,000 loans, 6 × 4, 3 days | 177–187 | Every day succeeded, the NPA day (20,000 loans) included; no retries; closing steps (snapshots, trial balance) 4–5 s |
| 20,000 loans, 6 × 4, prepared statements off / on | 200–209 / 241–272 | `DB_PREPARED_STATEMENTS=true` |
| 1,000,000 loans, 8 × 4, prepared statements on | 455 for the first 250,000 | Seeded in 5 min. The laptop then ran out of memory (swap full, load average 250–500) and the run was stopped at 705,000 loans |

At the 455 loans/s seen before the laptop started swapping, 1M loans take about 37 minutes. Per loan, the database spends roughly 20 ms of CPU (less with prepared statements) and the worker about 10 ms. The work spreads over worker processes and a database server, so the 30-minute target needs about 600 loans/s on production-sized hardware. That needs measuring with the same script on staging before G4.

What the run changed:

- **Fewer round trips per loan** (ADR-002 notes): consecutive steps of one capability share one role switch, and the hold check joins them; role and `search_path` change in one statement; the loan, account, balance and instalment reads are reused within the item's transaction until it writes or locks (`QueryOptions.reuse`); step settings and earlier failures are read once per partition.
- **Less client CPU:** transaction statements bypass Sequelize's per-query layer (a fifth of a worker's CPU).
- **GL balance stripes per transaction** (kernel migration 0012): with the stripe taken from the journal entry, an item posting two entries (the accrual, then the NPA suspension) updated the same account on two stripes, and two items deadlocked. The stripe is now the transaction's (its id mod 64, up from 8).
- **Retry on conflict:** an item rolled back for a deadlock, lock timeout or serialization failure is run again up to `COB_ITEM_ATTEMPTS` (3) times before it counts as failed; each retry is logged.
- **Lease renewal:** a process renews its partition claim every third of the lease (15 minutes) as items close, so only a dead process's partition is taken over; a process whose partition was taken over stops (it logs it). Without this, on the swapping laptop, slow partitions outlived the lease and two processes closed the same loans in lockstep.

**Not built yet:** comparison with Fineract's accrual journals (D12), and the 1M run on production-like hardware.

- [A] Whether production LendLot runs COB or accrual jobs; if not, current GL accruals depend only on ACCRUAL_UPFRONT at disbursement.
- [A] The arrears policy that veend-tenant's `sweepLoanDefaults` uses, so that CBA buckets match the business definition of "default".
