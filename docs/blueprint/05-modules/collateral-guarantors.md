# Module: Collateral and Guarantors (incl. mortgage support)

> Phase: **P7-R** (credit-risk track) · Priority: P1 · Status: Spec draft
> Capability: **Lending** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Scope origin: F-22, F-27, F-62 ([register](../03-gap-analysis/recovery-team-feature-register.md)); guide §3.2 "collateral requirements", §8 "collateral"; PAR columns Collateral, Collateral Value, Guarantor 1/2 (name, phone, address, % and value of exposure) [V structure]
> Fineract reference: `ClientCollateralManagement`, `LoanCollateralManagement` ([V] `fineract-loan/.../collateralmanagement`), `Guarantor` ([V] `fineract-provider/.../loanaccount/guarantor/domain/Guarantor.java`)

## 1. Overview & business purpose

This module records and values security for loans: physical collateral (property for mortgages, vehicles, equipment), financial collateral (FD/CASA liens, cash-backed), payroll/IPPIS assignment, and personal guarantors with exposure shares. It feeds appraisal, provisioning (collateral haircuts, where policy allows), recovery and reporting.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-COL-01 | Collateral types (configurable): REAL_ESTATE, VEHICLE, EQUIPMENT, FD_LIEN, CASA_LIEN, SALARY_DOMICILIATION/IPPIS, SHARES, OTHER. Each has a haircut %, revaluation frequency and required documents |
| FR-COL-02 | Collateral register per client: description, documents (title, registration), valuation (value, date, valuer), location, insurance (policy, expiry), perfection status (registered charge, NCR/collateral registry ref [A]) |
| FR-COL-03 | Pledge collateral to loans (many-to-many, with a pledged value). Coverage ratio = Σ (value × (1 − haircut)) / exposure |
| FR-COL-04 | **Financial collateral** places a hold on the FD/CASA (via the deposit modules), released at loan closure |
| FR-COL-05 | **Guarantors**: an existing client or an external person; relationship; guaranteed % or amount; optional guarantor deposit hold; contact details; exposure value computed |
| FR-COL-06 | Product rules: minimum coverage, required guarantor count, LTV for mortgages; enforced at approval |
| FR-COL-07 | Revaluation reminders; insurance expiry alerts; release of collateral at closure (with documentation checklist) |
| FR-COL-08 | **Mortgage support**: property collateral with LTV, insurance, title perfection, long-tenor declining-balance product ([loan-products](loan-products.md) FR-LP-09) |
| FR-COL-09 | Recovery: realisation of collateral or calling a guarantee → recovery transaction (proceeds), linked to [recovery-collections](recovery-collections.md) |

## 3. Features & sub-features

Types · register · valuations · pledges · coverage · holds · guarantors · product enforcement · alerts · release · realisation · mortgage specifics.

## 4. Business rules & validations

| ID | Rule | Enforced at |
|---|---|---|
| BR-COL-01 | Loan approval fails if coverage < product minimum, LTV > product maximum, or guarantor count < required. An override needs `OVERRIDE_COLLATERALPOLICY` with a checker and a reason, and is reported | `CollateralPolicyGuard` on `ApproveLoan` |
| BR-COL-02 | Σ `pledged_value` of one collateral item across loans ≤ value × (1 − haircut) at the latest valuation | Command validation |
| BR-COL-03 | Σ guarantor `guaranteed_pct` per loan ≤ 100%; `guaranteed_amount` ≤ the loan's exposure at pledge time | Command validation |
| BR-COL-04 | A valuation older than the type's `revalue_months` is stale: it counts as zero in coverage and blocks approval until revalued [A policy] | Coverage calculator, COB alert |
| BR-COL-05 | Financial collateral (`FD_LIEN`, `CASA_LIEN`) places a kernel hold equal to the pledged value. The hold cannot be released and the FD cannot be prematurely closed while the loan is open | Deposits engines (holds) |
| BR-COL-06 | Release of collateral or a guarantor is allowed only on a `CLOSED` or written-off loan, or with `RELEASE_COLLATERAL` plus a checker. Release completes a documentation checklist | Command |
| BR-COL-07 | A guarantor who is a client with a loan in arrears triggers a warning; one with a loan classified Lost is blocked [A] | Command validation |
| BR-COL-08 | Physical collateral without valid insurance counts as zero in coverage for `REAL_ESTATE` and `VEHICLE` [A policy]; expiry alerts fire 30 days ahead | Coverage calculator, COB alert |
| BR-COL-09 | Collateral values never post to the GL. Pledges are memo items (MMFBR 996 where applicable). Realisation proceeds post only as a recovery or repayment through loan-transactions | Posting rules |
| BR-COL-10 | Mortgage: LTV uses the lower of valuation and purchase price [A]; title perfection must be recorded before disbursement | Disbursement guard |
| BR-COL-11 | Guarantor phone and address are encrypted at rest; every read of them is written to the PII access log | Schema, PII audit |

## 5. Data model

```sql
CREATE TABLE collateral_type (code TEXT PRIMARY KEY, name TEXT, haircut_pct NUMERIC(9,6), revalue_months INT, docs JSONB);
CREATE TABLE collateral (id BIGSERIAL PRIMARY KEY, client_id BIGINT, type_code TEXT, description TEXT, value NUMERIC(19,6), valued_on DATE, valuer TEXT,
  insurance JSONB, perfection JSONB, hold_ref TEXT, status TEXT, documents JSONB);
CREATE TABLE loan_collateral (loan_id BIGINT, collateral_id BIGINT, pledged_value NUMERIC(19,6), PRIMARY KEY (loan_id, collateral_id));
CREATE TABLE guarantor (id BIGSERIAL PRIMARY KEY, loan_id BIGINT, client_id BIGINT, name TEXT, phone_enc BYTEA, address_enc BYTEA, relationship TEXT,
  guaranteed_pct NUMERIC(9,6), guaranteed_amount NUMERIC(19,6), hold_ref TEXT, status TEXT);
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET/POST/PUT/DELETE /collateral-management`, `/collateral-management/{id}`, `/collateral-management/template` | Fineract [V] | Collateral products/types with quality, base price, unit type and `pctToBase` (the haircut) |
| `GET/POST/PUT/DELETE /clients/{clientId}/collaterals`, `/clients/{clientId}/collaterals/{id}` | Fineract [V] | Client collateral register (quantity × base price) |
| `GET/POST/PUT/DELETE /loans/{loanId}/collaterals`, `/loans/{loanId}/collaterals/{id}`, `GET /loan-collateral-management/{id}` | Fineract [V] | Pledges with `quantity`; coverage computed from pledged value |
| `GET/POST/PUT/DELETE /loans/{loanId}/guarantors`, `/loans/{loanId}/guarantors/{guarantorId}`, `GET /loans/{loanId}/guarantors/template`, `GET /loans/{loanId}/guarantors/accounts/template` | Fineract [V] | Existing client or external person; `guarantorFundingDetails` for deposit-backed guarantees (holds) |
| `POST /loans/{id}?command=recoverGuarantees` | Fineract [V] | Call a guarantee |
| `POST /clients/{clientId}/collaterals/{id}/valuations`, `GET .../valuations` | [Extension] | Valuation history, valuer, insurance, perfection |
| `GET /loans/{loanId}/collaterals/coverage` | [Extension] | Coverage ratio and policy result (BR-COL-01) |
| `/clients/{id}/documents` for title and insurance documents | Fineract [V] |  |

## 7. Service-layer responsibilities

`CoverageCalculator`, `CollateralPolicyGuard` (hook on `ApproveLoan`), hold integration, alert jobs (COB).

## 8. Dependencies

clients, loan-lifecycle, savings-current-accounts, fixed-deposits, writeoff-provisioning, recovery-collections.

## 9. Integration requirements

National Collateral Registry (movables) [A]; property title verification (manual).

## 10. Authorization & permissions

`MANAGE_COLLATERAL`, `VALUE_COLLATERAL`, `RELEASE_COLLATERAL` (+ `_CHECKER`), `MANAGE_GUARANTORS`, `OVERRIDE_COLLATERALPOLICY` (`_CHECKER`).

## 11. Transactional & accounting implications

No GL impact on pledge, apart from memo/off-balance-sheet tracking (CBN MMFBR 996 if applicable). Realisation proceeds post as a recovery or repayment. Holds affect available balances only.

## 12. Error handling & edge cases

Collateral shared by co-borrowers; an expired valuation at approval (blocked); a guarantor who is also a borrower in arrears (warning).

## 13. Testing requirements

Coverage calculations; approval-guard tests; hold/release lifecycle.

## 14. Implementation status & outstanding gaps

Not implemented. [A] Pettysave collateral and guarantor data quality (803 PAR rows carry collateral text); valuation policy.
