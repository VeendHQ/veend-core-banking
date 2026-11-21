# Module: Extensibility (typed attributes, replacing datatables)

> Phase: P1 · Priority: P1 · Status: Spec draft
> Capability: **Financial kernel (L2)** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Fineract reference: `DatatablesApiResource`, `x_registered_table`, runtime DDL
> veend-tenant touchpoints: datatable `userdata.email` ([V] `createBorrower`, `updateBorrower`) and datatable `loandata.{loanReason, channel, remitaMandateReference}` ([V] `createLoan`, `updateLoanDatatable`, 12 call sites)

## 1. Overview & business purpose

This module lets tenants attach custom fields to clients, loans and products **without runtime DDL**. It replaces Fineract datatables, whose runtime-created tables are hard to version, migrate and validate.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-EXT-01 | Define an attribute schema per entity type (`client`, `loan`, `loan_product`) as JSON Schema (draft 2020-12), versioned |
| FR-EXT-02 | Validate the `attributes` JSONB on write against the active schema version |
| FR-EXT-03 | Allow indexed search on attributes flagged `searchable` (GIN or expression index created by migration, not at runtime) |
| FR-EXT-04 | Compat: `PUT /datatables/{loandata\|userdata}/{id}?genericResultSet=true` maps to an attributes merge. Datatables arrays inside `POST /clients` and `POST /loans` map the same way |
| FR-EXT-05 | Seed the `loan` schema with `loanReason`, `channel`, `remitaMandateReference`, and the `client` schema with `email` (promoted to a column) |

## 3. Features

| Feature | MVP? |
|---|---|
| Per-entity JSON Schema, versioning | Yes |
| Compat datatable endpoints for `loandata`/`userdata` | Yes |
| Multi-row datatables (one-to-many) | No: model them as proper tables if needed |
| UI form generation | No |

## 4. Business rules

| ID | Rule | Enforced at |
|---|---|---|
| BR-EXT-01 | Unknown attribute keys from OAuth2 clients sending `strict=true` are rejected. Otherwise they are stored under `attributes._legacy` with a warning log, so that veend-tenant is not broken | Validator |
| BR-EXT-02 | Schema changes are additive within a version. Removing a field needs a migration that copies the data out | Schema versioning |
| BR-EXT-03 | Attribute values are **never** used in financial calculations | Code review rule, lint |
| BR-EXT-04 | The attributes document is capped at 16 KB per entity; larger payloads are rejected with 413 | Validator |
| BR-EXT-05 | Searchable attributes get their index through a migration, never at runtime | Migration runner |
| BR-EXT-06 | `_legacy` keys are reported monthly and must be promoted to the schema or dropped within one quarter | API metrics |

## 5. Data model

```sql
CREATE TABLE attribute_schema (entity TEXT, version INT, schema JSONB NOT NULL, active BOOLEAN NOT NULL,
  PRIMARY KEY (entity, version));
-- entity tables carry `attributes JSONB NOT NULL DEFAULT '{}'`
CREATE INDEX ix_loan_attr_mandate ON loan ((attributes->>'remitaMandateReference'));
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET /datatables`, `POST /datatables` (register a table definition: `{datatableName, apptableName, columns[]}`), `PUT /datatables/{datatableName}`, `DELETE /datatables/{datatableName}` | Fineract [V] | Definitions are stored as versioned JSON Schemas (FR-EXT-01), not as physical tables; the API shape is unchanged |
| `POST /datatables/register/{datatable}/{apptable}`, `POST /datatables/deregister/{datatable}` | Fineract [V] |  |
| `GET /datatables/{datatable}/{apptableId}?genericResultSet=true` | Fineract [V] | Returns `{columnHeaders:[{columnName, columnType}], data:[{row:[...]}]}` |
| `POST /datatables/{datatable}/{apptableId}`, `PUT /datatables/{datatable}/{apptableId}` (one-to-one), `PUT /datatables/{datatable}/{apptableId}/{datatableId}` (one-to-many) | Fineract [V] | `loandata` and `userdata` writes map to the `attributes` JSONB; unknown keys go to `_legacy` (BR-EXT-01) |
| `DELETE /datatables/{datatable}/{apptableId}` | Fineract [V] |  |
| `POST /datatables/{datatable}/query` | Fineract [V] | Searchable attributes only (BR-EXT-05) |
| `datatables[]` inside `POST /clients` and `POST /loans` | Fineract [V] | Same mapping |

## 7. Service-layer responsibilities

`AttributeValidator` (ajv, compiled and cached per schema version), `AttributeMerger`.

## 8. Dependencies

platform-core. Consumed by clients, loan-lifecycle and loan-products.

## 9. Integration

Attribute changes are included in `client.updated` and `loan.updated` events.

## 10. Authorization

`UPDATE_<ENTITY>` covers attributes. `UPDATE_ATTRIBUTESCHEMA` is required to change a schema.

## 11. Transactional & accounting implications

None.

## 12. Edge cases

- `remitaMandateReference` is also stored on veend-tenant `Loans` ([V] DQ-5). The CBA copy is informational only.
- Migration: Fineract datatable rows are read via SQL from the registered tables and converted to JSONB.

## 13. Testing

Schema validation unit tests; compat datatable contract tests.

## 14. Status & gaps

- Not implemented.
- [A] Full production list of registered datatables and columns (`SELECT * FROM x_registered_table`).
