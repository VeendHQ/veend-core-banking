# Hand-off: QA, SDET and UAT Coordination

> **Audience:** the SDET, QA engineers and the UAT coordinator. **Your role:** you own the evidence that Fineract-Mod is correct: parity with Fineract to the kobo, API compatibility with consumers, and business acceptance by each actor.

## 1. Test assets you build and own

| Asset | Content | Gate |
|---|---|---|
| Golden harness | Local Apache Fineract pinned to the LendLot version, loaded with real product configurations; generates fixtures for schedules, allocation, accrual, journals and 400-day COB time travel; fixtures committed to `test/golden/` | G2–G4 |
| Contract corpora | Scrubbed `APICalls` from veend-tenant and Giro, ≥ 200 per live endpoint; consumed fields compared exactly | G1, G5, G5-D |
| Oracle diff suite | The same request sequences sent to Fineract and to Fineract-Mod; responses diffed field by field except documented differences ([api-design §4](../04-target-architecture/api-design.md#4-differences-from-apache-fineract-all-additive-or-stricter)) | G5 |
| Schema suite | Our OpenAPI vs the pinned Fineract OpenAPI for every served path | G5 |
| Giro legacy parity | `LEGACY_GIRO_DAILY_ROUNDED` vs Giro's `aggregatePrimeOnlendData` on ≥ 500 real accounts | G5-D |
| Migration reconciliation | Counts, per-loan and per-instalment balances, recompute, TB, sub-ledger, reports ([D6 §6](../07-migration-strategy.md#6-financial-reconciliation)) | G6, G6-G, G8-B |
| UAT pack | The recovery-team scenarios (below) with an evidence template | G5 and every cut-over |

## 2. UAT pack (go-live gate per tenant)

| # | Scenario | Pass condition | Primary tester |
|---|---|---|---|
| U-1 | Disbursement | Loan active, schedule correct, GL entries by role, event emitted | Operations |
| U-2 | Repayment (each rail) | Allocation correct, clearing account used, statement updated | Operations |
| U-3 | Duplicate upload and duplicate callback | One posting, zero exceptions, replay returns the first result | Operations |
| U-4 | Reversal | Exact mirror entry linked to the original; loan reopened if needed | Operations, finance |
| U-5 | Pending and failed payment | No balance change; shown as pending or failed in reports | Operations, recovery |
| U-6 | Statement | Closing balance = ledger balance at the same cut-off | Finance |
| U-7 | Loan book | Portfolio report = loan sub-ledger = GL loan control | Finance, recovery |
| U-8 | Trial balance | Balances to zero; matches the GL report | Finance |
| U-9 | Historical rerun | A past report rerun for its as-of date reproduces the same figures, or lists documented back-dated adjustments | Compliance, audit |
| U-10 | Classification and provisioning | PAR, provisioning entry and CBN 761 agree on the printed basis | Compliance |

Evidence per scenario: transaction reference, before and after balances, GL entries, report output, exception log, tester name and date. Evidence is retained with the release.

Bank-tenant tracks add their own UAT: teller sessions and EOD ([branch-teller](branch-teller.md)), CASA interest and statements, NIBSS in and out, bills, batch postings, returns.

## 3. What we need from others

| From | Item | Due |
|---|---|---|
| Leadership | Production read access for the harness and corpora | G-D |
| Integration teams | Scrubbed `APICalls` samples | G-D |
| Each actor group | Named UAT testers and availability | Two weeks before each gate |
| Finance | Expected results for posting scenarios | G3 |
