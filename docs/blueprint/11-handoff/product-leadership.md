# Hand-off: Product Owner and Leadership Sponsor

> **Audience:** the product owner of Fineract-Mod, the CTO and the executive sponsor. **Your role:** you hold the decision log, chair go/no-go meetings, unblock access and budget, and decide scope.

## 1. Where the programme stands

| Item | State |
|---|---|
| Blueprint (D1–D7, review, hand-offs) | Complete for build start |
| Build approach | TypeScript rebuild; Apache Fineract as specification and test oracle (ADR-001, ADR-009) |
| Scope | Lending parity + GL, fixed deposits, then the full microfinance-bank CBS from the recovery-team documents (ADR-010; 67 features in the [register](../03-gap-analysis/recovery-team-feature-register.md)) |
| Structure | Seven capabilities over an account kernel; build depth per capability agreed (ADR-011, 2026-11-21) |
| API | Apache Fineract REST API served as-is; consumers change only base URL and credentials (ADR-012, 2026-11-21) |
| Plan | First lending-tenant cut-over ≈ week 46; Giro FD cut-over ≈ week 42; BankOne cut-over ≈ week 67 [A team and access] |

## 2. Decisions you hold

| # | Decision | Status | Blocks |
|---|---|---|---|
| L-1 | Production read access to LendLot and `APICalls` for discovery | **Open** | P-D, everything after |
| L-2 | Second squad (≈ 4 engineers + 1 SDET) from G3, and a compliance SME | **Open** | Banking tracks; without it add ≈ 40 weeks |
| L-3 | +1 engineer for P5-D so fixed deposits run parallel to P5 | **Open** | G5-D timing (+3 weeks if not) |
| L-4 | Top-up behaviour: keep parallel loans or atomic top-up (DF-07) | **Open** (product) | P3 |
| L-5 | Legal: GPL-3.0 framework base; Apache NOTICE handling; external product name | **Open** | External distribution |
| L-6 | On-lending target model (participation, sale, inter-tenant loan) | **Open** (finance, legal) | P9 |
| L-7 | BankOne data access for Pettysave (D10) and build-vs-buy checkpoint after D10 sizing | **Open** | P6-A sizing, P8-B |
| L-8 | NIBSS route (sponsor/aggregator vs direct), card processor, PCI onboarding owner (D11) | **Deferred** 2026-11-21 | Must restart ≥ 6 months before P6-C |
| L-9 | Kernel API freeze at G3 | Due at G3 | Squad 2 start |
| L-10 | Go/no-go for each cut-over (G6, G6-G, G8-B) | At each gate | Cut-over |

Decided: ADR-010 scope; ADR-011 structure and build depth; ADR-012 API.

## 3. Gates you chair

Each gate is a meeting with evidence, not a status update. Attendees and sign-offs follow the [RACI](README.md#2-responsibility-matrix-raci).

| Gate | Evidence you should see |
|---|---|
| G-D | Production facts captured; pinned Fineract version and OpenAPI; finance and FD policy sheets signed |
| G2 | Schedule engine 100% kobo-exact on the golden set |
| G3 | Balanced end-to-end scenarios; finance posting-matrix sign-off; kernel API frozen |
| G4 | 400-day COB time travel equals Fineract; write-off and provisioning postings approved |
| G5 | Contract, oracle and schema suites green; UAT pack signed; pen test clean |
| G6 per tenant | 14 days of green shadow reconciliation; zero open exceptions or each accepted by finance; go/no-go at C-2d and T-25m |
| G8-B | Pettysave TB, BS, PAR, deposits and CBN returns reconcile; regulator notified |

## 4. Risks to watch (top of the [register](../08-risk-register.md))

| Risk | Why it matters to you | Mitigation in place |
|---|---|---|
| R-ARC-06 scope and effort | Full-MFB scope roughly doubles delivery | Second squad; build depth per capability; kernel removes duplicate engines |
| R-REG-01 Pettysave classification | ~₦100m potential provision gap, independent of Fineract-Mod | Escalate to Pettysave now; one classification engine in Fineract-Mod |
| R-REG-03 certification lead times | NIBSS, card and PCI take months | Deferred by decision; tracked as D11 |
| R-API-01 Fineract version drift | API contract depends on the exact Fineract version | D12 pins it in week 3 |
| Access to production data | Golden fixtures and contract tests need it | L-1 |

## 5. Scope and change control

- New features enter through the feature register with an owner and acceptance test.
- Architecture changes need an ADR reviewed by the architect and approved by you.
- API changes are additive only; anything else needs an ADR (ADR-012).
