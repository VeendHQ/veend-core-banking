# Module: Regulatory and Credit-Bureau Reporting

> Phase: **P7-G** (core CBN returns already in P5 via reporting) · Priority: P0 for BANK tenants · Status: Spec draft
> Capability: **Insight (reads the Insight snapshot and the Credit-risk classification; no local recomputation)** · Build depth: **minimum: the return set, validations and bureau files required by CBN/NDIC and the bureaus** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Scope origin: F-44, F-45 ([register](../03-gap-analysis/recovery-team-feature-register.md)); guide §3.5 "CBN Reports", "Credit Bureau Reports", §12 ("How are CBN and credit-bureau reporting definitions validated?"); Pettysave CBN workbook: MMFBR 300, 1000, 001, 141, 201, 202, 221, 311, 312, 321, 322, 451, 501, 641, 642, 651, 711, 746, 761, 762, 763, 764, 771, 811, 933, 951, 980, 996, AML/KYC [V sheet list]
> Fineract reference: `CreditBureau*` ([V] `fineract-provider/.../infrastructure/creditbureau/domain/CreditBureau.java`), stretchy reports

## 1. Overview & business purpose

This module produces regulator and bureau submissions from validated CBA data, with traceability to the GL and to loans:
- the **full CBN MFB monthly return set (MMFBR)**;
- NDIC returns (insured deposits, premium basis);
- AML/KYC returns;
- **credit-bureau** data submissions to CRC, FirstCentral and CreditRegistry (borrower, facility and repayment data), plus bureau enquiries for appraisal.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-REG-01 | **Return definitions as versioned code**: each MMFBR schedule maps its line codes (e.g. 10710 Micro Loans, 10770 Specific Provision, 20130 Time Deposits) to GL account sets, classification buckets or maturity buckets. Mapping tables are maintained by finance and compliance with an audit trail |
| FR-REG-02 | Generation for a reporting date (month-end COB snapshot), in the CBN template layout (XLSX/XML as required [A: current CBN eFASS/portal format]) |
| FR-REG-03 | **Validation rules before export**: (a) MMFBR 300 assets = liabilities + capital; (b) 300 loan lines = 761 total = Σ loan sub-ledger; (c) 761 buckets = classification engine output on the **printed exposure basis** (BR-WO-04a); (d) provisions in 300 = provisioning entry; (e) 1000 P&L ties to the GL income/expense for the period, with cumulative and monthly clearly labelled (input review I-2); (f) loan counts consistent across 711, 763 and 771 (input review I-1). A failing rule blocks submission unless overridden by compliance with a reason |
| FR-REG-04 | Submission log: generated file hash, approver, submitted at, portal reference, resubmissions |
| FR-REG-05 | **NDIC**: insured-deposit schedule (MMFBR 202 analogue), premium computation support |
| FR-REG-06 | **AML/KYC**: customer risk distribution, CTR (cash transactions ≥ threshold) and STR workflow hand-off to NFIU [A: goAML]; the AML/KYC return sheet |
| FR-REG-07 | **Credit bureau submissions**: monthly borrower and facility files in each bureau's format (individual and corporate), including classification, DPD, balances, guarantors, collateral; error-report ingestion and resubmission |
| FR-REG-08 | **Bureau enquiries** at appraisal: consent-gated request → report stored (encrypted) → summary to appraisal (FR-LN-14). veend-tenant's existing creditcheck integration can be reused through this API [A] |
| FR-REG-09 | Reproducibility: any past return can be regenerated from snapshots and match the submitted hash (or show documented adjustments) |

## 3. Features & sub-features

Return catalogue (all MMFBR schedules + AML/KYC) · mapping management · generation · validation · approval and submission log · NDIC · AML (CTR/STR) · bureau submissions · bureau enquiries · reproducibility.

## 4. Business rules & validations

| ID | Rule | Enforced at |
|---|---|---|
| BR-REG-01 | Returns are generated only from a **closed** month (GL closure posted) and from the Insight month-end snapshot | Run command |
| BR-REG-02 | Amounts are in N'000, rounded half-up to the nearest thousand, with a rounding-difference line reconciled per return | `ReturnGenerator` |
| BR-REG-03 | The classification basis and provisioning rates are printed on 761 and 771 | Layout |
| BR-REG-04 | Bureau files exclude customers without valid consent where the law requires it [A] | `BureauFileBuilder` |
| BR-REG-05 | Validation rules FR-REG-03 (a)–(f) must pass before export. An override needs a compliance checker and a reason, and is stored on the run | `ReturnValidator` |
| BR-REG-06 | Mapping changes are versioned. A run binds to the mapping version in force on its reporting date; a change is effective from the next reporting date unless a rerun is approved | Mapping tables |
| BR-REG-07 | Every return line is traceable: the run stores the set of source rows (hash and count) per line for drill-down | Run storage |
| BR-REG-08 | An approved run's file hash is immutable. A correction is a new run that references the original and carries a diff | Run command |
| BR-REG-09 | Classification figures come only from the Credit-risk classification snapshot; this capability never recomputes DPD, buckets or provisions | Dependency rule (ADR-011) |
| BR-REG-10 | Bureau files include every facility active, or closed, in the period, cut at month-end COB. Bureau rejections must be resolved before the next submission | Bureau submission |
| BR-REG-11 | CTR threshold is configuration (₦5m individual, ₦10m corporate [A]); STR handling is restricted to compliance roles and excluded from general views | CTR detector, IAM |
| BR-REG-12 | Non-CBA inputs (placements, borrowings, staff counts) are entered through manual-input screens with maker-checker and an evidence attachment | Manual-input command |

## 5. Data model

```sql
CREATE TABLE return_definition (code TEXT, version INT, name TEXT, layout JSONB, PRIMARY KEY (code, version));
CREATE TABLE return_line_mapping (return_code TEXT, version INT, line_code TEXT, source TEXT, selector JSONB, PRIMARY KEY (return_code, version, line_code));
CREATE TABLE return_run (id BIGSERIAL PRIMARY KEY, return_code TEXT, version INT, reporting_date DATE, status TEXT, validation JSONB,
  file_hash CHAR(64), approved_by TEXT, submitted_at TIMESTAMPTZ, portal_ref TEXT);
CREATE TABLE bureau_submission (id BIGSERIAL PRIMARY KEY, bureau TEXT, period DATE, file_hash CHAR(64), records INT, status TEXT, error_report JSONB);
CREATE TABLE bureau_enquiry (id BIGSERIAL PRIMARY KEY, client_id BIGINT, bureau TEXT, consent_ref TEXT, report_enc BYTEA, summary JSONB, at TIMESTAMPTZ);
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET/POST/PUT /CreditBureauConfiguration/...` (`creditBureau`, `mappings`, `organisationCreditBureau`, `configuration/{bureauId}`) | Fineract [V] (`CreditBureauConfiguration`) | Bureau setup (CRC, FirstCentral, CreditRegistry) |
| `POST /creditBureauIntegration/creditReport`, `GET /creditBureauIntegration/creditReport?...`, `POST /creditBureauIntegration/addCreditReport` | Fineract [V] (`creditBureauIntegration`) | Bureau enquiries at appraisal (consent-gated); reports stored encrypted |
| `POST /bureausubmissions` (`{bureau, period}`), `GET /bureausubmissions/{id}`, `POST /bureausubmissions/{id}?command=approve|submit|resubmit` | [Extension] | Monthly borrower and facility files |
| `GET /regulatoryreturns` (catalogue), `GET /regulatoryreturns/{code}`, `GET/PUT /regulatoryreturns/{code}/mappings` | [Extension] | Versioned mappings (BR-REG-06) |
| `POST /regulatoryreturns/{code}/runs` (`{reportingDate}`), `GET .../runs/{id}` (validation, file hash), `POST .../runs/{id}?command=approve|submit|override` | [Extension] | Validation rules a–f; compliance override with reason |
| `GET /runreports/MMFBR300?R_reportingDate=` and one `/runreports` name per schedule | Fineract [V] mechanism | Read-only rendering of a run |
| `POST /manualinputs` (placements, borrowings, staff counts), `?command=approve` | [Extension] | Non-CBA inputs with evidence (BR-REG-12) |
| `GET /amlalerts?type=CTR|STR`, `POST /amlalerts/{id}?command=file|dismiss` | [Extension] | Restricted to compliance roles |

## 7. Service-layer responsibilities

`ReturnGenerator` (mapping-driven), `ReturnValidator` (rules a–f), `BureauFileBuilder` per bureau, `BureauEnquiryClient`, CTR detector (COB).

## 8. Dependencies

accounting, reporting (snapshots), cob-jobs (classification), writeoff-provisioning, savings-current-accounts, fixed-deposits, clients, collateral-guarantors.

## 9. Integration requirements

CBN reporting portal [A format], NDIC portal, NFIU goAML [A], bureau SFTP/APIs.

## 10. Authorization & permissions

`GENERATE_RETURN`, `APPROVE_RETURN` (`_CHECKER`, compliance), `MANAGE_RETURNMAPPINGS` (+ `_CHECKER`), `SUBMIT_BUREAU`, `ENQUIRE_BUREAU` (consent required).

## 11. Transactional & accounting implications

None (read-only), except that validations depend on a closed GL period.

## 12. Error handling & edge cases

A late-posted adjustment after submission → a resubmission run with a diff; bureau rejections → corrected records queued; a mapping change mid-year → versioned, and old runs keep their version.

## 13. Testing requirements

Rebuild Pettysave's 30-Sep-2026 returns from migrated data and compare line by line, explaining the known 761 discrepancy (input review §2.2). Validation-rule unit tests. Bureau file schema validation.

## 14. Implementation status & outstanding gaps

Not implemented. [A] Current CBN submission format and portal; bureau contracts; NFIU integration; compliance owner for mappings.
