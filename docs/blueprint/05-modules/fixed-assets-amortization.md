# Module: Fixed Assets and Amortization

> Phase: **P7-E** (enterprise track) · Priority: P1 · Status: Spec draft
> Capability: **Finance ops** · Build depth: **minimum: GL-integrated register, period runs and journals** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Scope origin: F-05, F-06 ([register](../03-gap-analysis/recovery-team-feature-register.md)); guide §3.1 "Accounting Management menu includes GL Accounts, Account Categories, Fixed Assets and Amortization"; Pettysave BS fixed assets/accumulated depreciation, prepayments, goodwill/intangibles [V]; TB asset classes and accumulated-depreciation GLs [V]
> Fineract reference: none

## 1. Overview & business purpose

This module keeps the fixed-asset register and depreciation, plus amortization schedules for prepayments, intangibles (goodwill, software), deferred income (e.g. loan fees amortised over the term, when that policy is chosen) and preliminary expenses. All are posted to the GL automatically by period-end jobs.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-FA-01 | Asset classes (Furniture & Fittings, Motor Vehicles, Office Equipment, Computer Equipment, Plant & Machinery, Leasehold Improvement, Software, …) with method (straight-line or reducing balance), useful life, residual %, and GL mapping (cost, accumulated depreciation, depreciation expense, disposal gain/loss) |
| FR-FA-02 | Asset register: tag, description, class, branch, custodian, acquisition date and cost, supplier/invoice, status |
| FR-FA-03 | Acquisition posting (from payable, bank or capitalised), additions, revaluation (optional), transfer between branches |
| FR-FA-04 | Monthly depreciation run (idempotent per period) with a preview, approval and posting |
| FR-FA-05 | Disposal/write-off: proceeds, NBV, gain or loss posting |
| FR-FA-06 | **Amortization schedules** for prepayments (rent, insurance), intangibles and deferred items: amount, start, periods, GL pair; monthly run |
| FR-FA-07 | Reports: asset register, depreciation schedule, NBV by class (feeds the CBN 300 fixed-asset lines), amortization schedule |

## 3. Features & sub-features

Asset classes · register · acquisition/addition/transfer · depreciation run · disposal · prepaid/intangible amortization · reports.

## 4. Business rules & validations

| ID | Rule | Enforced at |
|---|---|---|
| BR-FA-01 | Depreciation starts in the acquisition month or the following month per the tenant's policy [A]; mid-month acquisitions are pro-rated by days when the policy says so | `DepreciationCalculator` |
| BR-FA-02 | Net book value never falls below residual value; the final period absorbs rounding so that Σ depreciation = cost − residual exactly | Calculator (remainder carry) |
| BR-FA-03 | One **posted** run per `(kind, period)`. Re-running replaces a draft only. A posted run is corrected by a reversal journal and a new run, never edited | `period_run` unique key, command |
| BR-FA-04 | Runs post into open accounting periods only; a closed period returns 403 (closed-period code) | Ledger closure check |
| BR-FA-05 | Method, useful life and residual are fixed on the asset class. A change applies prospectively from the next period; retrospective restatement needs a checker and a reason | Command |
| BR-FA-06 | Disposal: NBV = cost − accumulated depreciation at the disposal date; gain or loss = proceeds − NBV; the asset is excluded from later runs and keeps its history | Disposal command |
| BR-FA-07 | Inter-branch transfer moves cost and accumulated depreciation between branch cost centres with a net-zero entity-level posting | Transfer command |
| BR-FA-08 | Amortization schedules use equal monthly amounts with the rounding remainder in the last period, so Σ amortised = total exactly | `AmortizationCalculator` |
| BR-FA-09 | The register ties to the GL: Σ cost per class = the class cost GL, and Σ accumulated depreciation = the accumulated-depreciation GL, checked at month-end COB. A variance is a reconciliation exception | COB invariant |
| BR-FA-10 | Asset tags are unique and immutable. A fully depreciated asset stays in the register at residual value until disposed | Schema |
| BR-FA-11 | Capitalisation threshold: purchases below the policy threshold [A] are expensed, not registered | Acquisition command |

## 5. Data model

```sql
CREATE TABLE asset_class (id BIGSERIAL PRIMARY KEY, name TEXT UNIQUE, method TEXT, life_months INT, residual_pct NUMERIC(9,6),
  cost_gl BIGINT, accum_dep_gl BIGINT, dep_expense_gl BIGINT, disposal_gl BIGINT);
CREATE TABLE fixed_asset (id BIGSERIAL PRIMARY KEY, tag TEXT UNIQUE, class_id BIGINT, office_id BIGINT, description TEXT, custodian TEXT,
  acquired_on DATE, cost NUMERIC(19,6), accumulated_dep NUMERIC(19,6) DEFAULT 0, status TEXT, disposed_on DATE, proceeds NUMERIC(19,6));
CREATE TABLE amortization_schedule (id BIGSERIAL PRIMARY KEY, type TEXT, description TEXT, total NUMERIC(19,6), start_period DATE, periods INT,
  debit_gl BIGINT, credit_gl BIGINT, amortised NUMERIC(19,6) DEFAULT 0, status TEXT);
CREATE TABLE period_run (id BIGSERIAL PRIMARY KEY, kind TEXT, period DATE, status TEXT, journal_entry_id BIGINT, UNIQUE (kind, period));
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET/POST/PUT /assetclasses`, `/assetclasses/{id}`, `/assetclasses/template` | [Extension] | Method, life, residual, GL mapping |
| `GET/POST/PUT /fixedassets`, `/fixedassets/{id}`, `GET /fixedassets?classId=&officeId=&status=` | [Extension] | Register |
| `POST /fixedassets/{id}?command=dispose|transfer|revalue|writeoff` | [Extension] commands |  |
| `POST /depreciationruns` (`{period}`), `GET /depreciationruns/{id}`, `POST /depreciationruns/{id}?command=approve|post|reverse` | [Extension] | One posted run per period |
| `GET/POST/PUT /amortizationschedules`, `POST /amortizationruns` (`{period}`), `POST /amortizationruns/{id}?command=post` | [Extension] | Prepayments, intangibles, deferred income |
| `POST /journalentries` (acquisition from payable/bank) | Fineract [V] | Through the posting desk |
| `GET /runreports/FixedAssetRegister`, `/runreports/DepreciationSchedule`, `/runreports/NBVByClass` | Fineract [V] mechanism | Feeds CBN 300 fixed-asset lines |

## 7. Service-layer responsibilities

`DepreciationCalculator` (pure), `AmortizationCalculator`, period-run commands, register queries.

## 8. Dependencies

accounting (GL, closures), organisation (branches), platform-core.

## 9. Integration requirements

Optional import from the procurement/AP system [A].

## 10. Authorization & permissions

`MANAGE_FIXEDASSETS`, `RUN_DEPRECIATION` (+ `_CHECKER`), `DISPOSE_ASSET` (+ `_CHECKER`), `MANAGE_AMORTIZATION`.

## 11. Transactional & accounting implications

| Event | Debit | Credit |
|---|---|---|
| Acquisition | Asset cost GL | Accounts payable / bank |
| Depreciation | Depreciation expense | Accumulated depreciation |
| Disposal | Accumulated depreciation, bank (proceeds), loss | Asset cost, gain |
| Prepayment amortization | Expense (rent, insurance) | Prepayment asset |

## 12. Error handling & edge cases

Mid-month acquisition and pro-rating per policy; a depreciation run in a closed period is rejected with 403; a disposed asset is excluded from later runs.

## 13. Testing requirements

Calculator unit tests (SL/RB, residual); run idempotency; TB impact equals the run report.

## 14. Implementation status & outstanding gaps

Not implemented. [A] Accounting policy (methods, lives), opening register from BankOne/finance spreadsheets.
