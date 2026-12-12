# D5 Development Roadmap

> [R] throughout.
>
> **Planning assumptions [A]:**
> - Team: 4 backend engineers (TypeScript), 1 QA/SDET, 1 DevOps (shared), a finance/accounting SME (~40%), a product owner, and access to the LendLot production DB (read replica) and the `APICalls` logs.
> - Durations are engineering weeks for this team. Calendar dates are set at kickoff.
> - **ADR-011 (accepted 2026-11-21)**: P0 gains capability schemas and roles, the contract lint and deployment profiles (+2 weeks); P3 gains the account kernel and `LoanEngine` (+2 weeks); P5-D, P6-A, P6-C and P7-G shrink because deposit, payment and reporting work lands on shared kernel services (−6 weeks in total). Net: the first lending cut-over moves from about week 42 to about week 46, and the BankOne cut-over is unchanged at about week 67. Build depth per capability is decided (§8b). NIBSS, processor and PCI onboarding ownership is **deferred** by leadership (D11).
> - **ADR-010 scope (full MFB CBS)** adds three parallel tracks: banking (P6-A/B/C), credit risk and regulatory (P7-R, P7-G), and enterprise and cards (P7-E, P7-K). These need a **second squad** (≈ 4 engineers + 1 SDET) from week 20, plus a compliance/regulatory SME and NIBSS/processor onboarding lead time. Without it, add about 40 weeks to the plan.

## 1. Phase overview

```mermaid
gantt
    title Fineract-Mod delivery (relative weeks)
    dateFormat X
    axisFormat W%s
    section Discovery
    P-D Production discovery (LendLot data, reports, products)   :pd, 0, 3
    section Build
    P0 Foundations (framework, platform core, capability boundaries, profiles) :p0, 0, 8
    P1 Platform & party (org, clients, attributes, maker-checker) :p1, after p0, 4
    P2 Products, charges, schedule engine + golden harness       :p2, after p1, 6
    P3 Ledger, account kernel, LoanEngine, transactions           :p3, after p2, 10
    P4 COB, write-off, provisioning                               :p4, after p3, 5
    P5 Reporting, events, Fineract API completion, JS client      :p5, after p4, 5
    P5-D Fixed deposits (Giro) + savings compat                    :p5d, after p4, 4
    section Banking track (squad 2)
    P6-A CASA and commitment engines, overdrafts                   :p6a, after p4, 6
    P6-B Posting mgmt, teller, vault, branch                       :p6b, after p6a, 6
    P6-C Payments, NIBSS, bills, mandates                          :p6c, after p6a, 7
    section Risk, regulatory, enterprise (squad 2)
    P7-R Collateral, guarantors, restructuring, recovery, mortgage :p7r, after p6b, 8
    P7-G Regulatory returns, credit bureau, ECL                    :p7g, after p6c, 7
    P7-E Fixed assets, payroll, shareholders                       :p7e, after p7r, 6
    P7-K Cards and disputes                                        :p7k, after p7g, 6
    section Migrate
    P6 ETL, reconciliation, shadow run, tenant cut-overs          :p6, after p5, 8
    P6-G Giro FD migration + cut-over                              :p6g, after p5d, 5
    P8-B BankOne (Pettysave) migration + cut-over                  :p8b, after p7k, 8
    section Future
    P9 Groups, participation accounting, Kafka sink...            :p9, after p8b, 12
```

**Critical path:** P0 → P2 (schedule-engine parity) → P3 (ledger + transactions) → P5 (Fineract API completion, ADR-012) → P6. P-D runs in parallel with P0 and **must finish before P2 starts**, because golden fixtures need production product configurations.

| Phase | Milestone (exit gate) | Weeks |
|---|---|---|
| P-D | **G-D:** production facts captured (§2) | 3 |
| P0 | **G0:** hardened framework; platform core green in CI; security baseline; capability schemas and roles provisioned; contract lint active; `lender`/`treasury`/`bank` deployment profiles build | 8 |
| P1 | **G1:** clients + compat C1–C4 contract-green | 4 |
| P2 | **G2:** schedule engine 100% kobo-exact on golden set | 6 |
| P3 | **G3:** end-to-end book → repay → reverse with balanced GL; golden allocation 100%; **kernel API frozen** (`financial_account`, `ProductEngine`, `InterestMath`, holds, statements). Squad 2 starts deposit engines only after this gate | 10 |
| P4 | **G4:** 400-day COB time-travel matches Fineract; write-off/provisioning postings approved by finance | 5 |
| P5 | **G5:** the Fineract API passes the recorded-traffic contract suite (veend-tenant and Giro) and the oracle diff suite; events delivered to veend-tenant staging; pen test passed (**G-SEC**) | 5 |
| P5-D | **G5-D:** `InvestorFdEngine` equals Giro's current figures exactly in legacy mode, and the native mode is approved by finance; Giro savings-compat corpus green; deposit sub-ledger equals GL | 4 (parallel to P5; needs +1 engineer, or extends the plan by about 3 weeks) |
| P6 | **G6:** per-tenant cut-overs complete with zero reconciliation diffs | 8 |
| P6-G | **G6-G:** Giro FD book migrated, opening liability approved by finance, Giro switched | 5 (parallel to P6) |
| P6-A | **G6-A:** `CasaEngine`/`CommitmentEngine` interest golden vs Fineract savings through the shared `InterestMath`; KYC-tier limits; overdraft classification by the Credit-risk engine; statement = ledger | 6 |
| P6-B | **G6-B:** posting desk, batch (duplicate-upload UAT), teller EOD balancing, inter-branch netting = 0 | 6 |
| P6-C | **G6-C:** NIBSS connectivity certified through the chosen route (sponsor/aggregator or direct; decision deferred, see D11) [A]; bills providers live in sandbox; 100% payment reconciliation; no pending payment shown as success | 7 |
| P7-R | **G7-R:** collateral/guarantor guards on approval; reschedule history preserved; PTP matching; mortgage product golden | 8 |
| P7-G | **G7-G:** Pettysave's 30-Sep-2026 MMFBR set regenerated from the Insight snapshot, with every line reconciled or explained; bureau files accepted by all three bureaus; ECL model approved | 7 |
| P7-E | **G7-E:** depreciation, payroll and dividend runs tie to GL; finance UAT | 6 |
| P7-K | **G7-K:** processor certification [A]; PCI scope review; dispute workflow UAT | 6 |
| P8-B | **G8-B:** Pettysave migrated from BankOne; TB, BS, PAR, CASA balances and CBN returns reconcile; regulator notification [A] | 8 |

## 2. Phase P-D: Production discovery (parallel to P0)

| Task | Output | Acceptance |
|---|---|---|
| D1 Capture the LendLot Fineract version, DB engine, deployed config (`c_configuration`) and the scheduler job list and history | `discovery/lendlot-runtime.md` | Version pinned for the golden harness |
| D2 Export `m_product_loan` (+ satellites), `m_charge`, `acc_gl_account`, `acc_product_mapping`, `m_payment_type`, `x_registered_table` and the datatable DDL for every tenant | CSV/JSON snapshot + summary | Every live product's strategy, rounding, days-in-year/month and charges listed |
| D3 Extract the `stretchy_report` SQL for `ActiveLoansSummary` and `Aging Detail` | SQL files + column lists | All 15 aging columns and the summary columns named |
| D4 Volume profile: tenants, clients, loans by status, transactions per day, peak rps | Sizing note | Feeds capacity planning |
| D5 Sample `APICalls` (scrubbed) per live endpoint (≥ 200 each) | Contract-test corpus | Covers every row of D2.2 §2 |
| D6 Finance policy workshop: accrual upfront vs periodic, write-off treatment, provisioning %, reversal windows, maker-checker thresholds, rounding | Signed policy sheet | All [A] policy items in the module specs closed |
| D7 Business confirmations: top-up behaviour (DF-07), Vida repayment posting (DF-09), LoanDisk decommission, restructuring practice | Decision log | |
| D8 **Giro FD discovery**: export Giro-tenant FD savings products (10, 12, 5, 6, 13, 11 and the active list), FD account counts by generation (G1 non-V3, G2 CBA-exclusive), open `Primelogs`, `interestPayouts`, expired-unrefunded accounts, pending `disbursement_failed`; scrubbed Giro `APICalls` for G-S*/G-C* | Snapshot + summary | Volumes and balances per generation known |
| D10 **BankOne discovery (Pettysave)**: vendor data-access route (DB/API/export), data dictionary, product catalogue (CASA, TD, loans), entry codes, tellers/branches, NIBSS/card/bills provider contracts (Entrazact, PurePay), CBN return process; resolution of the 761 classification discrepancy | Discovery pack | Sizing for the P6-A..P8-B tracks confirmed; build-vs-buy re-confirmed (ADR-010 [A]) |
| D11 **Certification onboarding**: name an owner and start date for NIBSS membership or sponsor/aggregator route, card processor and PCI-DSS scoping | Owner + start month | **Deferred by leadership (2026-11-21)** until the bank-tenant track is scheduled. Must start at least 6 months before P6-C begins [A lead time]; tracked as R-REG-03 |
| D12 **Pin the API contract** (ADR-012): confirm the exact Fineract version LendLot and the Giro tenant run; export that version's OpenAPI document; list every path and field our consumers use against it | `docs/api/fineract-openapi-<version>.yaml` (produced in P0) + diff of consumer usage | Every endpoint in D2.2 §2 and D2.7 §4 exists in the pinned document with the same field names; version-sensitive [A] items in the specs closed |
| D9 **FD policy workshop** (finance, treasury, product): balance-sheet owner of deposits, accrual start (funding vs deployment), tenure `'2'` meaning, premature closure, WHT on interest, quarter definition, Giro wallet in or out of scope | Signed decision sheet | All [A] items in fixed-deposits §14 closed |

## 3. Phase P0: Foundations

| Module | Feature | Sub-feature | Technical tasks | Depends on | Deliverables | Acceptance criteria | Testing | Prio |
|---|---|---|---|---|---|---|---|---|
| Framework | DB layer | Postgres + migrations | Postgres-only config; umzug runners (platform/tenant); ban `.sync()` (lint); Testcontainers in CI | — | `src/db/*`, CI job | Fresh DB migrates platform + 3 tenants in < 60 s; rerun is a no-op | Integration | P0 |
| Framework | Money | Decimal | `Money` type over decimal.js; repository (de)serialisers; ESLint rule against `number` arithmetic on money | — | `src/platform/money` | Lint fails on `amount * 1`; round-trip `NUMERIC(19,6)` exact | Unit + property | P0 |
| Framework | Transactions | Managed txn + locks | AsyncLocalStorage txn context; `withTenantTx()`; `lockLoan()`; lock and statement timeouts | DB layer | `src/platform/tx` | Nested repo calls join the txn; timeout returns 409 | Integration | P0 |
| Framework | Hardening | ADR-008 rows G7–G15 | Remove bulk PUT/DELETE and search tags from the generator templates, and keep the generator for MongoDB and API services only, with `--sql` refused (ADR-008 amendment 2026-12-08); disable the GET cache for the Fineract routes; MCP authenticated and off in prod without a token, with write tools for generated services only (ADR-008 amendment 2026-12-09); list filters refuse query operators; drop the x-tag path on Fineract routes; fix the version loader; Mongo optional | — | PR series | Each gap has a regression test (`test/hardening/`) | Unit | P0 |
| API | Fineract API layer skeleton (ADR-012) | Mount, errors, representation, probes | Mount `/fineract-provider/api/v1`; `ApiGlobalErrorResponse` mapping (validation 400, unauthenticated 401, permission and domain rule 403, not found 404, concurrency and COB lock 409, timeout 503, other 500); `CommandProcessingResult`; `[yyyy,m,d]` dates; `dateFormat`/`locale` request parsing; `/actuator/health{,/liveness,/readiness}`; provisional OpenAPI in `docs/api/` until D12 | Transactions | `src/api/fineract`, `docs/api/fineract-mod-openapi.json` | Error bodies and status codes match Fineract for 400/403/404/409 (`test/api/fineract/`) | Unit + integration | P0 |
| Platform | Tenancy | Registry, provisioning, isolation | `platform.tenant`, roles per tenant, `SET LOCAL ROLE/search_path`, provisioning command; tenant resolved from the principal, mismatching header 403; `/tenants` [Extension] | DB layer | `src/platform/tenancy`, `src/api/fineract/tenants.ts`, `npm run tenant` | Cross-tenant access test suite passes (`test/platform/tenancy/isolation.test.ts`) | Integration + security | P0 |
| Platform | IAM | OAuth2 CC, OIDC, RBAC, compat Basic | Token endpoint, JWT middleware, permission seed (Fineract codes), roles | Tenancy | `src/platform/iam`, `src/api/fineract/{authenticate,access,authentication,oauth2}.ts`, `npm run client` | Unauthorised = 401/403 on every route (route-table test, `test/platform/iam/auth-api.test.ts`). Service clients in S7; human users and OIDC follow the IdP choice | Unit + integration | P0 |
| Platform | Command bus | Validation, idempotency, audit | `CommandBus`, registry, zod, `idempotency_key`, `command_log` hash chain, `entity_audit`, `transaction_limit` | Txn, IAM | `src/platform/commands`, `src/api/fineract/commands.ts` | 100 concurrent identical requests produce 1 execution and 100 identical responses (`test/platform/commands/`) | Property + concurrency | P0 |
| Platform | Outbox | Table + dispatcher skeleton | `outbox_event`, dispatcher with SKIP LOCKED, NOTIFY | Command bus | `src/platform/outbox`; dispatcher in the workers process behind `OUTBOX_DISPATCH_ENABLED` | Event survives a crash after commit (`test/platform/outbox/`, SIGKILLed child processes) | Chaos test | P0 |
| Platform | Business date | Get/advance/auto-roll | `business_date`, clock leader election | Tenancy | `src/platform/business-date`, `src/api/fineract/businessdate.ts` | Date never goes backwards (`test/platform/business-date/`: property test, concurrency, DB trigger) | Unit | P0 |
| Ops | Observability | Logs, metrics, traces, health | JSON logs with redaction; OTel; `/health/ready` | — | Dashboards v0. [V] S12: JSON lines on stdout with process and profile on every entry (`src/services/logger`), `/health/ready` on api and channel-api; OTel and dashboards still to come | No secrets in a log-capture test (`test/platform/logging/log-capture.test.ts`) | Unit | P0 |
| Ops | CI/CD | Pipeline | Lint, type-check, unit, integration, SBOM, image scan, deploy to dev | — | Pipeline. [V] S12: `.github/workflows/ci.yml` (checks, full suite on PG16 + Redis + Mongo, image build, CycloneDX SBOM, Trivy scan); deploy to dev waits for an environment | Green main; deploy to dev on merge | — | P0 |
| Platform | Capability boundaries (ADR-011) | Schema-per-capability, roles, contract lint | Inside each tenant schema: one Postgres schema and DB role per capability (`lending`, `deposits`, `payments`, `cash`, `risk`, `finops`, `insight`, `kernel`); handlers run under their capability's role; ESLint rule allowing imports only from `contract.ts` files and from lower layers | Tenancy | Migration layout (`db/migrations/capability/<id>/`), lint rule (`eslint-rules/boundaries.js`), `src/platform/tenancy/capabilities.ts`, `withCapability` | A handler reading another capability's table fails at runtime (permission) and at lint time (`test/platform/capabilities/`, `test/platform/lint/boundaries.test.ts`) | Integration + lint | P0 |
| Ops | Deployment profiles (ADR-011) | `lender`, `treasury`, `bank` | Profile config selecting enabled capabilities and process set; `channel-api` process skeleton with the `pending_credit` queue; `report-worker` bound to the replica | Tenancy, CI/CD | Helm/compose profiles. [V] S12: `src/config/profiles.ts`, `src/main.ts` (one entry, process type per profile), `src/api/channel/server.ts`, `src/jobs/report-worker.ts`, kernel `pending_credit` migration, compose profiles `bank` and `mongo` | Each profile boots with only its capabilities' routes registered (route-table test; `test/platform/profiles/`) | Integration | P0 |

**G0 exit:** all of the above, plus a security review of auth and tenancy, plus `docs/` updated. Duration 8 weeks (6 + 2 for ADR-011).

## 4. Phase P1: Platform and party

| Module | Feature | Sub-feature | Technical tasks | Depends on | Deliverables | Acceptance criteria | Testing | Prio |
|---|---|---|---|---|---|---|---|---|
| Platform | Maker-checker | Config, hold, approve/reject, expiry | `maker_checker_config`, inbox query, approval re-validation | Command bus | API + tests | Maker ≠ checker enforced; expired → EXPIRED. [V] P1 2026-12-09: `test/platform/maker-checker` | Integration | P0 |
| Organisation | Offices, staff | Head-office seed, CRUD | Tables + commands | Platform | API | Seeded on provisioning. [V] P1 2026-12-10: `test/platform/kernel/organisation` | Integration | P1 |
| Organisation | Payment types | Clearing mapping | Table, seed list, mapping to GL (placeholder accounts until P3) | Platform | API | Each type maps to one ASSET account. [V] P1 2026-12-10: table, seed and API; the GL mapping lands with the chart of accounts (P3) | Integration | P0 |
| Organisation | Calendar | Holidays, working days | `CalendarService.adjustDueDate` | — | Library | Policy table tests pass. [V] P1 2026-12-10: `adjustDueDate` in `src/kernel/organisation/calendar.ts` | Unit | P1 |
| Clients | CRUD + dedupe | Create/activate/update/close; phone and BVN dedupe | Tables, PII cipher, commands, search | Org | API | BR-CLI-01..06 [V] P1 2026-12-10: `test/platform/kernel/clients` (BR-CLI-04 joins in P2, with loans) | Unit + concurrency | P0 |
| Clients | Compat | C1–C4 | Compat routes and mappers, Basic auth mapping | Clients, IAM | Compat routes | 100% of the recorded C1–C4 corpus matches Routes built and tested against veend-tenant's request shapes (P1 2026-12-10); the recorded corpus waits for D2 production samples | Contract | P0 |
| Extensibility | Attributes | Schemas, validation, compat datatables | ajv, `attribute_schema`, compat `/datatables/*` | Clients | Module | `userdata.email`, `loandata.*` round-trip [V] P1 2026-12-10: `test/platform/kernel/attributes` (`userdata.email` round-trips; `loandata` rows wait for loans, P2) | Contract | P1 |
| Platform | Users, roles, audits | Fineract `/users`, `/roles`, `/audits` | `app_user` (tenant 0010), user and role commands, audit queries over `command_log` | IAM, Organisation | API | [V] P1 2026-12-10: `test/platform/iam/users-roles-api.test.ts`. Passwords never in the command log; a held role cannot be disabled or deleted; no self-escalation. User sign-in waits for the IdP choice | Integration | P1 |

## 5. Phase P2: Products, charges and schedule engine

| Module | Feature | Sub-feature | Technical tasks | Depends on | Deliverables | Acceptance criteria | Testing | Prio |
|---|---|---|---|---|---|---|---|---|
| Test harness | **Golden fixture generator** | Fineract docker at the pinned version, product loader, case matrix, recorder | Script outside the app (in `tools/golden/`), fixture JSON format, CI replay | P-D (D1, D2) | `test/golden/**` | ≥ 2,000 cases per live product config committed | — | **P0** |
| Charges | Definitions | Time types 1/2/8/9, calc types 1–5, caps | Tables, `ChargeCalculator` | Org | Module + compat P4–P6 | BR-CHG-01..07; compat corpus green. [V] P2 2026-12-10: definitions, calculator and P4–P6 routes, `test/platform/capabilities/lending` (BR-CHG-06 snapshot and COB penalties with loans in P3); the recorded corpus waits for D2 | Unit + contract | P0 |
| Loan products | Products + versions | Terms schema, GL mapping placeholders, template | Tables, commands, `ProductTemplateService` | Charges | Module + compat P1–P3, L1 | Every production product imports and validates. [V] P2 2026-12-10: products, versions, template, echo-tolerant PUT and `GET /loans/template`, `test/platform/capabilities/lending`; the import check waits for the production export (§14) | Contract | P0 |
| Schedule engine | Flat | Equal installments, last-period adjust | `FlatScheduleGenerator` | Products | Library | 100% golden parity (all components, all periods). [V] P2 2026-12-10: built in `src/kernel/schedule/` with hand-worked and property tests; golden parity pending D12 | Golden + property | **P0** |
| Schedule engine | Declining | EMI, equal principal, DAILY/period interest | Generators | Products | Library | 100% golden parity. [V] P2 2026-12-10: built with the flat generator; golden parity pending D12 | Golden + property | P1 |
| Schedule engine | Calendar | Holiday policies, month-end clamp | Integrate `CalendarService` | Org | | Edge-case suite (Jan 31, Feb 29, Dec 31). [V] P2 2026-12-10: month-end clamp and working-day policies built and tested; holiday rescheduling not applied yet (Fineract's default) | Golden | P0 |
| Schedule engine | Calculate API | `POST /loans?command=calculateLoanSchedule` (Fineract as-is, L2) | `CalculateScheduleQuery` | Above | API | L2 corpus: totals equal to the kobo. [V] P2 2026-12-10: route, validation and `LoanScheduleData` built (`src/api/fineract/loan-schedule.ts`); the L2 corpus needs the recorded traffic | Contract | P0 |

**G2 exit:** schedule parity 100%, plus finance SME sign-off on 20 hand-checked cases.

## 6. Phase P3: Ledger and lending core

| Module | Feature | Sub-feature | Technical tasks | Depends on | Deliverables | Acceptance criteria | Testing | Prio |
|---|---|---|---|---|---|---|---|---|
| Accounting | CoA | Template seeding, CRUD | Tables, seeder from the production CoA export | P-D D2 | Module | Production CoA reproducible per tenant. [V] P3 2026-12-11: `gl_account`, the `veend-lending` template and `/glaccounts` built; product mappings checked against it. Template names and codes await the D2 export | Integration | P0 |
| Accounting | Posting engine | Rules, mapping resolution, closures, balances | `PostingService`, `posting_rule` seed, deferred balance trigger, striping | CoA, products | Module | Unbalanced insert fails at commit; property test keeps the TB at 0. [V] P3 2026-12-11: built (`src/kernel/accounting/posting.ts`, kernel migration 0006); closures and `GET /journalentries` built with it | Property | **P0** |
| Accounting | Manual JE, closures, TB | Maker-checker JEs, closures, trial balance | Commands, queries | Posting | API | Closed period returns 403 (closed-period code). [V] P3 2026-12-11: closures and the closed-period 403; manual entries (always held for a checker), their reversal and `GET /runreports/TrialBalance` built (`test/platform/kernel/accounting/journal.test.ts`) | Integration | P1 |
| Kernel | Account kernel (ADR-011) | `financial_account`, `ProductEngine<Terms>`, balance components | Account table and status-machine infrastructure; the `ProductEngine` contract; engine registry; holds model; statement service (running balance from ledger lines) | Posting, clients | `src/kernel/account` | Contract tests run against a stub engine; statement closing = ledger balance. [V] P3 2026-12-11: built (kernel migration 0007; ADR-011 implementation notes); dormancy hooks and COB slots wait for the COB runner | Unit + property | **P0** |
| Kernel | `InterestMath` | Day-count bases, rate conversion, rounding-remainder carry | One pure module used by every engine; golden against the schedule-engine fixtures and Fineract savings interest | — | `src/kernel/interest` | Schedule-engine golden suite still 100%; savings interest fixtures 100%. [V] P3 2026-12-11: built (ADR-011 implementation notes); the schedule engine uses it and its 23 tests are unchanged; figures checked against an independent decimal calculation, golden fixtures wait for D12 | Golden + property | **P0** |
| Lending | `LoanEngine` | Implement the contract for loans | Wrap the schedule engine, allocation and accrual as an engine; status machine with Fineract codes | Account kernel | Engine | Every P3 lifecycle and transaction test passes through the engine, not around it. [V] P3 2026-12-11: built (`src/capabilities/lending/engine/`; ADR-011 implementation notes); loans run book → repay → overpay → refund, accrue, undo and write off through the kernel with a balanced ledger; the lifecycle and transaction modules still to come | Integration | **P0** |
| Loan lifecycle | Submit/approve/undo/reject/withdraw | State machine | `LoanAggregate`, commands | Products, schedule, clients | Module | Exhaustive state × command matrix. [V] P3 2026-12-11: `loan`, `loan_installment`, `loan_transaction` (lending migration 0003); CREATE/APPROVE/UNDOAPPROVAL/REJECT/WITHDRAW_LOAN commands over the account kernel; `POST /loans`, `POST /loans/{id}?command=` (case ignored), `GET /loans/{id}`, `GET /loans`, `GET /loans/external-id/{id}`; loandata on the loan (L10). The engine's status machine is tested exhaustively; the API tests cover each verb from its allowed and one refused state | Unit | P0 |
| Loan lifecycle | Disburse/undo | Regenerate schedule, fees at disbursement, upfront accrual postings | Commands + postings | Posting | | GL lines equal Fineract golden journal by role. [V] P3 2026-12-11: DISBURSE_LOAN and DISBURSALUNDO_LOAN; tests check the ledger by role and the zero trial balance after disbursing, undoing and disbursing again. The golden journal waits for D12 | Golden | **P0** |
| Loan lifecycle | Composite booking | `POST /batches?enclosingTransaction=true` (Fineract batch API as-is: create → approve → disburse chained by `$.loanId`) | Batch executor over the command bus | Above | | Atomic: failure leaves no rows. [V] P3 2026-12-11: `POST /batches` (`src/api/fineract/batches.ts`) with and without `enclosingTransaction`, `$.field` references in URLs and bodies, per-item Idempotency-Key; `CommandBus.enclose`. Tests: create → approve → disburse in one call; a failing disbursement leaves no loan, no ledger lines and a FAILED audit row | Integration | P0 |
| Loan lifecycle | Top-up | Atomic close of the previous loan | Command (flag) | Transactions | | Old loan CLOSED, new ACTIVE, clearing nets 0 | Integration | P2 |
| Loan transactions | Repayment | Allocation (mifos-standard + live strategies), idempotency, value dating | `AllocationStrategy`, `MakeRepayment`, unique external ref | Lifecycle | Module | 100% golden allocation parity; duplicate ref returns the original. [V] P3 2026-12-11: `REPAYMENT_LOAN` (`src/capabilities/lending/loans/transactions.ts`), T1 route, derived idempotency for Basic callers, external id unique for good with the original returned; golden parity waits on D12 | Golden + concurrency | **P0** |
| Loan transactions | Backdating + replay | Replay engine, delta postings | `ReplayEngine`, `PostingDeltaCalculator` | Repayment | | Permutation property: arrival order irrelevant. [V] P3 2026-12-11: `engine/replay.ts`; re-allocation in place with versioned history (lending 0004) and REPAYMENT / REPAYMENT_ADJUSTMENT delta postings (kernel 0008); property tested pure and end to end | Property | P0 |
| Loan transactions | Reversal | By id or ref, reopen, policy guards | `ReverseTransaction` | Replay | | Reopen + contra entries + events. [V] P3 2026-12-11: `ADJUST_LOAN` by id or external id, undo and adjust; `reversal-window-days` (30) and REMITA/IPPIS reversals held for a checker | Integration | P0 |
| Loan transactions | Overpayment, refund, interest waiver | | Commands | Repayment | | Status 700 ↔ 600 transitions. [V] P3 2026-12-11: `?command=waiveinterest` and `?command=creditBalanceRefund` in the replay sequence; 300 → 700 → 600 and back by undo, tested pure and end to end | Unit | P1 |
| Loan transactions | Batch repayments | `POST /batches` (non-enclosing) with one repayment request per item | Fan-out with per-item txn | Repayment | | 500 items under 10 s; per-item results. [V] P3 2026-12-11: works through the non-enclosing `/batches` (per-item results tested); the 500-item timing is not measured yet | Perf | P1 |
| API | Loans + transactions | L3–L10, T1–T2 as Fineract | Mappers incl. `[y,m,d]` dates, status booleans, derived idempotency | All above | Fineract routes | Recorded corpus green on the consumed fields; oracle diff green | Contract | P0 |
| Investor | Design only | On-lending target model ADR | Workshop + ADR-010 | — | ADR | Signed by finance and legal | — | P1 |

**G3 exit:** E2E scenario suite (book → partial → late → reversal → payoff) balanced and golden-equal. [V] 2026-12-11: the suite is built (`test/platform/e2e/g3-scenarios.test.ts`): book → partial → late → reversal through a checker → payoff; duplicates, overpayment and refund; write-off, routed collections, recoveries and their undoing; backdated replay, waiver and adjustment; cash and accrual-periodic products. After every step it checks the trial balance, mirrored reversals, the statement against principal, and summary, kernel components and ledger roles against each other; `G3_EVIDENCE_DIR` writes each step's entries for the finance sign-off. Golden equality waits for D12; interest paid on an accrual-periodic loan before it is accrued is pending (scenario E3). Finance sign-off on the posting matrix. [V] 2026-12-11, kernel freeze prepared: the seven kernel contracts are recorded as version 1.0.0 in `docs/api/kernel-api.md`, checked in CI (`npm run kernel-api:check`) and the platform suite, with a `ProductEngine` conformance suite every engine passes (ADR-011, "Kernel API freeze"); leadership's approval is pending. **Kernel API frozen**: `financial_account`, `ProductEngine`, `InterestMath`, holds and statements are versioned, and later changes need an ADR. Squad 2 starts the deposit engines only after this gate. Duration 10 weeks (8 + 2 for ADR-011).

## 7. Phase P4: COB and credit risk

| Module | Feature | Sub-feature | Technical tasks | Depends on | Deliverables | Acceptance criteria | Testing | Prio |
|---|---|---|---|---|---|---|---|---|
| COB | Orchestrator | Runs, partitions, resumability | `cob_run`, `cob_partition`, Bull jobs, per-loan txn | P3 | Module | Kill-anywhere chaos test gives an identical end state. [V] P4 2026-12-11: built. Partitions claimed from the database (no Bull), per-item transactions and stamps, retry, pause, trial-balance tenant step, `/cobruns` [Extension]; the chaos test passes (cob-jobs §14). Performance run 2026-12-12 (`scripts/perf/cob-perf.ts`): 100,000 loans close at about 180 loans/s on the development laptop with every day succeeding, and 1M loans reached 455 loans/s before the laptop ran out of memory, about 37 minutes for 1M against the 30-minute target. Tuning, the GL-stripe deadlock fix, conflict retries and lease renewal are in cob-jobs §14; the 1M run on staging hardware is still to do | Chaos | P0 |
| COB | Arrears + delinquency | DPD, buckets, history, events | Classifier | Orchestrator | | 400-day time-travel equals Fineract golden. [V] P4 2026-12-11: built. Due and arrears steps, CBN default bucket, tag history, `loan.overdue`/`loan.delinquency_changed` events, `/delinquency` and `GET /loans/{id}/delinquencytags`; a ~6-month COB time-travel test passes; Fineract golden comparison waits on D12 (cob-jobs §14) | Golden | P0 |
| COB | Penalties | Overdue charges, idempotent | `PenaltyApplier` | Charges | | One penalty per occurrence on re-run. [V] P4 2026-12-11: built. PENALTIES step (slot 30) as Fineract 1.9's overdue-charge step: `penalty-wait-period`, `grace-on-penalty-posting`, `backdate-penalties-enabled`, recurring charges, additional instalment after maturity; one row per instalment and occurrence (unique), booked by the accounting rule's accrual; repayments replayed. COB time-travel test passes; Fineract golden comparison waits on D12 | Integration | P1 |
| COB | Periodic accrual + NPA | Accrual, suspension | `AccrualCalculator` | Posting | | Golden accrual journals. [V] P4 2026-12-11: daily accrual step built (BR-COB-05); NPA flag and interest in suspense built (BR-COB-04, FR-COB-09, BR-WO-04c: NPA step slot 60, `interestInSuspenseAccountId`, suspense reconciled at COB and after every repayment, released on cure, written off against the receivable). Golden journals not yet | Golden | P1 |
| COB | Invariants | Summary vs schedule vs GL | `InvariantChecker`, integrity hold | Posting | | Injected drift is detected and the loan held. [V] P4 2026-12-11: built. INVARIANTS step (slot 90): balances vs instalments, LOAN_PORTFOLIO and OVERPAYMENT lines vs balances, upfront receivables vs balances; a loan that disagrees is held (commands refused, COB skips it, run report lists it, P1 event) until a checker releases it once repaired. Fault-injection test passes | Fault injection | P0 |
| COB | Inline COB | Catch-up before a command | Hook in the command bus | Orchestrator | | Lagging loan is caught up transparently. [V] P4 2026-12-11: built; a locked loan answers 409 `error.msg.loan.locked` | Integration | P0 |
| Credit risk | Write-off / undo / recovery | Commands, routing of repayments to recovery | Commands + postings | P3 | Module + compat commands | Golden journals; maker-checker enforced. [V] P3 2026-12-11: `WRITEOFF_LOAN` and `UNDOWRITEOFF_LOAN`; the loss is only what was booked and is unpaid (decided 2026-12-11, option (a)); backdated write-offs held for a checker and every undo held (BR-WO-03); `writeoffReasonId` stored. Recovery payments (`?command=recoverypayment`) and routing repayments on written-off loans to recovery (`route-repayments-to-recovery`, on) built. The golden journals (D12) remain | Golden | **P0** |
| Credit risk | Provisioning | Criteria, monthly run, delta posting | Calculator, commands | COB DPD | | Σ deltas = required; maker-checker. [V] P4 2026-12-12: `test/platform/capabilities/lending/provisioning.test.ts` (in Credit risk since the classification engine; writeoff-provisioning §14) | Property | P1 |
| Credit risk | Bulk write-off | Batch API | | Write-off | | 500 loans idempotent. [V] P4 2026-12-12: `test/platform/capabilities/lending/bulk-writeoff.test.ts` (500 loans in ~10 s; resent by externalId or Idempotency-Key, nothing written twice) | Integration | P1 |
| Credit risk | Classification engine (ADR-011) | Single owner for loans and overdrafts | `ClassificationEngine` consuming kernel account events; the COB arrears step calls it rather than classifying inline; exposure basis recorded per run | COB DPD, kernel | Module | PAR, provisioning and CBN 761 read one classification snapshot; the Pettysave 761/PAR discrepancy cannot recur structurally. [V] P4 2026-12-12 for loans: `test/platform/capabilities/risk/classification.test.ts` (COB step CLASSIFICATION writes the snapshot through the kernel's exposure sources; provisioning and the LoanClassification report read it; overdrafts with deposits; golden waits on D12; writeoff-provisioning §14) | Integration + golden | P0 |

## 8. Phase P5: Reporting, events, compat completion, client SDK

| Module | Feature | Sub-feature | Technical tasks | Depends on | Deliverables | Acceptance criteria | Testing | Prio |
|---|---|---|---|---|---|---|---|---|
| Reporting | Compat reports | ActiveLoansSummary, Aging Detail | Snapshot tables, adapters | P-D D3, COB | | Full diff vs LendLot on a seeded portfolio = 0. [V] P4 2026-12-11: built from the COB snapshot (`rpt_loan_snapshot`, REPORT_SNAPSHOTS tenant step) as Fineract 1.9's stock SQL, whose columns match every position veend-tenant reads; `/jobs` (Loan COB) and `/runreports/COBRunStatus` built (cob-jobs §14, reporting §14). The diff against LendLot waits on production's report SQL (D2.2) | Contract | **P0** |
| Reporting | Native catalogue | TB, GL, BS, IS, PAR, aging, registers, clearing recon | Report modules | Accounting | | Finance UAT pass | UAT | P1 |
| Events | Webhooks | Subscriptions, signing, retries, DLQ, replay | Deliverer, APIs | Outbox | | 10k events with 1% failure injection: all eventually delivered once-or-more, in per-loan order | Chaos | P1 |
| API | Completion (ADR-012) | Remaining Fineract endpoints in scope (§2 of api-design), error shapes, schema suite against the pinned OpenAPI, usage metrics per consumer | | All | API layer | 100% of the recorded corpus; schema suite green | Contract | P0 |
| SDK | `@veend/cba-client` | Typed JavaScript client generated from the pinned Fineract OpenAPI plus extensions; retries with `Idempotency-Key`; webhook verifier. Optional for consumers | Package | Fineract API | npm package | Used by the veend-tenant spike | Unit | P1 |
| Reconciliation | Receipt register, statement import, matching, controls (a)–(g), exceptions | See [spec](05-modules/reconciliation-exceptions.md) | Tables, matcher, control runner | Accounting, COB | Module | Injected drift detected; duplicate callback produces one posting and zero exceptions; pending receipt changes no balance | Integration + fault injection | P0 (controls) / P1 |
| Reporting | Statements, call-over, report metadata, CBN core returns (300, 1000, 761, 771, 763), `rpt_views` | FR-RPT-08..12 | Report modules | Accounting, COB | Reports | CBN returns tie to TB; statement closing = ledger; historical rerun reproducible | UAT with compliance | P1 |
| UAT | Recovery-team UAT pack (disbursement, repayment, duplicate upload, reversal, pending/failed, statement, loan book, TB, historical rerun) | Evidence template per scenario | — | All | Signed UAT pack | Every scenario passes with retained evidence | UAT | **P0 gate (G5)** |
| Security | Pen test (**G-SEC**) | External test | Fix findings | All | Report | No high or critical findings open | — | P0 |
| Ops | Runbooks | See operations §4 | | | Runbooks | Dry-run each | — | P1 |

## 8a. Phase P5-D: Fixed deposits (Giro)

Depends on P3 (accounting, clients, the frozen kernel API) and P4 (COB framework). It can start once G4 is met. Fixed deposits are built as `InvestorFdEngine` and `TermDepositEngine` on the account kernel (ADR-011), which is why this phase is 4 weeks rather than 6.

| Module | Feature | Sub-feature | Technical tasks | Depends on | Deliverables | Acceptance criteria | Testing | Prio |
|---|---|---|---|---|---|---|---|---|
| Fixed deposits | Products | Tenure units, rates/charts, windows, payout options, premature rules, GL mappings (savings roles) | Tables, versions, commands; seed from the D8 export | Accounting | Module | Every Giro FD product imports; tenure `'2'` resolved per D9 | Unit | P0 |
| Fixed deposits | Accounts | Open, multi-tranche funding, activation with locked rate, expiry/refund | Commands, state machine, `(paymentType, externalRef)` uniqueness | Products, clients | Module | BR-FD-01..03, 06, 10 | Unit + concurrency | P0 |
| Fixed deposits | Interest | SIMPLE (ACTUAL/365 etc.) + `LEGACY_GIRO_DAILY_ROUNDED` | `InvestorFdEngine.accrue()` over the kernel `InterestMath` (legacy mode is an engine option, not a second calculator) | — | Library | **Legacy mode equals `aggregatePrimeOnlendData` on 500 real accounts exactly**; native mode property tests (Σ posted = round Σ exact) | Golden + property | **P0** |
| Fixed deposits | COB steps | Accrual, payout due (catch-up), maturity, window expiry | COB step registration | COB | Steps | A missed COB day still yields correct accrual and DUE payouts | Time-travel | P0 |
| Fixed deposits | Payouts | Schedule, settlement API, worklist | Commands, query | COB steps | API | Settlement idempotent; amount mismatch needs override | Integration | P0 |
| Fixed deposits | Deployments | Record and link to the lender-tenant loan; pending/compensated states | Command + inter-tenant record (minimal) | Platform | API | FD-09 scenario handled without changing the liability | Integration | P1 |
| Fixed deposits | Accounting | Deposit, accrual, payout, maturity, premature, deployment postings | Posting rules (savings roles + 2 treasury roles) | Accounting | Rules | Sub-ledger = GL per account; finance sign-off | Property + golden | **P0** |
| API | Giro savings and fixed-deposit routes | G-C1, G-C2, G-S1..G-S6 as Fineract (+ wallet-mirror stub, holds); `/fixeddepositaccounts` for new accounts | Mappers | Above | Routes | Giro `APICalls` corpus green | Contract | P0 |
| SDK | Deposits client | `@veend/cba-client` fixed-deposit namespace (`/fixeddepositaccounts`, payouts, deployments) | Package | Fineract API | npm | Used by the Giro spike | Unit | P1 |

## 8b. Banking, risk, regulatory and enterprise tracks (ADR-010)

Each module spec lists its own requirements and tests. This table gives the delivery sequencing, dependencies and gates. The feature checklist is the [recovery-team feature register](03-gap-analysis/recovery-team-feature-register.md). **Every F-nn must be covered by a passing acceptance test before G8-B.**

| Phase | Modules | Depends on | Key technical tasks | Acceptance (gate) | Prio |
|---|---|---|---|---|---|
| P6-A | [savings-current-accounts](05-modules/savings-current-accounts.md), FD maturity instructions and retail TDs ([fixed-deposits](05-modules/fixed-deposits.md) FR-FD-16/17), [clients](05-modules/clients.md) FR-CLI-09..11, NUBAN | **G3 (kernel API frozen)**, P4 COB | `CasaEngine`, `CommitmentEngine` and `TermDepositEngine` on the account kernel (no new interest, holds or statement code); product versions; overdraft classification delegated to the Credit-risk engine; commitment plans; standing instructions; dormancy; KYC tiers | G6-A | P0 |
| P6-B | [posting-management](05-modules/posting-management.md), [teller-branch-cash](05-modules/teller-branch-cash.md), [organisation](05-modules/organisation.md) FR-ORG-07 | P6-A | Multi-leg postings, batch pipeline, approvals inbox, entry codes, teller sessions, vault movements, inter-branch accounting, branch recon control | G6-B | P0 |
| P6-C | [payments-transfers-bills](05-modules/payments-transfers-bills.md) | P6-A, reconciliation, D11 (deferred: route decision needed before this phase is scheduled) | The single payment lifecycle, receipt register and dispute workflow (shared with cards); NIBSS adapters (NE, FT, TSQ, inbound via `channel-api` and the `pending_credit` queue), institution directory, bills adapters (Entrazact, PurePay), bulk payments, e-mandates, settlement recon | G6-C | P0 |
| P7-R | [collateral-guarantors](05-modules/collateral-guarantors.md), [restructuring-rescheduling](05-modules/restructuring-rescheduling.md), [recovery-collections](05-modules/recovery-collections.md), mortgage ([loan-products](05-modules/loan-products.md) FR-LP-09), appraisal workflow ([loan-lifecycle](05-modules/loan-lifecycle.md) FR-LN-14/15), quick product (FR-LP-08) | P3, P4 | Coverage guards, schedule versioning, cure periods, case engine, PTP evaluator, commissions | G7-R | P1 |
| P7-G | [regulatory-reporting](05-modules/regulatory-reporting.md), ECL ([writeoff-provisioning](05-modules/writeoff-provisioning.md) FR-WO-09/10), cash flow (FR-ACC-11), batch statements (FR-RPT-13), management reports (FR-RPT-14) | P6-A (deposit returns), P4 | Return mapping engine and validator over the **Insight snapshot** (one snapshot owner; no recomputation), NDIC, AML CTR/STR hand-off, bureau files and enquiries, ECL model run in Credit risk | G7-G | P0 (BANK) |
| P7-E | [fixed-assets-amortization](05-modules/fixed-assets-amortization.md), [payroll](05-modules/payroll.md), [shareholder-management](05-modules/shareholder-management.md), account categories (FR-ACC-10) | P3 | Asset register and depreciation, amortization runs, payroll and PAYE, register/allotment/dividends, reserves | G7-E | P1–P2 |
| P7-K | [card-management](05-modules/card-management.md) | P6-A, P6-C, D11 (deferred) | Processor adapter (processor-hosted issuance), kernel auth holds, settlement, disputes on the shared workflow; no in-house PAN handling | G7-K | P2 |

**Build depth (decided 2026-11-21, ADR-011 decision record).** Every F-nn stays in scope; depth sets how far beyond the minimum rule set each capability is built in this programme.

| Capability | Depth | What "minimum" means here |
|---|---|---|
| Lending, kernel, ledger, Credit risk, Insight core and reconciliation, investor FDs | **Full** | Built to the complete spec, golden-tested against Fineract and Giro |
| CASA, teller, posting desk, regulatory returns | **Minimum** | The rule set that passes CBN/NDIC and the recovery-team UAT pack; tiered interest slabs, multi-currency and escheat automation deferred to P9 |
| Payments adapters | **Minimum** | Lifecycle, register and reconciliation in full; rails through a sponsor or aggregator first (route decision deferred, D11) |
| Cards | **Minimum** | Processor-hosted issuance, auth-hold adapter, disputes on the shared workflow |
| Payroll, shareholders, fixed assets | **Minimum** | GL-integrated register, period runs and journals; not an HR system or a registrar |

## 9. Phase P6: Migration and cut-over

See [07-migration-strategy.md](07-migration-strategy.md). Work items:

| Feature | Tasks | Acceptance |
|---|---|---|
| ETL | Extract per tenant → staging → transform → load with id maps | Row counts and checksums match |
| Reconciliation suite | Per-loan, per-account, TB, schedule comparisons | Zero diffs, or diffs explained and approved |
| Shadow mode | Facade dual-write proxy (LendLot primary, Fineract-Mod shadow) | 14 consecutive days with zero diffs per pilot tenant |
| veend-tenant changes M1–M3 | Client interface, references and value dates, write-off to CBA | Feature-flagged per tenant |
| Cut-over | Per-tenant runbook, freeze, final delta, switch, smoke tests, hypercare | Go/no-go checklist signed |

### P8-B: BankOne (Pettysave MFB) migration

See [07-migration-strategy.md §13](07-migration-strategy.md#13-bankone-pettysave-mfb-migration).

| Feature | Tasks | Acceptance |
|---|---|---|
| Source access | BankOne DB/API/export agreement with the vendor [A] | Full extract of customers, CASA, loans, schedules, transactions, GL, tellers, fixed assets |
| ETL and mapping | CoA and account categories, products, entry codes, branches/tellers, NUBANs preserved | Row counts and balances match per account |
| Reconciliation | TB, BS, PAR, CASA totals, CBN MMFBR regeneration | Zero unexplained diffs; the known 761 discrepancy resolved by compliance first |
| Parallel run and cut-over | Weekend cut-over, channel switch (NIBSS routing, cards, USSD) | Go/no-go with CBN notification as required [A] |

### P6-G: Giro fixed-deposit migration

See [07-migration-strategy.md §12](07-migration-strategy.md#12-giro-fixed-deposit-migration).

| Feature | Tasks | Acceptance |
|---|---|---|
| FD ETL | G1 from the Giro Fineract tenant; G2 from Mongo `Accounts`/`Primelogs` + SQL `Balances` + `interestPayouts` | Every active FD account loaded; per-account deposits, earnings and paid equal Giro's view exactly |
| Opening liability | Post the opening SAVINGS_CONTROL + INTEREST_PAYABLE, with the contra to a treasury migration account | Finance approval of the opening balance sheet |
| Giro changes G1–G3 | See D6 §12.4 | Feature-flagged |
| Cut-over | Freeze FD jobs (`dailyCheckLoanAccounts`, `postInterest*`, `processDraftOnlendingFunds`), final delta, switch base URL | Go/no-go signed |

## 10. Phase P9: Post-MVP backlog (ordered)

1. ~~Rescheduling~~ (moved into scope: P7-R, [spec](05-modules/restructuring-rescheduling.md))
2. On-lending participation model ([spec](05-modules/future/investor.md))
3. Interest recalculation and progressive loans
4. veend-tenant M4: event-driven mirror (M5 removed by ADR-012: there is no native API to migrate to)
5. Credit-bureau reporting extracts; regulator returns
6. Kafka event sink
7. Giro wallet ledger onto Fineract-Mod savings (if D9 decides it is in scope); recurring deposits; FD rollover and compounding
8. Groups, if the business case is approved

## 11. Cross-cutting definition of done (every item)

- Code follows module boundaries (lint rule), with no `number` money.
- Unit tests ≥ 90% lines on `domain/` folders. Every business rule (BR-*) has at least one named test.
- Golden or contract tests where the item touches parity.
- Permissions declared; audit and outbox verified.
- API documented (OpenAPI generated from zod), with events in the catalogue.
- Runbook entry if operationally relevant.
- No [A] left open in the module spec section touched by the item.
