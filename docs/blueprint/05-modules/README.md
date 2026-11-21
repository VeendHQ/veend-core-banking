# D4 Module-by-Module Functional Documentation

Each module follows the fixed 14-section [template](_template.md). **Capability grouping ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), accepted 2026-11-21):** the modules below are the detailed specs, organised into seven business capabilities over a shared financial kernel, as set out in the [architecture review](../10-architecture-review/modular-strategy.md#35-capability-map-where-each-existing-spec-lands). Loans, CASA, commitment, retail term deposits and investor FDs are product engines on the account kernel. Module IDs prefix requirement and rule ids (e.g. `FR-TXN-03`, `BR-LN-08`).

Each spec header states its **Capability**, its layer and its agreed **build depth** (full, or the minimum rule set; decided 2026-11-21). Layers: L1 Platform → L2 Financial kernel → L3 Business capabilities → L4 Channels/adapters, with downward-only dependencies.

| Capability / layer | Module | Phase | Priority | Parity-critical? | Depth | Spec |
|---|---|---|---|---|---|---|
| **L1 Platform** | Platform core (tenancy, IAM, command bus, maker-checker, audit, business date) | P0–P1 | P0 | Indirect | full | [platform-core.md](platform-core.md) |
| | Events and notifications (outbox, webhooks) | P5 (outbox in P0) | P1 | No | full | [events-notifications.md](events-notifications.md) |
| | COB runner and jobs (classification steps are owned by Credit risk) | P4 | P0 | No (new) | full | [cob-jobs.md](cob-jobs.md) |
| **L2 Financial kernel** | Accounting: `PostingService`, chart of accounts, closures | P3 | P0 | Implicit | full | [accounting.md](accounting.md) |
| | Clients (party) | P1 | P0 | **Yes** (C1–C4) | full | [clients.md](clients.md) |
| | Organisation (offices, staff, currencies, payment types, calendar) | P1 | P1 | Payment types | full | [organisation.md](organisation.md) |
| | Extensibility (typed attributes, replacing datatables) | P1 | P1 | **Yes** (`loandata`, `userdata`) | full | [extensibility-datatables.md](extensibility-datatables.md) |
| | Loan schedule engine (schedule component of `LoanEngine`; single `InterestMath`) | P2 | **P0, highest risk** | **Yes** (L2) | full | [loan-schedule-engine.md](loan-schedule-engine.md) |
| **L3 Lending** (squad 1) | Loan products | P2 | P0 | **Yes** (P1–P3, L1) | full | [loan-products.md](loan-products.md) |
| | Charges | P2/P4 | P0 | **Yes** (P4–P6) | full | [charges.md](charges.md) |
| | Loan lifecycle (`LoanEngine`) | P3 | P0 | **Yes** (L3–L10) | full | [loan-lifecycle.md](loan-lifecycle.md) |
| | Loan transactions | P3 | P0 | **Yes** (T1–T2) | full | [loan-transactions.md](loan-transactions.md) |
| | Collateral and guarantors (incl. mortgage support) | P7-R | P1 | No | full | [collateral-guarantors.md](collateral-guarantors.md) |
| | Restructuring, rescheduling and refinancing | P7-R | P1 | No | full | [restructuring-rescheduling.md](restructuring-rescheduling.md) |
| **L3 Deposits** (squad 1 investor FD; squad 2 CASA/TD) | **Fixed deposits**: `InvestorFdEngine`, `TermDepositEngine` | P5-D | P0 | **Yes** (Giro G-S1..G-S6, G-C1/G-C2) | full (investor), minimum (retail TD) | [fixed-deposits.md](fixed-deposits.md) |
| | Savings, current and commitment accounts: `CasaEngine`, `CommitmentEngine` (incl. overdrafts) | P6-A | P0 (BANK) | Giro wallet mirror | minimum | [savings-current-accounts.md](savings-current-accounts.md) |
| **L3 Payments** (squad 2) | Payments, transfers, bills and NIBSS (single payment lifecycle, dispute workflow, receipt register) | P6-C | P0 (BANK) | No | minimum | [payments-transfers-bills.md](payments-transfers-bills.md) |
| | Card management (on the shared lifecycle and dispute workflow) | P7-K | P2 | No | minimum | [card-management.md](card-management.md) |
| | Integrations boundary, adapter catalogue and the Fineract API layer (L4 adapter, ADR-012) | P5 | P0 | **Yes** (all) | full | [integrations-payments.md](integrations-payments.md) |
| **L3 Cash & branch** (squad 2) | Teller, vault, cash and branch operations | P6-B | P0 (BANK) | No | minimum | [teller-branch-cash.md](teller-branch-cash.md) |
| **L3 Credit risk** (squad 1) | Classification engine (loans and overdrafts), write-off, provisioning, ECL | P4 | P0 | No (fixes DF-04) | full | [writeoff-provisioning.md](writeoff-provisioning.md) |
| | Recovery and collections case management | P7-R | P1 | No | full | [recovery-collections.md](recovery-collections.md) |
| **L3 Finance ops** (squad 2) | Posting management: the single posting desk (manual JEs, batches, cash legs, approvals, reversals) | P6-B | P0 (BANK) | No | minimum | [posting-management.md](posting-management.md) |
| | Fixed assets and amortization | P7-E | P1 | No | minimum | [fixed-assets-amortization.md](fixed-assets-amortization.md) |
| | Payroll | P7-E | P2 | No | minimum | [payroll.md](payroll.md) |
| | Shareholder management | P7-E | P2 | No | minimum | [shareholder-management.md](shareholder-management.md) |
| **L3 Insight** (squad 1 core/recon; squad 2 CBN/bureau) | Reporting (owner of the month-end snapshot; statements via the kernel) | P5 | P0 (compat) / P1 | **Yes** (R1–R3) | full | [reporting.md](reporting.md) |
| | Regulatory and credit-bureau reporting (full CBN MMFBR, NDIC, AML, bureaus) | P7-G | P0 (BANK) | No | minimum | [regulatory-reporting.md](regulatory-reporting.md) |
| | Reconciliation and exception management | P5 | P1 (P0 for go-live controls) | No (new; recovery-team RT-09) | full | [reconciliation-exceptions.md](reconciliation-exceptions.md) |
| *Future* | Groups / GLIM | P9 | P3 | — | — | [future/groups.md](future/groups.md) |
| *Future* | Participation / inter-tenant funding | Design P3, build P9 | P1 | Interim as-is | — | [future/investor.md](future/investor.md) |

"Minimum" depth means the rule set that passes CBN/NDIC requirements and the recovery-team UAT pack, with GL integration in full. It never means a feature is dropped: every F-nn in the [feature register](../03-gap-analysis/recovery-team-feature-register.md) still has an owner and an acceptance test.

## Cross-module dependency graph

```mermaid
flowchart LR
    PC[platform-core] --> ORG[organisation]
    PC --> EXT[extensibility]
    ORG --> CLI[clients]
    ORG --> ACC[accounting]
    ACC --> LP[loan-products]
    CHG[charges] --> LP
    ORG --> CHG
    LP --> SCH[schedule-engine]
    CHG --> SCH
    CLI --> LN[loan-lifecycle]
    LP --> LN
    SCH --> LN
    ACC --> LN
    LN --> TXN[loan-transactions]
    TXN --> COB[cob-jobs]
    LN --> COB
    COB --> WO[writeoff-provisioning]
    TXN --> WO
    ACC --> RPT[reporting]
    COB --> RPT
    PC --> EVT[events]
    LN & TXN & CLI & LP & CHG & RPT --> COMPAT[Fineract API layer]
    CLI & ACC & COB --> FD[fixed-deposits]
    FD --> COMPAT
    CLI & ACC & COB --> CASA[savings-current]
    CASA --> PST[posting-mgmt] & TLR[teller-branch] & PAY[payments-NIBSS]
    PAY --> CRD[cards]
    LN --> COLL[collateral-guarantors] & RS[restructuring]
    COB --> RCV[recovery] & REG[regulatory-reporting]
    ACC --> FA[fixed-assets] & PRL[payroll] & SHR[shareholders]
    WO --> REG
```
