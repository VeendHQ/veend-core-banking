# ADR-012: The Fineract API is the API

- Status: **Accepted** (2026-11-21, decided by engineering leadership)
- Deciders: Engineering leadership, architecture
- Relates to: ADR-007 (superseded in part), ADR-009, ADR-011
- Supersedes: the "two API surfaces" design in [api-design.md](../api-design.md) and the time-boxed facade in ADR-007

## Context

- Every existing consumer already speaks the Apache Fineract API: veend-tenant through `services/lendlot/index.js` (about 23 live methods), Giro through its own fork against the savings endpoints, and the recovery team's tooling against BankOne exports that follow the same vocabulary ([V] D2.2, D2.7).
- The previous design offered a native `/v1` REST API and a *temporary* LendLot-compat facade, with every consumer expected to migrate to `/v1` later (M5, Giro G2/G3). That doubles the API surface, doubles the contract tests, and asks two external teams to rewrite integrations that work.
- Apache Fineract publishes an OpenAPI description and client libraries, and its API conventions are known to every engineer who has worked with it. Using those conventions as-is removes a design task and a documentation task.
- Fineract's command model already has what we need: `Fineract-Platform-TenantId` ([V] `CommandConstants.COMMAND_HTTP_HEADER_TENANT_ID`), `Idempotency-Key` ([V] `CommandProperties.idemPotencyKeyHeaderName`), the `?command=` transition pattern ([V] `LoansApiResource:577`), the `CommandProcessingResult` envelope (`officeId, clientId, loanId, savingsId, resourceId, subResourceId, transactionId, changes`; [V] `CommandProcessingResult.java:34-52`), the `ApiGlobalErrorResponse` error shape (`developerMessage, httpStatusCode, defaultUserMessage, userMessageGlobalisationCode, errors[]`; [V]), `/v1/batches` for composite calls ([V] `BatchApiResource`), and `/v1/makercheckers` for approvals.

## Decision

1. **One API surface.** Fineract-Mod serves `/fineract-provider/api/v1/*` and nothing else. Paths, resource names, query parameters (`command`, `associations`, `template`, `genericResultSet`, `R_*`), request field names (`dateFormat`, `locale`, `transactionDate`, `paymentTypeId`, `externalId`), headers, response envelopes, status codes and error bodies follow Apache Fineract **as-is** for every resource Fineract has. The pinned Fineract version's OpenAPI document is the API contract (P-D task D12), and Fineract remains the test oracle for API shape as well as for figures (ADR-009).
2. **Extensions follow Fineract conventions.** Features Fineract lacks (NIBSS and bills, cards, teller vaults, payroll, fixed assets, recovery cases, regulatory returns, reconciliation, FD payouts and deployments) are added as new resources under the same base path, named the Fineract way: lower-case concatenated plural nouns (`/recoverycases`, `/payrollruns`), `?command=` for state transitions, the same result envelope and error body, `/internal/*` for machine-to-machine callbacks, `/runreports/{name}` for anything that is a report. Each extension is marked **[Extension]** in its spec.
3. **Additive differences only.** Fineract-Mod may add optional fields to responses and accept optional fields in requests, never remove or rename. Where Fineract's behaviour is a defect we have documented (DF-02 duplicate repayments, DF-08 lenient `editDisbursements`), Fineract-Mod is stricter, and each such difference is listed in [D6 §4](../../07-migration-strategy.md#4-api-compatibility-considerations).
4. **Representation follows Fineract.** JSON numbers for amounts (serialised exactly from `NUMERIC(19,6)` at currency scale), `[yyyy,m,d]` date arrays in responses, `dateFormat`/`locale` in request bodies, Fineract enum ids and codes (`loanStatusType.active`, `accountingRule: 4`), positional `genericResultSet` report rows. Internally money stays decimal (ADR-002).
5. **Auth follows Fineract.** HTTP Basic (`/authentication`) and OAuth2 bearer tokens are both accepted, as in Fineract. Basic is restricted to allow-listed service clients and is the mechanism existing consumers keep using at cut-over; OAuth2 is recommended for new clients. Permission codes are Fineract's.
6. **No native `/v1`, no retirement date.** The "compat facade" ceases to be a facade: it is the API layer of the modular monolith, still with no business rules in it (ADR-011 L4). M5 "switch to native API" is removed from the veend-tenant change packages, and Giro's G2/G3 use Fineract fixed-deposit resources. The `@veend/cba-client` package becomes a typed JavaScript client over the Fineract API (generated from the OpenAPI document), offered to consumers but not required.

## Consequences

- **Integration cost at cut-over is the base URL and credentials**, for veend-tenant and for Giro. The recorded-traffic contract suite remains the acceptance gate (G5), now for the whole API rather than for a facade.
- **We inherit Fineract's quirks on purpose**: date arrays, locale strings in bodies, numeric ids, `command` query strings. Engineers must not "improve" them; a change needs an ADR.
- **Fineract's API is version-dependent.** Sub-resource paths and command names differ between Fineract releases (for example `external-id` routes). P-D D12 pins the version LendLot runs ([V] D1 for the current estimate) and the OpenAPI file is committed to the repo as the contract. Specs mark version-sensitive items [A] until D12 closes.
- **Extensions need governance**: a short naming checklist in [api-design.md](../api-design.md#3-extension-conventions) and a review by the architect before a new top-level resource is added.
- **Risk R-ARC-05 (facade becomes permanent) is retired**; it was a risk only while the facade was meant to be temporary. A new risk, R-API-01 (Fineract version drift between LendLot and the pinned contract), replaces it.
- **Documentation**: every module spec's §6 lists Fineract endpoints as-is, with extensions marked. The native `/v1` catalogue is deleted.
