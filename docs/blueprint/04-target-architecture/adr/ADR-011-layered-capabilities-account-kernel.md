# ADR-011: Layered capability map and a shared account kernel with product engines

- Status: **Accepted** (2026-11-21; proposed by the architecture review of 2026-11-19)
- Deciders: Engineering leadership, architecture
- Relates to: ADR-001, ADR-004, ADR-005, ADR-010

## Context

After ADR-010 the blueprint has 29 module specs added in three waves. The review ([10-architecture-review/modular-strategy.md](../../10-architecture-review/modular-strategy.md)) found three interest engines, nine status machines, two posting desks, two dispute workflows and three reporting owners, with boundaries enforced only by an import lint over a single shared schema.

## Decision

1. **Four layers** with downward-only dependencies: Platform → Financial kernel → Business capabilities → Channels/adapters. Capabilities do not import each other; they integrate through kernel contracts and events.
2. **Seven capabilities**: Lending, Deposits, Payments, Cash & branch, Credit risk, Finance ops, Insight. Existing module specs are re-homed under them without loss of scope (feature register unchanged).
3. **Account kernel**: `financial_account` + `ProductEngine<Terms>` contract. Loans, CASA, commitment, retail term deposits and investor FDs are engines. One `InterestMath`, one statement service, one holds model, one status-machine infrastructure (Fineract codes retained per kind).
4. **Single posting desk, single payment lifecycle and dispute workflow, single receipt register, single classification engine** (loans and overdrafts) and **single snapshot owner** for reports and returns.
5. **Boundaries enforced structurally**: schema-per-capability inside the tenant schema with per-capability DB roles; published `contract.ts` per capability; event-first integration.
6. **Deployment profiles** by tenant type (`lender`, `treasury`, `bank`); the bank profile adds a `channel-api` process that never blocks on COB locks (pending-credit queue) and a `report-worker` on the replica, and runs on its own cluster.
7. **Gate G3 includes "kernel API frozen"**; deposit engines start only after it.

## Consequences

- +2 weeks in P0 and +2 in P3; −5 to −6 weeks across P5-D, P6-A, P6-C, P7-G. Calendar roughly neutral; duplicated engines eliminated.
- Removes the structural cause of R-REG-01 (one classification owner) and lowers R-ARC-06.
- Extraction seams exist for Payments adapters and Insight if they ever need to leave the monolith; the ledger never does.
- Module specs need a "Capability" header and the 11 rule-less specs need BR sections before squad 2 estimates.

## Decision record (2026-11-21)

| Item | Decision | Applied in |
|---|---|---|
| Layered capability map and account kernel (this ADR) | **Accepted** by engineering leadership | Every spec in [05-modules](../../05-modules/) carries a `Capability` header; the 11 thin specs have tabular business-rule sections; [roadmap](../../06-roadmap.md) P0/P3 gates and durations updated |
| Build depth per capability (review [§6](../../10-architecture-review/modular-strategy.md#6-build-vs-buy-said-plainly-r)) | **Accepted**: full depth for lending, ledger, insight, investor FDs and credit risk; minimum rule set for CASA, teller, posting desk, regulatory returns, cards, payroll, shareholders and fixed assets. Nothing is dropped from the feature register | `Build depth` on each spec header; [roadmap §8b](../../06-roadmap.md#8b-banking-risk-regulatory-and-enterprise-tracks-adr-010) build-depth table |
| NIBSS, card-processor and PCI onboarding owner and start date | **Deferred** by leadership until the bank-tenant track is scheduled | Roadmap P-D task D11 (deferred); R-REG-03 unchanged |
| Sponsor bank or aggregator vs direct NIBSS membership | **Deferred** to the same point | Roadmap P6-C note; R-REG-03 |

## Implementation notes (S11, 2026-12-09)

- **Capability ids.** `kernel`, `lending`, `deposits`, `payments`, `cash` (Cash & branch), `risk` (Credit risk), `finops` (Finance ops), `insight`, declared once in `src/platform/tenancy/capabilities.ts`. Source folders use the same ids: `src/capabilities/<id>/`, `src/kernel/<area>/`.
- **Schemas.** PostgreSQL schemas do not nest, so "a sub-schema of `t_<key>`" is a sibling: `t_<key>__<id>` next to the core schema `t_<key>`, which keeps IAM, the command log, the outbox and the business date. To keep names unambiguous a tenant key may not contain `__` (BR-PLT-01, platform migration 0004).
- **Roles.** One role per capability, `<DB_ROLE_PREFIX>t_<key>__<id>`, created by the migrator on every tenant run.
  - Each role can use its own schema (DML through default privileges) and the kernel schema.
  - It has nothing on the core schema, other capabilities, other tenants or `platform`.
  - Business capabilities reach the kernel by inheriting the kernel role, so a kernel migration that revokes a privilege (making the journal append-only, say) does it for all of them at once.
- **Handlers.** `defineCommand({ capability })` makes the bus run the handler inside `withCapability`. That switches the transaction's role and `search_path` (own schema, then kernel) and back. The command log, entity audit, outbox and stored response are still written by the tenant role.
  - A handler that reads another capability's table fails with SQLSTATE 42501 ("permission denied").
  - Platform commands (business date, IAM) name no capability.
  - `withCapability` nests (a kernel contract handing work to a product engine) and refuses two capability scopes running in parallel on one transaction.
- **Migrations.** Optional `db/migrations/capability/<id>/` streams run after the tenant's core migrations, kernel first, under the tenant's lock. Each schema keeps its own `schema_migrations`. A capability migration's `search_path` is its own schema and the kernel's.
- **Lint.** `eslint-rules/boundaries.js` adds two rules on `src/**`:
  - `boundaries/contracts-only`: a kernel area or a capability may be imported from outside only through its `contract.ts`.
  - `boundaries/downward-only`: platform ← kernel ← capabilities ← api, adapters, jobs.
  - Another capability's `contract.ts` may be imported (for event and query types), as the roadmap row and the hand-off's N8 say. Integration should still be event-first (decision 1 above).
- **Not covered.** The role switch catches mistakes, not hostile SQL (the same limit as ADR-003's tenant role). Read-only routes switch with `withCapability` themselves; P1 adds a query helper when the first capability query lands.

## Implementation notes (S12, 2026-12-09): deployment profiles (decision 6)

| Profile | Capabilities | Processes |
|---|---|---|
| `lender` (default) | kernel, lending, risk, insight | api, worker, clock |
| `treasury` | kernel, deposits, insight | api, worker, clock |
| `bank` | all eight | api, worker, clock, channel-api, report-worker |

- `DEPLOYMENT_PROFILE` picks the profile (`src/config/profiles.ts`). [A] The capability sets follow ADR-010's money-movement boundary: no `payments` for lender and treasury (channels move the money), and `cash` and `finops` (teller, posting desk) are bank-only.
- A Fineract resource declares its `capability`; the router mounts it only when the profile enables it, so a disabled capability's paths answer 404 like any resource Fineract-Mod does not serve. Platform resources are always mounted.
- `node dist/main.js <process>` (or `PROCESS_TYPE`) is the image's one entry point. A process type the profile does not run exits with status 1 before it connects to anything.
- Profiles change what is served, not the database: every tenant has every capability schema and role (S11).
- `channel-api` and `report-worker` are skeletons. channel-api serves health on its own port and needs only PostgreSQL; P6-C mounts the rails under `/internal/<rail>` and writes the kernel's `pending_credit` queue (`db/migrations/capability/kernel/0001_pending_credit.sql`). report-worker binds to `DATABASE_REPLICA_URL` (required in production) with read-only sessions; reports arrive in P5 and P7-G.

## Implementation notes (P3, 2026-12-11): the account kernel (decision 3)

- **Where.** `src/kernel/account/` (published through `contract.ts`); tables in kernel migration [0007](../../../../db/migrations/capability/kernel/0007_account_kernel.sql): `financial_account`, `account_balance`, `account_status_history`, `account_hold`, and the reference table `account_kind`.
- **Ids.** Fineract numbers loans and savings-type accounts separately, and migration reuses Fineract ids as primary keys (07-migration-strategy §5.2). So an account is keyed by **(id space, id)**: `LOAN` for loans, `SAVINGS` for CASA, commitment plans, term deposits and [A] investor FDs. Each space has its own sequence; a migrated account keeps its id and later accounts are numbered after it. Account numbers and external ids are unique per space; the default account number is Fineract's (the id, zero-padded to 9 digits).
- **`ProductEngine<Terms>`** (`engine.ts`) follows review §3.2: `kind`, `validateTerms`, `openingComponents`, optional `schedule`, `accrue`, optional `allocate`, `postingRequests`, optional `classify`, `statusTransitions`. Three additions the kernel needs: `resource` (Fineract's name for error codes), `statement` (which posting roles make up the account's statement, their normal direction, and the balance components they must equal), and optional `holds` (the component holds reserve). Engines are pure: they never write and never name a GL account. They are registered by kind (`productEngines`).
- **Changing an account.** Capabilities call `openAccount`, `updateTerms`, `applyEvent`, `placeHold` and `releaseHold` inside their command. `applyEvent` takes the status transition, moves the balance components and posts the engine's `postingRequests` under one row lock in the command's transaction, so components and ledger move together. The kernel adds the account's product, office, currency, client and loan/savings dimension to each posting. Components cannot go negative unless the engine allows it, nor below the active holds on the held component.
- **Status machine.** The engine declares Fineract's codes for its kind and the named transitions between them (which may set the activation or closing date, and carry Fineract's refusal code). Every change, including the initial status, is in `account_status_history` (append-only).
- **Holds.** One `account_hold` table for liens, collateral, card authorisations and guarantor deposits. A hold is active until released or past its expiry date; it is released once and never deleted.
- **Statements.** Read from the ledger: lines carrying the account's dimension on the engine's statement roles, with opening balance, running balance and closing. `reconcileAccount` compares the closing (the ledger balance) with the paired components; a product whose accounting rule is NONE posts nothing, so it does not reconcile against the ledger.
- **Posting events are data.** A kind adds its events (DEPOSIT, WITHDRAWAL, ...) as `posting_rule` rows with finance sign-off (hand-off §5.3). The posting engine accepts any upper-case event name and refuses one with no rule under any accounting rule. `journal_line` gained a `savings_id` dimension beside `loan_id`.
- **Tested** against stub engines (`test/platform/kernel/account/kernel.test.ts`), including a property test that random backdated deposits and withdrawals keep statement closing = ledger balance = components.
- **Not yet.** Dormancy hooks and COB step slots (with the COB runner). The contract may still change until G3.

## Implementation notes (P3, 2026-12-11): the LoanEngine (decision 3)

- **Where.** `src/capabilities/lending/engine/`, published through the lending `contract.ts`; registered for LOAN accounts when the lending capability loads.
- **Kernel contract additions.** Engines get the account's `installments` (each with its period, what falls due and what has been paid) in their context, and an allocation may split by installment. A transition may clear the activation date (`undoesActivation`, undo disbursal) or the closing date (`reopens`, a reversal or undo write-off).
- **Components** are what the borrower owes, as Fineract's loan summary has them: PRINCIPAL, INTEREST, FEE, PENALTY (due or not yet due) and OVERPAYMENT. The statement is LOAN_PORTFOLIO against PRINCIPAL.
- **Status machine.** Fineract's codes 100–700 with the moves of loan-lifecycle §4; refusal codes follow the spec's pattern, [A version] until D12. After every money event the engine works out the move: close (600), overpay (700), settle overpayment, reopen.
- **Events are pure builders** (`disbursementEvent`, `repaymentEvent`, `accrualEvent`, `waiveInterestEvent`, `writeOffEvent`, `refundEvent`, `undoDisbursalEvent`, `transitionEvent`). Each returns the `AccountEvent` the lifecycle hands to `applyEvent`, so every loan change goes through the engine.
- **Disbursement** regenerates the schedule from the actual date and amount (BR-LN-06). Disbursement fees are collected from the payout, posted per charge (the schedule now reports each one).
- **Allocation.** BR-TXN-04, one ordered pass over installments by due date, for the three strategies products offer. [A version] Fineract's separate late/on-time/advance passes reduce to this for these strategies; the golden allocation fixtures are the check.
- **Accrual** (ACCRUAL_PERIODIC). Interest is accrued pro rata over each installment's days, fees and penalties when due. A run posts the difference of two "accrued to date" totals, so the postings carry the rounding remainder.
- **Postings** follow the accounting rule: NONE posts nothing; CASH has no receivables, accruals or waiver entries and writes off principal only; ACCRUAL_UPFRONT accrues all scheduled interest, fees and penalties at disbursement; ACCRUAL_PERIODIC accrues and settles disbursement fees in the same event.
- **Tested** (`test/platform/capabilities/lending/engine.test.ts`): pure tests, including property tests for allocation and day-by-day accrual, and loans run through the kernel and the posting engine under real roles. The statement equals the ledger and the trial balance stays at zero.

## Implementation notes (P3, 2026-12-11): the loan lifecycle on the kernel (decision 3)

- **Split.** The kernel's `financial_account` keeps what every account has (number, client, office, product, status, terms, balances); the lending `loan` table keeps what only loans have (proposed and approved principal, the lifecycle dates and users, loandata), keyed by the same id. `loan_installment` and `loan_transaction` are lending tables too.
- **One path for changes.** Every lifecycle command locks the `loan` row, builds the event with the LoanEngine and applies it through `applyEvent`, so status, balances and postings move together in the command's transaction.
- **Postings name their cause.** Each posting of a disbursement has the disbursement's loan transaction as its source. Undoing it reverses every unreversed entry with that source (`reverseSourceEntries`, new in the accounting contract) and marks the transactions reversed.
- **Reads.** `GET /loans` reads through `capabilityReader('lending')`, which sees the kernel schema too; loan datatable queries run there as well, because `loan` is a lending table.

## Implementation notes (P3, 2026-12-11): InterestMath (decision 3, "one `InterestMath`")

- **Where.** `src/kernel/interest/`, published through `contract.ts`. Pure: no tables, commands or I/O.
- **Decimal regimes.** Fineract mixes exact `BigDecimal`, `MathContext` rounding and `double`; to match it to the kobo the module offers all three (`exact`, `MathContext`, `fromDouble`). The schedule engine's 12-digit context and double conversion now come from here.
- **Day-count bases.** Loans: ACTUAL, 360, 364, 365, with ACTUAL counting 365 days as Fineract 1.9's cumulative schedules do; savings: 360 and 365. `periodsInOneYear` is Fineract's `calculatePeriodsInOneYear`. `actualDaysInYear` (365/366) is there for engines that count leap days.
- **Rate conversion.** Loans: annual ÷ periods in a year ÷ 100 under the schedule's 12-digit context (`ratePerPeriodInYear`). Savings: annual ÷ 100, then × (1 ÷ days in year), under DECIMAL64 (`rateAsFraction`, `dailyRate`, `rateForDays`). Nominal ↔ effective annual rate for disclosures; no Fineract figure depends on it.
- **Interest on balances.** A port of Fineract 1.9's savings arithmetic (`EndOfDayBalance`, the compounding periods, `PostingPeriod`): simple and daily-compound interest per balance, the average-daily-balance method, minimum balance and overdraft rules, and the compounded/uncompounded accumulation across compounding periods. Intermediate results are rounded to 9 places with the tenant's rounding mode; the deposit engines choose the periods and round each posting period's total to the currency, as Fineract does.
- **Rounding-remainder carry.** `RemainderCarry` posts the rounded running total minus what was already posted, so accrual postings always add up to the rounded total and never stray more than half a minor unit from the exact running total. Its state is two strings, for engines to persist between COB runs.
- **Tested.** Worked figures checked against an independent Python `decimal` calculation under the same contexts, property tests for the carry and the interest identities, and the unchanged schedule-engine suite. [A version] The golden fixtures against a Fineract instance wait for D12; the savings figures are checked against Fineract only when the deposit engines (P6-A) run their golden suite.

## Implementation notes (P3, 2026-12-11): repayments and replay on the kernel (decision 3)

- **One replay, several events.** A repayment, an undo and an adjustment all run one replay of the loan's repayments (`engine/replay.ts`, pure). They then apply, in order, events that keep every balance component at or above zero on the way: `REPAYMENT_REVERSAL` (what the undone repayment paid is owed again; its entries are reversed with `reverseSourceEntries`), one `REPAYMENT_REALLOCATED` per re-allocated repayment (postings only, sourced to that repayment), one `REALLOCATION` (the net balance move, no postings), the new `REPAYMENT`, and last `SETTLEMENT` (the status move the final balances call for, dated on the repayment that settled the loan).
- **The kernel did not change.** All of this is engine events through `applyEvent`. The only kernel change is posting rules: REPAYMENT_ADJUSTMENT, the mirror of REPAYMENT, is data (kernel migration 0008), as the roadmap asks of new posting events.

## Kernel API freeze (G3, prepared 2026-12-11; approval pending)

- **What is frozen.** Everything the seven kernel contracts publish: `account` (`financial_account`, `ProductEngine`, holds, statements), `interest` (`InterestMath`), `accounting` (`PostingService`, chart of accounts, closures), `schedule`, `organisation`, `clients` and `attributes`. Capabilities reach the kernel only through these files (lint rule `contracts-only`), so they are the whole surface. The surface is recorded, generated, in [`docs/api/kernel-api.md`](../../../api/kernel-api.md) at version **1.0.0**: one declaration per export, plus any kernel type a declaration mentions without exporting (none at 1.0.0; three attributes types were exported to get there).
- **How it is held.** `npm run kernel-api:check` runs in CI after lint, and `test/platform/kernel/api-freeze.test.ts` runs in the platform suite: either fails when the code's surface differs from the report. A change regenerates the report (`npm run kernel-api`), bumps its version and adds a changelog line in the same change.
- **Change policy.** Breaking (removing or renaming an export, changing a parameter, narrowing a result, a new required member on an interface an engine implements): an amendment to this ADR, approved as the gate was, and the next major version. Additive (a new export, an optional member, a new optional engine hook): the kernel owners' review and the next minor version.
- **Engines prove themselves.** `test/platform/kernel/account/conformance.ts` is the `ProductEngine` conformance suite: a sound declaration (every status a transition starts from is reachable), pure and deterministic hooks (inputs are frozen and each hook is called twice), postings in known parts and the account's currency and never negative, allocations that add up to the amount, no accrual on an empty period, contiguous numbered schedules, and a floor consistent with `allowNegative`. `engine-conformance.test.ts` runs it on the LoanEngine under three accounting rules and on the stub CASA engine; each deposit engine adds its own call.
- **One change made before freezing.** FR-SAV-06 defines the available balance as ledger − holds − minimum balance + overdraft limit, and the kernel enforced only the holds. `ProductEngine.holds` gained an optional `floor(account)`: a minimum balance (positive) or minus an overdraft limit (negative, on a component that `allowNegative`). `availableBalance` subtracts it, and a debit on the held component may not take the available balance below zero (`error.msg.<resource>.insufficient.available.balance`). A hold may still exceed the available balance (a court lien); an engine's command refuses the holds its rules do not allow before calling `placeHold`.
- **Expected additive changes, not needed to start the deposit engines:** COB step slots and the runner that calls `accrue` and `classify` (P4); dormancy is an engine's status transition, with the last-activity date kept in the deposits capability's own tables; a hook for an engine to refuse a hold inside `placeHold`, if command-side checks prove awkward; a new account kind for Giro's wallet mirror (FR-SAV-14) if D9 keeps it.
- **Approval.** The hand-off RACI makes leadership accountable for the freeze (and finance for the posting matrix). Until both sign, version 1.0.0 is the proposed freeze, and squad 2 should not start the deposit engines.

## Implementation notes (P4, 2026-12-11): COB step slots

- **Where COB lives.** The runner, scheduler and commands are platform code (`src/platform/cob/`); they know no product. Capabilities and kernel areas register into `cobRegistry`: a *target* (a population of items, such as LOAN, read through `listAccountIds`), *steps* per target in fixed slots (due 10, arrears 20, penalties 30, accrual 40, classification 50, NPA 60, invariants 90), each run under its owner's database role, and *tenant steps* (the kernel's trial-balance check). The deposit engines register their own targets and steps the same way, without a platform change.
- **Downward-only kept.** The platform cannot import the kernel or a capability, so `src/jobs/cob.ts` loads the registrations of the capabilities the profile enables and installs inline COB, from the API and clock entry points.
- **Kernel API 1.1.0.** COB needed one new kernel export, `listAccountIds` (account), an additive change under the freeze's policy: the report is at 1.1.0 with its changelog line, for the kernel owners' review.
- **Still to come.** The runner calls the LoanEngine's `accrue` from lending's ACCRUAL step, not generically per engine: an engine hook for COB (for example an optional `cobSteps`) waits until the deposit engines show what they share with loans.

## Implementation notes (P4, 2026-12-12): provisioning

- **Where it lives.** Credit risk (`src/capabilities/risk/provisioning/`). It was first built in lending, whose COB snapshot was its only input; the classification engine moved it (below).
- **Kernel API 1.2.0.** A run posts to the accounts its criteria name, not to a product's role mappings, so it needed `postSystemEntry` (accounting): a system journal entry to explicit GL accounts with a manual entry's checks, less "manual entries allowed". An additive change under the freeze's policy: the report is at 1.2.0 with its changelog line, for the kernel owners' review.

## Implementation notes (P4, 2026-12-12): classification engine

- **Credit risk's first code** (`src/capabilities/risk/`): the classification engine and provisioning. Its schema holds the classes, the daily `classification_snapshot` and the provisioning tables, moved from lending by `capability/risk/0001_classification.sql` (applied migrations cannot be edited; the move keeps data, sequences and constraints, and swaps the grants from lending's role to risk's). Their foreign keys to lending's `loan_product` stay, checked as the tables' owner.
- **Reading other capabilities' accounts.** Capability code may not switch roles, so the kernel mediates, as it does for GL account users and mapping sources: the capability that owns an account kind registers an exposure source (`registerExposureSource`: the account's days past due, outstanding principal and total, past due and NPA as of a date, and the kind's products), and `readExposure` runs it under the owner's role. Kernel API 1.3.0, additive. Lending registers LOAN; deposits will register CASA overdrafts.
- **Where classification happens.** In COB slot 50 (CLASSIFICATION), a Credit-risk step on the LOAN target after lending's arrears (20), penalties (30) and accrual (40). The arrears step still computes the overdue date and Fineract's delinquency ranges (an API lending serves); only the class (CBN bucket) is Credit risk's, so there is one place a loan's class is decided. The class is looked up in the same SQL statement that writes the snapshot row.
- **One set of figures.** Provisioning reads the snapshot (no live runs), the LoanClassification report reads it, and the CBN 761 return will (BR-REG-09). A criteria's definitions must repeat the classes' ranges. Lending's report snapshot (veend-tenant's Aging Detail and PAR) stays lending's until Insight owns report snapshots; it uses the same overdue date, counted as of the next morning.

