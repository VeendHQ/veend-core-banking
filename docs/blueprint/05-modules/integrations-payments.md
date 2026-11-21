# Module: Integrations Boundary (payments, Fineract API layer, external services)

> Phase: P1 (payment types, first Fineract routes) to P5 (API completion) · Priority: P0 · Status: Spec draft
> Capability: **Payments (adapter catalogue) and Channels/adapters (L4) for the Fineract API layer** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Fineract reference: n/a (compatibility target is Fineract's own REST API)
> veend-tenant touchpoints: all of `services/lendlot` (unchanged; same Fineract API, [ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)); Remita, Giro, IPPIS, Paystack, Flutterwave, CoralPay, Cgate, OnePipe, Vida, LoanDisk, Stanbic integrations stay in veend-tenant ([V] D1.2 §2)

## 1. Overview & business purpose

> **ADR-010 update:** the "CBA does not move money" boundary below applies to LENDER and TREASURY tenants. BANK tenants move money inside Fineract-Mod through [payments-transfers-bills](payments-transfers-bills.md), [teller-branch-cash](teller-branch-cash.md) and [card-management](card-management.md).

This module sets the boundary between Fineract-Mod and the outside world:
1. **What the CBA does not do:** move money, talk to payment rails, run credit decisioning, or send borrower notifications. Those stay in veend-tenant, which already integrates about 15 providers.
2. **How rails are represented in the CBA:** payment types, clearing accounts and external references.
3. **The Fineract API layer** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): the permanent API of Fineract-Mod, serving Apache Fineract's REST API as-is, so veend-tenant and Giro switch CBA by changing the base URL and credentials.
4. **Future direct integrations** (credit bureau reporting, NIBSS, card schemes): extension points only.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-INT-01 | Every financial command accepts `paymentType` and `externalRef` (provider reference) and persists them. `(paymentType, externalRef)` is unique (BR-TXN-01) |
| FR-INT-02 | Per-rail clearing account mapping (organisation module) so finance can reconcile settlement statements per rail |
| FR-INT-03 | **Fineract API layer**: serves the Fineract resources listed in [api-design §2](../04-target-architecture/api-design.md#2-conventions-that-are-fineracts-kept-exactly) as-is; at minimum every live endpoint of D2.2 §2 and D2.7 §4 with exact compatibility for the fields listed there |
| FR-INT-04 | Auth as Fineract: `/authentication` Basic for allow-listed service clients and OAuth2 bearer tokens; `Fineract-Platform-TenantId` checked against the principal |
| FR-INT-05 | `paymentTypeId` continuity: Fineract `paymentTypeId` → Fineract-Mod payment type per tenant (migrated `m_payment_type` ids). veend-tenant's hard-coded `1` maps to the migrated type 1 [A: likely "Money Transfer"/"Cash"] |
| FR-INT-06 | Derived idempotency for Basic-auth consumers that omit `Idempotency-Key` (api-design §4) |
| FR-INT-07 | Error shape as Fineract `ApiGlobalErrorResponse`: `{developerMessage, httpStatusCode, defaultUserMessage, userMessageGlobalisationCode, errors:[{developerMessage, defaultUserMessage, userMessageGlobalisationCode, parameterName}]}` |
| FR-INT-08 | Traffic metrics per endpoint, consumer and tenant, plus counts of ignored unknown fields (to catch consumer drift) |
| FR-INT-09 | Credit-bureau reporting extract (CRC, FirstCentral, CreditRegistry formats): **in scope, P7-G** via [regulatory-reporting](regulatory-reporting.md) |

## 3. Features

| Feature | MVP? |
|---|---|
| Payment types + clearing | Yes |
| Fineract API: clients (C1–C4), products (P1–P6), loans (L1–L10), transactions (T1–T2), reports (R1–R3), Giro savings (G-C*, G-S*) | Yes |
| Fineract write-off and recovery commands (for M3) | Yes |
| Optional typed client (`@veend/cba-client`) generated from the pinned Fineract OpenAPI plus extensions | Yes (P5) |
| Bureau reporting, NIBSS direct debit, card settlement | Future |

## 4. Business rules

- **BR-INT-01.** The API layer contains **no business logic**. It maps Fineract-shaped requests to commands and command results to Fineract-shaped responses.
- **BR-INT-02.** Unknown fields are ignored and logged (Fineract is lenient). Known-wrong payloads (DF-08) are rejected.
- **BR-INT-03.** Compat dates are parsed with `dateFormat` and `locale` from the body (`dd MMMM yyyy`, `en`). They are interpreted as **tenant-local dates**, not UTC.
- **BR-INT-04.** Compat numbers are emitted as JSON numbers with currency scale (`15500` or `15500.5`), matching Fineract.

## 5. Data model

```sql
CREATE TABLE compat_payment_type_map (fineract_payment_type_id BIGINT PRIMARY KEY, payment_type_id BIGINT NOT NULL REFERENCES payment_type(id));
CREATE TABLE compat_usage (route TEXT, method TEXT, day DATE, calls INT, PRIMARY KEY (route, method, day));
CREATE TABLE compat_derived_key (key_hash CHAR(64) PRIMARY KEY, txn_id BIGINT, created_at TIMESTAMPTZ DEFAULT now());
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| Every consumer route is the Fineract API as-is (D2.2 §2, D2.7 §4) at `/fineract-provider/api/v1` | Fineract [V] | No separate compat surface (ADR-012) |
| `GET/POST/PUT/DELETE /paymenttypes` | Fineract [V] | Payment-type ids are the integration contract for rails |
| `GET/PUT /externalservice/{serviceName}` | Fineract [V] | Provider configuration (SMTP, SMS, NIBSS adapter settings); secrets write-only |
| `POST /internal/{provider}/...` | Fineract `/internal/*` convention [V] | Provider callbacks (mTLS or IP allow-list); see payments and cards specs |

## 7. Service-layer responsibilities

`compat/lendlot/routes/*` (one file per Fineract resource), `compat/lendlot/mappers/*` (request → command, result → Fineract JSON), `compat/lendlot/errors.ts`, `compat/lendlot/dates.ts` (`[y,m,d]` arrays and the `dd MMMM yyyy` parser), `compat/lendlot/reports/*`.

## 8. Dependencies

All domain modules (via commands and queries only).

## 9. Integration requirements (summary of external systems)

| System | Owner after migration | CBA interaction |
|---|---|---|
| Giro (disbursement, wallet, payment requests) | veend-tenant | payment type GIRO; disbursement `externalRef` = Giro transfer id |
| Remita (mandates, deductions) | veend-tenant | payment type REMITA; ref = `${mandateRef}:${deductionDate}` |
| IPPIS | veend-tenant | payment type IPPIS |
| Paystack, Flutterwave, CoralPay, Cgate | veend-tenant | per-rail payment types; ref = provider reference |
| OnePipe, Vida | veend-tenant | payment types ONEPIPE, VIDA |
| LoanDisk | veend-tenant ([A] decommission?) | none |
| Insurance | veend-tenant | payment type INSURANCE for recoveries |
| **Giro FD funding and investor payouts** | Giro (`bill-payment-portal`) | payment type GIRO; refs = Giro purchase or payment-request references. A second compat consumer (savings endpoints, D2.7 §4) |

## 10. Authorization

Compat routes require the `SERVICE_LENDING` role permissions equivalent to the native operations.

## 11. Transactional & accounting implications

Clearing accounts make settlement reconciliation possible: Σ CBA postings to `REMITA_CLEARING` for a day must equal the Remita settlement amount (ops report `recon.clearing_account`).

## 12. Edge cases

- veend-tenant sends `transactionDate` = today for old deductions (DF-01). The facade cannot know the true date, so it accepts the value. The value-date fix lives in veend-tenant (M2).
- Shared mutable body leakage from the old client (DS-05) can add stray query params to GETs. The facade ignores unknown query params.

## 13. Testing

- **Contract tests:** at least 200 recorded LendLot request/response pairs per endpoint, scrubbed from the `APICalls` collection. The facade response must match on the consumed fields (D2.2 §4) and on status code.
- **Shadow comparison** during the parallel run (D6).

## 14. Status & gaps

- Not implemented.
- [A] Production `m_payment_type` list.
- [A] The production Fineract version, which determines the exact JSON shapes (some field names changed across releases, e.g. `transactionProcessingStrategyId` → `…Code`).
