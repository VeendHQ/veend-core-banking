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
