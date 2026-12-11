# Engineering Hand-off

> **Audience:** tech leads and backend engineers of squads 1 and 2, the SDET, and DevOps. **Status:** ready for P-D and P0 to start. **Owner of this document:** the architect; changes go through the product owner.

## 1. What you are building, in five sentences

1. **Fineract-Mod** is Veend's core banking system, rebuilt in TypeScript on the `fineract-mod` Express framework, hardened for banking ([ADR-001](../04-target-architecture/adr/ADR-001-typescript-rebuild.md), [ADR-008](../04-target-architecture/adr/ADR-008-framework-hardening.md)).
2. It **serves the Apache Fineract REST API as-is**, so veend-tenant and Giro switch over by changing a base URL ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)).
3. It is a **modular monolith**: four layers and seven business capabilities over an account kernel with product engines ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md)).
4. Its figures must equal Fineract's **to the kobo**, proven by golden fixtures and parallel runs ([ADR-009](../04-target-architecture/adr/ADR-009-fineract-as-test-oracle.md)).
5. Scope is lending parity plus the ledger first, then fixed deposits, then a full microfinance-bank CBS ([ADR-010](../04-target-architecture/adr/ADR-010-full-mfb-core-banking-scope.md), [feature register](../03-gap-analysis/recovery-team-feature-register.md)).

## 2. Reading order (first week)

| Day | Read | Why |
|---|---|---|
| 1 | [Executive summary](../00-executive-summary.md), this document | Context and rules |
| 1 | [Architecture review §3](../10-architecture-review/modular-strategy.md#3-modular-strategy), [ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), [ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md) | The structure and the API rule |
| 2 | [Overview](../04-target-architecture/overview.md), [processing](../04-target-architecture/processing.md), [data architecture](../04-target-architecture/data-architecture.md) | Command pipeline, ledger, schema |
| 2 | [API design](../04-target-architecture/api-design.md), [security and tenancy](../04-target-architecture/security-tenancy.md) | How every route behaves |
| 3 | [Framework assessment](../01-assessment/fineract-mod-framework.md) (gaps G1–G15) | What you must fix before writing features |
| 3 | [LendLot endpoint inventory](../02-current-state/lendlot-endpoint-inventory.md), [Giro FD current state §4](../02-current-state/fixed-deposits-current-state.md) | The live contract you cannot break |
| 4 | Your capability's specs in [05-modules](../05-modules/README.md) | Requirements, rules, endpoints, tests |
| 5 | [Roadmap](../06-roadmap.md), [migration strategy](../07-migration-strategy.md), [risk register](../08-risk-register.md) | Sequencing, gates, what can go wrong |

## 3. Non-negotiables

Breaking any of these fails code review. Each has an automated check where one is possible.

| # | Rule | Enforced by |
|---|---|---|
| N1 | **Money is never a JS `number`.** Use the `Money` type over decimal.js; store `NUMERIC(19,6)`; round only where the spec says, with the product's rounding mode | ESLint rule; property tests |
| N2 | **One command = one ACID transaction**: state, schedule, journal lines, audit, outbox and idempotency record commit together or not at all | Command bus; integration tests |
| N3 | **Every write goes through the command bus.** No repository write outside a handler; no MCP or generator CRUD on financial tables | Lint rule; DB roles per capability |
| N4 | **The ledger is append-only.** Corrections are reversals that mirror the original entry; no `UPDATE`/`DELETE` on journal tables | DB grants; triggers |
| N5 | **Journals balance at commit** (deferred constraint) and post only into open periods | DB constraint; closure check |
| N6 | **Exactly-once money movement**: `Idempotency-Key` plus `UNIQUE(payment_type_id, external_ref)` | Concurrency tests |
| N7 | **The API is Fineract's, as-is.** Paths, `command=` verbs, field names, envelopes, error bodies and status codes are copied from the pinned Fineract OpenAPI, never redesigned. Extensions follow [api-design §3](../04-target-architecture/api-design.md#3-extension-conventions) | Schema suite; oracle diff; architect review for new top-level resources |
| N8 | **Capabilities do not import each other.** Import only from `contract.ts` files and lower layers; read only your capability's schema | Lint rule; per-capability DB roles. [V] S11: `boundaries/contracts-only` and `boundaries/downward-only` (eslint-rules/boundaries.js); handlers of a command with `capability` run under `t_<key>__<capability>` roles |
| N9 | **Domain logic is pure**: aggregate + input → new state + posting requests + events. Handlers do the I/O | Code review; unit tests without DB |
| N10 | **One interest maths, one classification engine, one posting desk, one payment lifecycle, one snapshot owner** (ADR-011). Never write a second one | Code review; kernel API freeze after G3 |
| N11 | **No PII or secrets in logs, events or exports** beyond the documented identifiers; BVN/NIN encrypted at column level | Log-capture test; schema review |
| N12 | **Every business rule `BR-*` has at least one named test**; every `[A]` in a spec section you touch is closed or escalated before the item is done | Definition of done (§10) |

## 4. Stack and repository

| Concern | Choice | Reference |
|---|---|---|
| Runtime | Node.js LTS, TypeScript strict | ADR-001 |
| HTTP | Express (framework), zod schemas generating OpenAPI | ADR-008 |
| DB | PostgreSQL 16; platform schema + one schema per tenant; one sub-schema and DB role per capability | ADR-003, ADR-011 |
| Migrations | umzug runners (platform, tenant); `Model.sync()` banned | Roadmap P0 |
| Money | decimal.js behind `Money` | ADR-002 |
| Queues and scheduling | Redis + Bull; leader-elected `clock` via Postgres advisory lock | Processing §5 |
| Processes | `api`, `worker`, `clock`; `channel-api` and `report-worker` in the `bank` profile | Overview §1 |
| Events | Transactional outbox → Fineract-style `/hooks` web hooks (HMAC) | ADR-006 |
| Auth | Fineract `/authentication` Basic for allow-listed service clients; OAuth2/OIDC | Security §1 |
| Tests | mocha + chai (the framework's runner, kept) for unit and integration; PostgreSQL via `DATABASE_URL`/`TEST_DATABASE_URL` locally and a PG 16 service container in CI; fast-check property; golden replay, contract replay. `npm run test:platform` runs the platform suite without Mongo or Redis | §8 |

Target layout (authoritative; the overview links here):

```
src/
  platform/                 # L1: tenancy, iam, commands (bus, maker-checker, idempotency), audit, business-date, config, outbox, jobs runner
  kernel/                   # L2: ledger (PostingService, CoA, closures), account (financial_account, ProductEngine, holds, statements),
                            #     interest (InterestMath), party (clients), org (offices, calendar, payment types), attributes
    <area>/contract.ts      # the only importable surface of each kernel area
  capabilities/             # L3: lending, deposits, payments, cash, risk, finops, insight (ids from src/platform/tenancy/capabilities.ts)
    <capability>/
      contract.ts           # published commands, queries, events, types
      engines/              # ProductEngine implementations (lending, deposits)
      commands/  queries/  domain/  repo/  events/  __tests__/
  api/                      # L4: no business rules
    fineract/               # Fineract resources as-is: routes, zod schemas copied from the pinned OpenAPI, mappers, report adapters
    extensions/             # [Extension] resources in Fineract style
    internal/               # /internal/{provider}/... callbacks (mTLS / allow-list)
  adapters/                 # L4: NIBSS, bills, card processor, bureaus, SMS/email
  jobs/                     # COB steps registration, outbox dispatcher, report jobs
db/migrations/{platform,tenant}/
test/golden/                # committed Fineract fixtures (ADR-009)
test/contract/              # scrubbed APICalls corpora (veend-tenant, Giro)
docs/api/fineract-openapi-<version>.yaml   # pinned contract (D12)
```

## 5. Recipes

### 5.1 Implement a Fineract endpoint (most of the API)

1. Find the path in the pinned OpenAPI (`docs/api/fineract-openapi-<version>.yaml`) and in the module spec §6. If the spec marks it `[A version]`, check D12's diff first.
2. Copy the request schema into a zod schema under `api/fineract/<resource>/`. Keep Fineract field names, `dateFormat`/`locale` handling and enum ids. Unknown fields: ignore and count.
3. Map the request to a **command** (writes) or **query** (reads) from the owning capability's `contract.ts`. The route has no `if` about business state.
4. Map the result to Fineract's shape: `CommandProcessingResult` for writes (`officeId, clientId, loanId, savingsId, resourceId, subResourceId, changes, resourceExternalId`), the resource JSON for reads (`[y,m,d]` dates, `{id, code, value}` enums, numbers at currency scale).
5. Map errors to `ApiGlobalErrorResponse` with Fineract's status codes: 400 validation, 403 permission or business rule, 404, 409 concurrency or COB lock. Reuse Fineract's `userMessageGlobalisationCode` values; take them from the Fineract source for the same condition.
6. Tests: route-table permission test; contract replay from the corpus if the endpoint is in D2.2 or D2.7; an oracle diff scenario (same calls to Fineract and to us, field-by-field diff).

### 5.2 Implement a command handler

```ts
// capabilities/lending/commands/make-repayment.ts  (illustrative)
export const MakeRepayment = defineCommand({
  permission: 'REPAYMENT_LOAN',              // Fineract code; checker = REPAYMENT_LOAN_CHECKER
  schema: MakeRepaymentInput,                // zod, internal shape (not the HTTP shape)
  lock: (cmd) => [{ kind: 'account', id: cmd.loanId }],
  async handle(cmd, ctx) {
    const acct = await ctx.kernel.accounts.load(cmd.loanId, { forUpdate: true });
    await ctx.kernel.cob.catchUp(acct);                              // inline COB if behind
    const r = loanEngine.applyRepayment(acct, cmd, ctx.businessDate); // pure
    await ctx.kernel.accounts.save(r.account);
    await ctx.kernel.ledger.post(r.postingRequests);                  // roles, not GL ids
    ctx.emit(r.events);                                               // outbox, same txn
    return { loanId: acct.id, resourceId: r.transactionId, changes: r.changes };
  },
});
```

The bus does idempotency, permission, maker-checker, the transaction, audit and the hash chain. Never do them in the handler.

### 5.3 Post to the ledger

- Build `PostingRequest`s with **roles** (`LOAN_PORTFOLIO`, `INTEREST_RECEIVABLE`, `FUND_SOURCE`, ...), the product, office, payment type and value date. The ledger resolves GL accounts from product mappings and payment-type clearing overrides ([processing §3](../04-target-architecture/processing.md#3-accounting-engine)).
- Never pass a GL account id from a capability, except in the posting desk's manual entries.
- A new event type needs a row in the posting-rule table and finance sign-off (G3 for lending, each track gate for the rest).

### 5.4 Add a product engine (deposits and later products)

Implement `ProductEngine<Terms>` from `kernel/account/contract.ts` ([review §3.2](../10-architecture-review/modular-strategy.md#32-the-account-kernel-fixes-w1-w2)): `validateTerms`, `openingComponents`, optional `schedule`, `accrue` (call `InterestMath`, never compute interest yourself), optional `allocate`, `postingRequests`, optional `classify` (delegates to Credit risk), and `statusTransitions` using the Fineract status codes for that account kind. Declare `holds` (with a `floor` for a minimum balance or an overdraft limit) if the kind takes holds. Register it; the kernel gives you balance components, the status history, holds, the available balance and statements. Dormancy is one of your status transitions; For close of business, register a target and your steps in `cobRegistry` (`src/platform/cob/`; lending's `loans/cob.ts` is the example): each item closes in its own transaction, in fixed slots (accrual is 40). Add a `describeEngineConformance` call for your engine to `test/platform/kernel/account/engine-conformance.test.ts`: it must pass before review. After G3 the contract is frozen ([`docs/api/kernel-api.md`](../../api/kernel-api.md), ADR-011 "Kernel API freeze"): a breaking change needs an ADR amendment, an additive one the kernel owners' review.

### 5.5 Add an extension resource

Follow [api-design §3](../04-target-architecture/api-design.md#3-extension-conventions): lower-case plural path, `?command=` verbs, Fineract envelopes and errors, `/template`, `/runreports/{name}` for read-only outputs, `/internal/...` for callbacks. Tag the route `x-fineract-mod-extension`. Get an architect review before merging a new top-level resource.

### 5.6 Add a COB step

Register it in the COB runner with an order number, a partition key (account id), idempotency per `(step, account, business date)`, and a catch-up rule for missed days. Steps never call HTTP. Long reads go to the report worker.

### 5.7 Add a report or return

Reports are code: a versioned SQL module plus a column definition, registered by name and served at `/runreports/{name}`. They read the Insight snapshot for "as of COB" dates. Positional compat reports (`ActiveLoansSummary`, `Aging Detail`) are pinned by contract tests; column order never changes.

## 6. Work packages by phase

Gates and acceptance criteria are authoritative in the [roadmap](../06-roadmap.md). This table is the engineering view: who, what first, and what blocks.

| Phase (weeks) | Squad | Work packages, in order | Blocked by | Gate |
|---|---|---|---|---|
| P-D (0–3) | Squad 1 lead + SDET | D1 version and config; D12 pin the OpenAPI contract; D2 product/charge/CoA exports; D3 report SQL; D5 scrubbed `APICalls` corpora; D8 Giro FD export | Production read access (leadership) | G-D |
| P0 (0–8) | Squad 1 | Framework hardening G1–G15; Postgres + migrations; `Money`; transaction context and locks; tenancy; IAM (`/authentication`, OAuth2, permissions); command bus with idempotency, maker-checker and audit hash chain; outbox; business date; capability schemas and roles; contract lint; deployment profiles incl. `channel-api` skeleton; CI/CD and observability | — | G0 |
| P1 (8–12) | Squad 1 | Offices, staff, currencies, payment types, holidays, working days (Fineract routes); datatables as typed attributes; clients C1–C4; `/makercheckers`, `/audits`, `/users`, `/roles` | G0 | G1 |
| P2 (12–18) | Squad 1 | Golden harness (local Fineract pinned to D1 version); loan products and charges (P1–P6); schedule engine on `InterestMath`; `calculateLoanSchedule` (L2) | D2 exports, D6 policy | G2 |
| P3 (18–28) | Squad 1 | CoA and `PostingService`; account kernel (`financial_account`, `ProductEngine`, holds, statements); `LoanEngine`; lifecycle commands (L3–L10); repayment, allocation, replay, reversal (T1–T2); `/batches`; `/journalentries`, `/glclosures` | G2; finance posting-matrix sign-off | **G3 + kernel freeze** |
| P4 (28–33) | Squad 1 | COB runner and steps; delinquency; penalties; periodic accrual; invariants; Credit-risk classification engine; write-off, recovery, provisioning | G3; write-off/provisioning policy | G4 |
| P5 (33–38) | Squad 1 | Fineract API completion and schema suite; `/runreports` compat reports; native report catalogue; statements; call-over; hooks and webhook delivery; reconciliation controls; UAT pack; pen test fixes | G4; D3 report SQL | G5 |
| P5-D (33–37) | Squad 1 (+1 engineer) | `InvestorFdEngine` with `LEGACY_GIRO_DAILY_ROUNDED`; `/fixeddepositproducts`, `/fixeddepositaccounts`; payouts and deployments extensions; Giro savings routes (G-S*, G-C*) | G3 kernel; D8, D9 | G5-D |
| P6 / P6-G (37–46) | Squad 1 + DevOps | ETL with id reuse; reconciliation suite; shadow proxy; cut-over runbooks; Giro FD book construction | G5 / G5-D | G6, G6-G |
| Squad 2 onboarding (28–33) | Squad 2 | Read this pack and the kernel contracts; pair on P4 COB and Credit risk; build test fixtures for CASA from Fineract savings | G3 | — |
| P6-A (33–39) | Squad 2 | `CasaEngine`, `CommitmentEngine` (recurring deposits as-is), `TermDepositEngine`; `/savingsproducts`, `/savingsaccounts`, `/recurringdeposit*`, `/accounttransfers`, `/standinginstructions`; overdrafts with Credit-risk classification; KYC tiers; NUBAN | G3, G4 | G6-A |
| P6-B (39–45) | Squad 2 | Posting desk on `/journalentries` and `/accountingrules`; batch uploads; `/tellers` cashiers allocate/settle; vault extension; inter-branch | P6-A | G6-B |
| P6-C (39–46) | Squad 2 | Payment lifecycle, receipts register and dispute workflow extensions; NIBSS and bills adapters; `/internal/nibss/*` via `channel-api` and `pending_credit`; mandates | P6-A; **D11 route decision (deferred)** | G6-C |
| P7-R (45–53) | Squad 1 | Collateral (`/collateral-management`, `/clients/{id}/collaterals`, `/loans/{id}/collaterals`), guarantors, `/rescheduleloans`, re-age/re-amortise, recovery cases extension | G4 | G7-R |
| P7-G (46–53) | Squad 2 | Return mapping engine and validator over the Insight snapshot; bureau files and `/creditBureauIntegration`; NDIC; AML alerts; ECL in Credit risk | P6-A, G4 | G7-G |
| P7-E (53–59) | Squad 2 | Fixed assets, amortization, payroll extensions; shares on `/products/share`, `/accounts/share`, dividends | G3 | G7-E |
| P7-K (53–59) | Squad 2 | Card extensions on the shared payment lifecycle; processor adapter; settlement | P6-C; **D11 processor (deferred)** | G7-K |
| P8-B (59–67) | Both | BankOne ETL and reconciliation; Pettysave cut-over | All tracks; D10 | G8-B |

## 7. Decisions you can rely on, and open items that block you

**Decided:** TypeScript rebuild (ADR-001); PostgreSQL, decimal (ADR-002); schema per tenant (ADR-003); ledger design (ADR-004); command pipeline (ADR-005); outbox (ADR-006); framework hardening (ADR-008); Fineract as oracle (ADR-009); full MFB scope (ADR-010); capabilities and kernel (ADR-011); Fineract API as-is (ADR-012); build depth per capability (ADR-011 decision record).

**Open and blocking** (owner in brackets; do not guess, escalate):

| Item | Blocks | Owner |
|---|---|---|
| Production DB read access for P-D | P2 golden harness | Leadership |
| D12 pinned Fineract version and OpenAPI | Every `[A version]` route | Engineering (needs access) |
| D6 finance policies: accrual mode, write-off and provisioning, reversal windows, maker-checker thresholds, rounding | P3 posting matrix, P4 | Finance |
| Top-up behaviour (DF-07) | P3 top-up | Product |
| D3 `ActiveLoansSummary` production SQL | P5 R1 | Engineering (needs access) |
| D9 FD policies (balance-sheet owner, accrual start, tenure `'2'`, premature closure, WHT) | P5-D | Treasury |
| Classification basis for CBN 761 (input review) | P4 Credit risk defaults, P7-G | Compliance |
| D10 BankOne data access and catalogue | P6-A sizing, P8-B | Pettysave, leadership |
| D11 NIBSS route, card processor, PCI (deferred) | P6-C, P7-K scheduling | Leadership (deferred) |

## 8. Testing you own

| Suite | What | Where it runs | Gate |
|---|---|---|---|
| Unit | Pure domain functions, ≥ 90% lines on `domain/` | Every commit | All |
| Property | Ledger balance, allocation sums, replay order-independence, `InterestMath` remainder carry | Every commit | G0–G3 |
| Concurrency | 100 identical requests → 1 execution; parallel repayments | Every commit | G0, G3 |
| Golden | Fineract fixtures for schedules, allocation, accrual, journals, COB time travel | Every commit (replay); nightly regeneration on demand | G2, G3, G4 |
| Contract | Scrubbed veend-tenant and Giro `APICalls` replayed; consumed fields equal | Every commit | G1, G5, G5-D |
| Oracle diff | Same request sequence to Fineract and Fineract-Mod; responses diffed except documented differences | Nightly | G5 |
| Schema | Our OpenAPI vs the pinned Fineract OpenAPI for every served path | Every commit | G5 |
| Chaos and fault injection | Kill COB mid-partition; outbox crash after commit; injected ledger drift | Nightly | G4, G5 |
| Security | Route-table auth test; cross-tenant suite; log redaction | Every commit | G0, G-SEC |
| UAT pack | Recovery-team scenarios with evidence | Per release candidate | G5, every tenant cut-over |

## 9. Ways of working

- **Branching:** trunk-based with short-lived branches; every merge green on lint, types, unit, property, golden replay, contract and schema suites.
- **Reviews:** two approvals for anything touching `kernel/`, `platform/commands`, migrations or posting rules; one of them a squad-1 lead after G3.
- **ADRs:** any change to N1–N12, the kernel contract after G3, the API conventions, or a new top-level extension resource needs an ADR in `docs/blueprint/04-target-architecture/adr/`.
- **Specs are living:** when you close an `[A]`, edit the spec in the same PR and tag the evidence `[V]`.
- **Intentional differences from Fineract** (behaviour we deliberately do not copy) are recorded in `intentional-differences.md` with finance sign-off (ADR-009), and in api-design §4 if they are visible on the API.
- **Release cadence:** every gate is a release candidate deployed to staging with the UAT pack run and evidence stored.

## 10. Definition of ready and done

**Ready:** spec section exists with FR, BR and endpoints; `[A]` items blocking the item are closed or have an agreed default; the Fineract reference (class or route) is identified; test data source known.

**Done:** all N1–N12 hold; tests per §8 pass; permissions declared and route-table test updated; audit and outbox verified; OpenAPI generated and schema suite green; event added to the catalogue; runbook entry if operational; spec updated (`[A]` → `[V]` where closed); no new `[A]` without an owner.

## 11. First ten working days for squad 1

1. Day 1–2: environment, read §2, walk the framework code with the gap list G1–G15.
2. Day 2: request production read access and scrubbed `APICalls` exports (P-D).
3. Day 3–5: P0 skeleton: Postgres migrations, `Money`, transaction context, tenancy resolver, CI pipeline.
4. Day 5: D1 and D12: confirm the LendLot Fineract version and commit its OpenAPI document.
5. Day 6–8: command bus with idempotency (Fineract replay semantics, `x-served-from-cache`, 425 in-flight), `command_log`, audit hash chain.
6. Day 8–10: `/authentication`, permissions seeded with Fineract codes, route-table test; first Fineract route (`GET /offices`) end to end with schema suite.
