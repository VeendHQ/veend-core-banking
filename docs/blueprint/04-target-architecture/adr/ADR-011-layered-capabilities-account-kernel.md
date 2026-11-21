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
