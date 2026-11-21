# Hand-off Pack

> Prepared 2026-11-21. Status of the blueprint at hand-off: documentation complete for build start; ADR-010, ADR-011 and ADR-012 accepted; open business decisions listed per actor below.

The blueprint is long. This pack tells each group **what it receives, what it must give back, what it signs off, and when**. Every document links into the blueprint rather than repeating it.

## 1. Who gets what

| Actor | Hand-off | Primary interest |
|---|---|---|
| Engineering squads 1 and 2 (backend, tech leads) | [engineering-handoff.md](engineering-handoff.md) | How to build it: rules, recipes, work packages, gates |
| DevOps, SRE and security | [devops-sre-security.md](devops-sre-security.md) | Environments, deployment profiles, observability, security controls, DR |
| QA / SDET and UAT coordinators | [qa-uat.md](qa-uat.md) | Test harnesses, golden and contract suites, UAT pack and evidence |
| Integration teams: veend-tenant and Giro (bill-payment-portal) | [integration-consumers.md](integration-consumers.md) | What changes in their code (almost nothing), cut-over steps, events |
| Finance and accounting | [finance-accounting.md](finance-accounting.md) | Policies to decide, chart of accounts, posting matrix sign-off, closes and reports |
| Treasury and investments (fixed deposits) | [treasury-investments.md](treasury-investments.md) | FD policy decisions, payout worklist, deployment records, Giro migration |
| Operations and back office (loan ops, posting desk, checkers) | [operations-backoffice.md](operations-backoffice.md) | Daily procedures, maker-checker, reversals, exceptions, COB monitoring |
| Branch and teller staff (bank tenants) | [branch-teller.md](branch-teller.md) | Till and vault procedures, cash transactions, end-of-day balancing |
| Recovery and collections team | [recovery-collections-team.md](recovery-collections-team.md) | Case management, balance definitions, PTP, escalation, the rule that recovery never edits balances |
| Compliance, risk and regulatory reporting | [compliance-risk-regulatory.md](compliance-risk-regulatory.md) | Classification basis, provisioning, CBN/NDIC returns, bureau files, AML |
| Internal audit | [internal-audit.md](internal-audit.md) | Audit trail, call-over, evidence, independence of controls |
| Product owner and leadership sponsor | [product-leadership.md](product-leadership.md) | Decisions outstanding, gates, budget-sensitive items, deferred items |
| Bank tenant management (Pettysave MFB) | [bank-tenant-pettysave.md](bank-tenant-pettysave.md) | BankOne data access, product catalogue, migration, regulator notification |

## 2. Responsibility matrix (RACI)

R = does the work, A = accountable / signs off, C = consulted, I = informed.

| Deliverable or gate | Eng | DevOps/Sec | QA | Integr. teams | Finance | Treasury | Ops | Branch | Recovery | Compliance | Audit | PO/Leadership | Pettysave |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| P-D production facts and pinned API contract (D1–D12) | R | C | C | C | C | C | I | — | — | — | — | **A** | C (D10) |
| Finance policy sheet (D6) | C | — | — | — | **A/R** | C | C | — | — | C | I | I | — |
| FD policy sheet (D9) | C | — | — | C (Giro) | R | **A/R** | — | — | — | C | I | I | — |
| G0 security baseline | R | **A** | C | — | — | — | — | — | — | — | I | I | — |
| G2 schedule-engine parity | R | — | **A** | — | C | — | — | — | — | — | I | I | — |
| G3 posting matrix sign-off and kernel API freeze | R | — | C | — | **A** (posting) | C | — | — | — | — | I | **A** (freeze) | — |
| G4 COB parity, write-off and provisioning postings | R | — | C | — | **A** | — | C | — | C | C | I | I | — |
| G5 API contract suite, UAT pack, pen test | R | **A** (pen test) | **A** (contract, UAT evidence) | C | C | C | C | — | C | C | I | I | — |
| G5-D FD parity and native-mode approval | R | — | C | C (Giro) | C | **A** | — | — | — | — | I | I | — |
| G6 / G6-G tenant and Giro cut-overs | R | R | R | **R** | **A** (opening balances) | **A** (FD liability) | C | — | — | — | I | **A** (go/no-go) | — |
| G6-A..G6-C banking tracks | R | C | **A** | — | C | — | C | **C** | — | C | I | I | C |
| G7-R / G7-G credit-risk and regulatory | R | — | C | — | C | — | — | — | **C** | **A** | I | I | C |
| G7-E / G7-K enterprise and cards | R | C (PCI) | **A** | — | **A** (GL tie-out) | — | — | — | — | C | I | I | C |
| G8-B BankOne migration | R | R | R | — | **A** | — | C | C | C | **A** (returns) | C | **A** (go/no-go) | **A** |
| Deferred: NIBSS, card processor, PCI onboarding (D11) | — | C | — | — | — | — | C | — | — | C | — | **A** (when scheduled) | C |

## 3. Timeline the actors should plan against

Weeks are relative to kickoff and follow the [roadmap](../06-roadmap.md) after ADR-011. Dates are set at kickoff.

| Approx. week | Gate | Actors with work due before it |
|---|---|---|
| 3 | G-D production facts | Leadership (DB access), finance (D6 workshop), treasury (D9), engineering (D1–D5, D12) |
| 8 | G0 foundations | DevOps/security |
| 12 | G1 clients | Engineering; integration teams supply scrubbed `APICalls` samples |
| 18 | G2 schedule parity | QA, finance (rounding and day-count confirmations) |
| 28 | G3 ledger and kernel freeze | Finance (posting matrix sign-off), leadership (freeze approval); squad 2 onboarding starts |
| 33 | G4 COB and credit risk | Finance (write-off and provisioning policy), compliance (classification basis) |
| 37–38 | G5-D and G5 | Treasury, Giro team, QA (UAT pack), security (pen test), ops (runbooks) |
| 42–46 | G6-G and G6 cut-overs | Integration teams, finance, treasury, ops, leadership (go/no-go) |
| 39–59 | Banking, credit-risk, regulatory, enterprise tracks | Pettysave (D10 data), branch staff (UAT), compliance, recovery, finance |
| 67 | G8-B BankOne cut-over | Pettysave, compliance, finance, leadership |

## 4. How to use this pack

1. Read your actor document end to end; it is written to stand alone.
2. Each "What we need from you" item has an owner, a due gate and a blueprint reference. The product owner tracks them in the decision log.
3. Questions go to the architect through the product owner. Changes to scope go through the [feature register](../03-gap-analysis/recovery-team-feature-register.md); changes to architecture go through an ADR.
