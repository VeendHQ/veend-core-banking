# Architecture Review and Modular Strategy

> Role: senior solution architect review of the blueprint as it stands on 2026-11-19 (68 files, ~7,000 lines, 29 module specs + 2 future).
> Purpose: (1) an honest evaluation of whether the blueprint can deliver the business requirement, which is now a **full microfinance-bank core banking system** (ADR-010) that also serves Veend's lending platform and Giro's fixed deposits; (2) a modular strategy that keeps that scope buildable by two squads without the system collapsing into a tangle.
> Tags as elsewhere: [V] verified in the repos/docs, [R] recommendation, [A] assumption.

## 1. Verdict in one paragraph

The foundations are right and should not be reopened: one ACID command per state change, an immutable balanced ledger with role-based posting, decimal-only money, server-side idempotency, schema-per-tenant, and Fineract as the golden oracle. Those decisions address every real-money defect found in the current systems. The weakness is structural: the module list was extended three times (lending → fixed deposits → full MFB) by **adding modules**, not by **re-cutting boundaries**. The result is 29 modules with duplicated engines and leaky seams. Left as is, the second squad would build three interest engines, two dispute workflows and two posting desks, and the "modular monolith" would become a monolith. The fix is not more modules; it is a **layered bounded-context map with a shared financial kernel**, a **product-engine plugin model** for all interest-bearing accounts, and a few hard dependency rules. That re-cut is described below and costs no scope.

## 2. Evaluation

### 2.1 What is sound [V]

| Area | Why it holds up |
|---|---|
| Ledger core (ADR-004) | Header+lines, deferred balance constraint, immutability by grants, running balances with striping, sub-ledger dimensions. This is the one component every other module depends on and it is specified tightly (`accounting.md` BR-ACC-01..08). |
| Command pipeline (ADR-005) | Validate → idempotency → authorize → maker-checker → one transaction → audit → outbox. Covers the recovery team's §4 lifecycle literally. |
| Money and dates | `NUMERIC(19,6)` + decimal.js, value vs booking date, business date. Fixes DF-01/02/03, FD-02. |
| Parity strategy (ADR-009) | Golden fixtures and historical replay are the only credible way to re-implement schedules and allocation. |
| Compatibility facades (ADR-007) | Zero-change cut-over for veend-tenant and Giro is realistic because both talk to ~25–30 endpoint shapes through one client each. |
| Evidence discipline | Current-state claims carry file:line references; assumptions are tagged and have a discovery phase to close them. |

### 2.2 Structural weaknesses [V in the blueprint]

| # | Weakness | Evidence | Consequence if unaddressed |
|---|---|---|---|
| W1 | **Three interest/accrual engines**: loans (schedule engine + COB accrual), fixed deposits (`DepositInterestCalculator`), CASA (`CasaInterestCalculator`). Day-count, rounding-remainder carry and accrual-posting rules are restated in each. | `loan-schedule-engine.md`, `fixed-deposits.md` BR-FD-04, `savings-current-accounts.md` BR-SAV-03 | Three implementations of the same arithmetic; kobo drift between products; triple golden-test cost. |
| W2 | **Nine independent status machines** with overlapping vocabulary (loan 100–700, deposit 100–800, CASA, client, case, payment, batch, return run, provisioning entry). | grep across modules | No shared "account" abstraction → statements, holds, closures and dormancy are re-specified per product. |
| W3 | **Posting desk split**: manual JEs in `accounting`, multi-leg postings/batches/reversals in `posting-management`, cash in `teller-branch-cash`, repayment posting delegated to `loan-transactions`. | FR-ACC-04, FR-PST-01..06, FR-TLR-04 | Two approval inboxes and two reversal paths unless unified; the guide's "Posting Management" menu maps to three modules. |
| W4 | **Disputes defined twice** (payments FR-PAY-12, cards FR-CRD-06) and receipts/lifecycle registers defined twice (payments FR-PAY-09, reconciliation FR-REC-01). | those specs | Duplicate tables (`payment_dispute`, `card_dispute`; `payment.status_history`, `receipt`). |
| W5 | **Reporting split three ways**: `reporting` (operational + core CBN), `regulatory-reporting` (full CBN/bureau), `operations §2a` (rpt_views). Snapshot ownership is unclear. | FR-RPT-11 vs FR-REG-01..03 | Two implementations of CBN 300/761. |
| W6 | **Provisioning spans loans and overdrafts** but lives in a loan-named module; classification logic sits in `cob-jobs`, rates in `writeoff-provisioning`, overdraft DPD in `savings-current-accounts`. | FR-WO-10, FR-SAV-07, FR-COB-07 | The CBN 761 discrepancy that the recovery team found (R-REG-01) is exactly what happens when classification has more than one owner. |
| W7 | **11 of 29 modules have no business rules** (BR=0): all the ADR-010 additions except CASA, posting, teller, payments. They are feature lists, not specs. | FR/BR counts above | Not yet "implementation-ready" by the brief's own standard; estimates for squad 2 are soft. |
| W8 | **Module boundaries are enforced only by a lint rule on imports** (`overview.md §3`). With 29 modules sharing one schema and one transaction, a handler can reach any table. | `processing.md` R2 | The ADR-005 "no bypass" guarantee depends on discipline, not structure. |
| W9 | **Single process shape for very different runtime profiles**: 24×7 NIP inbound (latency-critical, must not wait on COB locks), nightly COB (throughput), reporting (long queries). All share `api`/`worker`/`clock`. | `overview.md §1`, `processing.md §5` BR-COB-09 | A COB partition lock returning 409 (as Fineract `COBApiFilter`) is acceptable for a lender's API; it is not acceptable for an inbound NIP credit, which must be acknowledged in seconds. |
| W10 | **Tenant type is a flag, not an architecture**. `LENDER/TREASURY/BANK` gates routes and COB steps (`security-tenancy.md`), but the deployment, data model and SLAs are identical. | ADR-010 §3 | A Veend lender tenant carries the operational weight (and attack surface) of a bank tenant it will never use. |

### 2.3 Delivery-plan weaknesses [R]

- **Sequencing**: squad 2 starts the banking track at G4 (week ~20) on a ledger whose only real exercise is lending golden tests. Deposits are a *different* liability-side stress (many small postings, interest capitalisation, daily balances for 2,000+ accounts). The kernel changes proposed in §3 should land before P6-A, otherwise squad 2 forks the engines.
- **Certification is on the critical path and not modelled as work**: NIBSS, card scheme/processor and PCI-DSS (R-REG-03) have lead times of months and are listed as [A] with no owner or start week.
- **Two migrations and a scope expansion in one programme**: LendLot (lending), Giro (constructed ledger), BankOne (full bank). Each has a different source-of-truth problem. The plan runs them in overlapping windows with one DevOps.
- **Build-vs-buy is still open on paper** (ADR-010 consequence, R-ARC-06) while the roadmap commits ~100 engineer-weeks to features (payroll, shareholders, cards, fixed assets) that are commodity in vendor CBSs and carry no differentiation. See §6.

## 3. Modular strategy

### 3.1 Principle: four layers, strict downward dependencies

```mermaid
flowchart TB
    subgraph L4[Layer 4 - Channels and adapters]
        CMP[Fineract API layer, as-is, ADR-012]
        NAT[Extension resources, Fineract style]
        CHN[Branch UI, digital banking, USSD, Metabase views]
        EXTA[External adapters: NIBSS, bills, card processor, bureaus, CBN/NDIC, SMS]
    end
    subgraph L3[Layer 3 - Business capabilities]
        LEND[Lending: products, origination, servicing, collateral, restructuring]
        DEP[Deposits: CASA, commitment, term/FD, investor FD]
        PAYM[Payments: transfers, bills, mandates, cards, disputes]
        CASH[Cash and branch: teller, vault, inter-branch]
        RISK[Credit risk: classification, provisioning, ECL, recovery cases]
        FIN[Finance ops: posting desk, fixed assets, payroll, shareholders, closures]
        INS[Insight: reporting, statements, regulatory returns, reconciliation]
    end
    subgraph L2[Layer 2 - Financial kernel]
        ACCT[Account kernel: financial_account, balances, holds, status, statements]
        PE[Product engine plugin: terms, interest, schedule, fees]
        LED[Ledger: CoA, posting service, closures, balances]
        PARTY[Party: clients, KYC tier, risk profile, mandates]
        CAL[Calendar, money, day-count, rounding]
    end
    subgraph L1[Layer 1 - Platform]
        CMD[Command bus, idempotency, maker-checker, limits, audit]
        TEN[Tenancy, IAM, config, business date]
        OUT[Outbox, jobs, COB runner]
    end
    L4 --> L3 --> L2 --> L1
```

Rules (enforced by lint on imports **and** by schema ownership, §3.6):
1. A layer imports only from layers below it. Capabilities in L3 never import each other directly; they integrate through kernel contracts (L2) or events.
2. The **ledger never knows products**; the **account kernel never knows channels**.
3. Adapters (L4) contain no business rules; they map to commands.

This replaces the flat 29-module list with **7 capabilities over a 5-part kernel**. Nothing in the feature register is dropped; each F-nn re-homes into a capability (§3.5).

### 3.2 The account kernel (fixes W1, W2)

[R] Introduce one `financial_account` abstraction with product-specific engines. Loans, CASA, commitment plans, retail term deposits and investor FDs are all accounts with: a product version, a client, a branch, a currency, a status lifecycle, a set of balance components, holds, a transaction journal, and a statement. What differs is the **product engine**.

```ts
// Layer 2 contract — every product engine implements this
interface ProductEngine<Terms> {
  kind: 'LOAN' | 'CASA' | 'COMMITMENT' | 'TERM_DEPOSIT' | 'INVESTOR_FD';
  validateTerms(t: Terms): void;
  openingComponents(t: Terms): BalanceComponent[];          // e.g. principal, interest, fees | ledger, holds, accrued
  schedule?(ctx: ScheduleCtx): Installment[];               // loans, commitment plans, FD payouts
  accrue(ctx: AccrualCtx): AccrualResult;                   // uses shared InterestMath (day-count, rounding carry)
  allocate?(ctx: AllocationCtx): Allocation;                // loans: strategy; deposits: n/a
  postingRequests(evt: AccountEvent): PostingRequest[];     // role-based, resolved by the ledger
  classify?(ctx: ClassificationCtx): Classification;        // loans and overdrafts share the CBN engine
  statusTransitions: StateMachine;                          // Fineract codes retained per kind
}
```

- **One `InterestMath`** module (day-count bases, exact accrual, HALF_EVEN with remainder carry, WHT hooks) replaces the three engines. Golden fixtures run once per product kind, not once per module.
- **One `Statement` service** over `financial_account` (running balance, value/booking dates, references) satisfies F-38/F-39 for every product.
- **One holds/liens model** (`account_hold`) serves CASA liens, FD collateral holds, card authorisations and guarantor deposits.
- **Status codes** keep Fineract's numbering per kind (loan 100–700, deposit 100–800) but share the machine infrastructure and the history table.

What this costs: one more abstraction in P3 (the account kernel must exist before `loan-lifecycle` is built). What it saves: P5-D and P6-A each shrink to "write an engine", and the recovery team's "interest, maturity instructions and GL entries for savings and FDs" (§3.7) becomes one implementation.

### 3.3 One posting desk, one approvals inbox, one reversal path (fixes W3)

[R] `posting-management` becomes the **only** human-facing write surface for non-customer-channel postings. It composes kernel commands (manual JE, CASA debit/credit, loan repayment, cash movement, FD funding) into legs. `accounting` keeps `PostingService` (machine API) and loses FR-ACC-04/05 as separate endpoints; teller cash posting is a `posting-management` leg type with the till as counter-account. The approvals inbox is a query over `command_log` and is rendered once.

### 3.4 One payment lifecycle, one dispute workflow, one receipt register (fixes W4)

[R] `payments` owns the **instruction lifecycle** (`INITIATED … DISPUTED`) and the dispute case for every rail, including cards. `reconciliation` consumes the lifecycle register; it does not keep its own `receipt` table. For LENDER/TREASURY tenants, where veend-tenant and Giro move the money, those systems post into the **same** register via `POST /v1/receipts` (today's FR-REC-01), so one model covers both tenant types.

### 3.5 Capability map (where each existing spec lands)

| Capability (L3) | Absorbs existing specs | Owner squad | Tenant types |
|---|---|---|---|
| **Lending** | loan-products, loan-lifecycle, loan-transactions, charges (loan part), collateral-guarantors, restructuring-rescheduling | Squad 1 | all |
| **Deposits** | fixed-deposits (investor FD + retail TD engines), savings-current-accounts (CASA + commitment engines) | Squad 1 (kernel + investor FD), Squad 2 (CASA/TD) | TREASURY, BANK |
| **Payments** | payments-transfers-bills, card-management, dispute workflow, mandates, integrations-payments (adapter catalogue) | Squad 2 | BANK (adapters); all (receipt register) |
| **Cash & branch** | teller-branch-cash, organisation FR-ORG-07 | Squad 2 | BANK |
| **Credit risk** | classification (from cob-jobs FR-COB-07/09 and savings FR-SAV-07), writeoff-provisioning (incl. ECL), recovery-collections | Squad 1 | all (recovery/ECL used by all) |
| **Finance ops** | posting-management, accounting (manual side), fixed-assets-amortization, payroll, shareholder-management, GL closures | Squad 2 | BANK (payroll, shares, FA); all (posting desk) |
| **Insight** | reporting, regulatory-reporting, reconciliation-exceptions, statements (via kernel), rpt_views | Squad 1 (core + recon), Squad 2 (CBN/bureau) | all |
| **Kernel (L2)** | accounting (PostingService, CoA), clients, organisation (calendar/offices/payment types), schedule engine → ProductEngine, extensibility | Squad 1, frozen API after G3 | all |
| **Platform (L1)** | platform-core, events-notifications, cob-jobs (runner only) | Squad 1 | all |

The existing module files stay as the detailed specs; add a one-line "Capability:" header to each. The feature register's "Module" column maps 1:1 onto these capabilities.

### 3.6 Boundary enforcement that does not rely on discipline (fixes W8)

[R] Three mechanisms, all cheap in Postgres and TypeScript:
1. **Schema-per-capability inside the tenant schema** (`t_x.lending.*`, `t_x.deposits.*`, `t_x.kernel.*`). A capability's DB role has `USAGE` only on its own schema and `kernel`. Cross-capability reads go through kernel views or queries exposed as code contracts.
2. **Published contracts per capability** (`src/capabilities/<name>/contract.ts`): commands, queries and events it exports. The lint rule allows imports only from `contract.ts` files and from `kernel/*`.
3. **Event-first integration between capabilities** (outbox already exists): recovery cases open on `loan.delinquency_changed`, CBN returns read COB snapshots, payments routes inbound credits by a kernel lookup, not by importing `lending`.

### 3.7 Runtime shape by tenant type (fixes W9, W10)

[R] Keep one codebase and one image; vary the **deployment profile**:

| Profile | Processes | Who |
|---|---|---|
| `lender` | `api`, `worker`, `clock` (as today) | Veend lending tenants |
| `treasury` | same as lender | Giro |
| `bank` | `api` (branch/back-office), **`channel-api`** (NIP inbound, card auth, USSD: separate pool, no COB-lock wait, p99 < 2 s), `worker`, `clock`, **`report-worker`** (read replica) | MFB tenants |

Design consequence for BR-COB-09: on `channel-api`, a COB lock conflict on an account does **not** return 409. The credit is written to the kernel's `pending_credit` queue with the value date and applied by the COB partition when it releases the lock (or by inline catch-up after COB). Inbound money is never refused because of a batch.

Physical isolation: BANK tenants run on their own cluster (the ADR-003 escape hatch, made the default for the bank profile) so a bank's 24×7 load and PCI scope never touch lender tenants.

### 3.8 Extraction seams (so "modular" stays optional, not mandatory)

The monolith is right for 2026–27. Design the seams so that two components can become services without rewriting:
- **Payments adapters** (NIBSS/cards) are the first candidates: they need 24×7, separate certification and PCI scope. They already talk to the kernel only through commands and the receipt register.
- **Insight** (reporting, returns, rpt_views) is the second: read-only, replica-backed, bursty.
Everything else stays in-process; extracting the ledger would reintroduce distributed transactions, which ADR-004 exists to avoid.

## 4. Changes this makes to the plan

| Item | Change | Effort |
|---|---|---|
| P3 | Add the **account kernel** and `ProductEngine` contract before `loan-lifecycle`; implement `LoanEngine` on it | +2 weeks in P3 |
| P5-D, P6-A | Fixed deposits and CASA become `InvestorFdEngine`, `TermDepositEngine`, `CasaEngine`, `CommitmentEngine` on the kernel | −3 to −4 weeks across the two phases |
| P6-B | Posting desk absorbs manual JE and cash legs | neutral |
| P6-C, P7-K | Single lifecycle and dispute model | −1 week |
| P4, P6-A | Classification moves to the credit-risk capability, covering loans and overdrafts | neutral, removes R-REG-01's structural cause |
| P5, P7-G | Reporting and regulatory returns under one Insight capability with one snapshot owner | −1 week |
| P0 | Schema-per-capability roles, contract-file lint, deployment profiles, `channel-api` process | +2 weeks in P0 |
| P-D | Start NIBSS, processor and PCI onboarding with a named owner | 0 eng weeks, lead time starts |
| Specs | Add BR sections to the 11 rule-less modules before squad 2 estimates | ~1 week architect time |

Net: roughly neutral on calendar, materially lower on duplicated code and on the two red structural risks (R-ARC-06, R-REG-01).

## 5. Dependency and delivery order (revised critical path)

```mermaid
flowchart LR
    P0[P0 platform + kernel scaffolding + profiles] --> KER[Kernel: ledger, account, party, calendar, InterestMath]
    KER --> LE[LoanEngine + lending capability]
    LE --> RISK[Credit risk: classification, provisioning]
    KER --> DE[Deposit engines: investor FD, CASA, commitment, TD]
    LE & DE --> INS[Insight: reports, statements, recon]
    DE --> CASH[Cash and branch]
    DE --> PAY[Payments: NIBSS, bills, mandates, cards]
    INS --> REG[Regulatory returns, bureau]
    KER --> FIN[Finance ops: posting desk, FA, payroll, shares]
    LE --> MIG1[LendLot migration]
    DE --> MIG2[Giro FD migration]
    PAY & CASH & REG & FIN --> MIG3[BankOne migration]
```

Gate change: **G3 now includes "kernel API frozen"**. Squad 2 may start deposit engines only after that gate, which is the single most effective guard against the three-engine outcome.

## 6. Build-vs-buy, said plainly [R]

The business requirement is "all features in the recovery team's documents". The architecture above can deliver it. The question leadership should still answer after BankOne discovery sizing is **which capabilities to build with differentiation and which to build as thin, commodity implementations**:

| Capability | Differentiating for Veend? | Recommendation |
|---|---|---|
| Lending kernel, schedule/allocation parity, on-lending, investor FDs | Yes | Build to the full spec |
| Ledger, posting, reconciliation, insight | Yes (the recovery team's core complaint is reporting integrity) | Build to the full spec |
| CASA, teller, posting desk, regulatory returns | Required for a bank tenant; not differentiating | Build, but to the minimum rule set that passes CBN/NDIC and the UAT pack; defer tiered interest slabs, multi-currency, escheat automation |
| Payments adapters (NIBSS, bills) | Required; commodity | Build the lifecycle and register; integrate via a sponsor/aggregator rather than direct NIBSS membership for the first bank tenant [A] |
| Cards | Required by the documents; commodity | Thinnest viable: processor-hosted issuance, auth-hold adapter, dispute case on the shared workflow; no in-house PAN handling |
| Payroll, shareholders, fixed assets | Listed in the documents; commodity, non-core | Build the GL-integrated minimum (register + period runs + journals). Do not build an HR system or a registrar |

This keeps the stakeholder decision intact (every feature exists) while putting engineering depth where the business differentiates.

## 7. Actions

1. Approve the layered capability map (§3.1) and the account kernel (§3.2) as **ADR-011**; mark `loan-schedule-engine`, `fixed-deposits` and `savings-current-accounts` as engines of that kernel.
2. Add "Capability" headers and BR sections to the 11 rule-less specs before squad 2 sizing.
3. Update roadmap P0/P3 gates per §4 and §5; add certification onboarding to P-D with an owner.
4. Re-confirm build depth per §6 after D10 (BankOne discovery).

**Status (2026-11-21):** 1 and 2 done (ADR-011 accepted; all 29 specs carry a `Capability` and `Build depth` header; the 11 thin specs have tabular BR sections). 3 done for the P0/P3 gates and durations; the certification-onboarding owner is **deferred** by leadership (roadmap D11). 4: build depth per §6 is **accepted** now, with D10 as a checkpoint rather than a precondition.
