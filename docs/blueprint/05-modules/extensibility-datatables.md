# Module: Extensibility (typed attributes, replacing datatables)

> Phase: P1 · Priority: P1 · Status: Built (P1, 2026-12-10) for clients; loans and loan products take rows when their modules land (§14)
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

- **Built (P1, 2026-12-10).**
  - Tables: [`db/migrations/capability/kernel/0004_attributes.sql`](../../../db/migrations/capability/kernel/0004_attributes.sql) (`datatable`, `attribute_schema`, the GIN index on `client.attributes`). Permission codes: `db/migrations/tenant/0009_datatable_permissions.sql`.
  - Code: `src/kernel/attributes/` (definitions, schemas, merger), `src/kernel/clients/datatables.ts` (client rows), `src/api/fineract/datatables.ts`. Tests: `test/platform/kernel/attributes/`.
- How the built version reads the spec:
  - §5: a datatable's values live in the entity's `attributes` under the datatable's name (`attributes.loandata.channel`, not `attributes.channel`). A row exists exactly when that key is present, two datatables cannot collide on a column name, and deregistering keeps the values. The index sketch becomes one GIN index (`jsonb_path_ops`) per entity table, which serves every equality search, so BR-EXT-05 holds with nothing indexed at runtime.
  - FR-EXT-01: each definition change that alters an entity's document schema adds an `attribute_schema` version; the latest is active. Validators are compiled once per schema (ajv, draft 2020-12). A test checks the seeded versions equal what the code builds.
  - FR-EXT-02 / BR-EXT-02: a row is checked against its columns (Fineract-style `validation.msg.<datatable>.<column>.*` codes), then the whole document against the active version. Definition changes cannot invalidate stored values: a column with values is not dropped or renamed, a String only grows, a column becomes mandatory only when every row has it and unique only when no two rows share a value, a new column cannot be mandatory once rows exist, and moving a datatable to another application table needs it empty.
  - FR-EXT-03: `GET /datatables/{name}/query?columnFilter=&valueFilter=&resultColumns=` searches columns flagged `indexed` (or `unique`). [A version] Fineract 1.9's POST form waits for D12.
  - FR-EXT-04: `PUT /datatables/userdata/{clientId}` (veend-tenant's email update) and the `datatables` array of `POST`/`PUT /clients` are served. A missing one-to-one row answers 404 `error.msg.datatable.entry.not.found` [A] on update. `?genericResultSet=true` is accepted on writes and ignored; on reads it gives Fineract's generic result set.
  - FR-EXT-05: `userdata` (email, which is the client's email column) and `loandata` (loanReason, channel, remitaMandateReference; remitaMandateReference indexed) are seeded as system-defined: they cannot be deleted or deregistered, and their seeded columns cannot change; tenants may add columns. [A] Column lengths until the production `x_registered_table` is read.
  - BR-EXT-01: unknown keys are kept under `attributes._legacy.<datatable>` with a warning log naming the keys (never the values). `?strict=true` refuses them with 400, for OAuth2 callers only.
  - BR-EXT-04: the cap is checked by the merger (413 `error.msg.attributes.too.large`) and by a CHECK constraint on `client.attributes`.
  - §10: definitions need Fineract's `CREATE/UPDATE/DELETE/REGISTER/DEREGISTER_DATATABLE` (the spec's UPDATE_ATTRIBUTESCHEMA) and `READ_DATATABLE`; rows need the entity's permission (`READ_CLIENT`, `UPDATE_CLIENT`), so maker-checker on UPDATE_CLIENT holds them too.
  - §9: `client.updated` carries the datatable's name, not its values. Entity audit records each row change (`client_datatable`).
  - Column types: String, Number (32-bit), Decimal (stored as an exact string, NUMERIC(19,6)), Boolean, Date, DateTime, Text. Dates are read with `dateFormat`/`locale`, decimals with `locale`; out, dates are `[y,m,d]`, date-times `[y,m,d,h,m,s]`.
- Not built yet:
  - `Dropdown` columns and `code` (code values module).
  - Multi-row datatables and `/datatables/{name}/{apptableId}/{datatableId}` (spec §3: not MVP).
  - Rows on loans (`m_loan`) and loan products (`m_product_loan`): their definitions exist, and their ids answer 404 until P2. The loan table gets its own GIN index then.
  - BR-EXT-06: the monthly `_legacy` report. The warning logs carry what it needs.
  - Migration of Fineract datatable rows (P6).
- [A] Full production list of registered datatables and columns (`SELECT * FROM x_registered_table`).
