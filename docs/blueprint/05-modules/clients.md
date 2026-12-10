# Module: Clients

> Phase: P1 · Priority: P0 (parity) · Status: Built (P1, 2026-12-10): FR-CLI-01..07; FR-CLI-08..11 and the sub-resources later (§14)
> Capability: **Financial kernel (L2): party** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Fineract reference: `ClientsApiResource`, `m_client`, datatable `userdata`, `SearchApiResource`
> veend-tenant touchpoints: `createBorrower` (search by phone then create), `getBorrower`, `updateBorrower` (+ `userdata.email`) ([V] D2.2 C1–C4). `Users.clientId` holds the id.

## 1. Overview & business purpose

This module is the CBA party record for each borrower: identity, contact details, status and KYC references. Full KYC evidence (bank statements, BVN verification payloads) **stays in veend-tenant**. The CBA keeps the identifiers needed for regulatory reporting and de-duplication.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-CLI-01 | Create a client with `firstname`, `lastname`, optional `middlename`, `mobileNo`, `email`, `dateOfBirth`, `gender`, `officeId`, `externalId`, and `legalForm` (PERSON/ENTITY). Activate immediately or later |
| FR-CLI-02 | Store a BVN and NIN encrypted, plus `bvn_hash` for lookup. Validate that a BVN is 11 digits |
| FR-CLI-03 | Search by `mobileNo` (exact, normalised to E.164), `externalId`, `bvnHash`, `accountNo`, or a name prefix |
| FR-CLI-04 | Update contact and name fields with an audit diff. Changing the BVN requires maker-checker |
| FR-CLI-05 | Status lifecycle: PENDING(100) → ACTIVE(300) → CLOSED(600). Also REJECTED and WITHDRAWN (Fineract codes) |
| FR-CLI-06 | Enforce a de-duplication policy: by default, unique active `mobileNo` per tenant **and** unique `bvn_hash` per tenant |
| FR-CLI-07 | Provide the compat endpoints C1–C4 with Fineract shapes |
| FR-CLI-08 | Provide a client summary: active loans, total outstanding, arrears (a read model for veend-tenant) |
| FR-CLI-09 | **Customer risk profile** (recovery-team F-02): risk rating (LOW/MEDIUM/HIGH) from rules (occupation, geography, product, channel, PEP, adverse media), PEP flag, source of funds, next review date. High-risk clients need enhanced due diligence and approval |
| FR-CLI-10 | **CBN KYC tier** (1/2/3), derived from the identity evidence collected (BVN/NIN verified, address verified, ID documents). Drives deposit and transaction limits ([savings-current-accounts](savings-current-accounts.md) FR-SAV-04) |
| FR-CLI-11 | Corporate clients (non-person legal form): RC number, TIN, directors and signatories (as linked persons), for current accounts and SME loans |

## 3. Features

| Feature | Sub-feature | MVP? |
|---|---|---|
| Client CRUD | Create/activate, update, close | Yes |
| Identifiers | BVN, NIN, phone, email; encrypted storage | Yes |
| Search & dedupe | Phone, BVN hash, external id | Yes |
| Custom attributes | Replaces `userdata` datatable (`email` and any extras) | Yes (see [extensibility](extensibility-datatables.md)) |
| Client charges | Fineract client-level fees | No (future) |
| Family members, addresses, documents | | No (future); documents stay in veend-tenant |

## 4. Business rules

| ID | Rule |
|---|---|
| BR-CLI-01 | `mobileNo` is normalised: strip spaces, convert a leading `0` to `+234`. Stored as E.164 |
| BR-CLI-02 | When creating, if an ACTIVE client exists with the same normalised `mobileNo` **or** `bvn_hash`, return **the existing client** with `200` and `"deduplicated": true` on every create (the Fineract client shape plus the additive field). This matches the current `createBorrower` search-then-create behaviour ([V] `lendlot/index.js:515-525`). OAuth2 clients may send `?strictCreate=true` to get 409 `error.msg.client.duplicate` instead [Extension parameter] |
| BR-CLI-03 | `activationDate` ≥ the office opening date and ≤ the business date |
| BR-CLI-04 | A client cannot be closed while it has loans in status 100/200/300/700 |
| BR-CLI-05 | `externalId` is unique per tenant. veend-tenant should send `Users._id` (M2) |
| BR-CLI-06 | The account number is generated as a zero-padded 9-digit `id` (Fineract default; [A] confirm the production format) |

## 5. Data model

```sql
CREATE TABLE client (
  id BIGSERIAL PRIMARY KEY, account_no VARCHAR(20) UNIQUE NOT NULL, external_id VARCHAR(100) UNIQUE,
  legacy_fineract_id BIGINT UNIQUE,
  office_id BIGINT NOT NULL REFERENCES office(id), staff_id BIGINT REFERENCES staff(id),
  status SMALLINT NOT NULL, legal_form SMALLINT NOT NULL DEFAULT 1,
  firstname TEXT, middlename TEXT, lastname TEXT, fullname TEXT, display_name TEXT NOT NULL,
  mobile_no VARCHAR(20), email CITEXT, date_of_birth DATE, gender TEXT,
  bvn_enc BYTEA, bvn_hash CHAR(64), nin_enc BYTEA, nin_hash CHAR(64),
  activation_date DATE, closed_on DATE, submitted_on DATE NOT NULL,
  attributes JSONB NOT NULL DEFAULT '{}', version INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now());
CREATE UNIQUE INDEX uq_client_mobile_active ON client (mobile_no) WHERE status = 300;
CREATE UNIQUE INDEX uq_client_bvn_active ON client (bvn_hash) WHERE status = 300 AND bvn_hash IS NOT NULL;
CREATE INDEX ix_client_name ON client (lower(display_name) text_pattern_ops);
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET /search?query=&resource=clients,...` (C1) | Fineract [V] | Returns `[{entityId, entityType:'CLIENT', entityMobileNo, entityName, entityAccountNo}]` |
| `POST /clients` (C2), with `datatables:[{registeredTableName:'userdata', data:{email}}]` | Fineract [V] | Returns `{officeId, clientId, resourceId}`; `Idempotency-Key` honoured, `externalId` unique per tenant |
| `GET /clients/{id}` (C3), `GET /clients/external-id/{externalId}` [A version], `GET /clients?externalId=&displayName=&officeId=&offset=&limit=` | Fineract [V] | Fineract client shape with `status{id,code,value}`, `timeline`, `[y,m,d]` dates |
| `PUT /clients/{id}` (C4) | Fineract [V] | Returns `{clientId, resourceId, changes}` |
| `POST /clients/{id}?command=activate|close|reject|withdraw|reactivate|undoRejection|undoWithdrawal|assignStaff|unassignStaff` | Fineract [V] | Status codes as Fineract |
| `GET/POST/PUT/DELETE /clients/{id}/identifiers` | Fineract [V] | BVN/NIN stored encrypted; the identifier type is a code value |
| `GET /clients/{id}/accounts` | Fineract [V] | Loan, savings and FD accounts; used by Giro |
| `GET/POST/PUT/DELETE /clients/{id}/familymembers` | Fineract [V] | Next of kin |
| `/clients/{id}/documents`, `/clients/{id}/images` | Fineract [V] (`/{entityType}/{entityId}/documents|images`) | KYC documents, photo |
| `GET /clients/{id}/charges`, `POST /clients/{id}/charges` | Fineract [V] | Client-level fees (BANK tenants) |
| `GET /clients/{id}?associations=...` summary fields (`BVN hash`, KYC tier, risk rating) | Additive fields | Optional extras on the Fineract shape; never renamed |
| `GET /clients?bvn=` (hashed server-side, never logged) | [Extension] query parameter | Dedupe by BVN |

## 7. Service-layer responsibilities

- Commands: `CreateClient`, `ActivateClient`, `UpdateClient`, `CloseClient`.
- Queries: `FindClients`, `GetClient`, `ClientSummary`.
- `PiiCipher`: KMS envelope encryption, plus HMAC with a tenant-specific key for hashes.

## 8. Dependencies

- Upstream: platform-core, organisation.
- Downstream: loan-lifecycle (borrower), reporting.

## 9. Integration requirements

- Events: `client.created`, `client.updated`, `client.closed`.
- No external calls. BVN verification stays in veend-tenant.

## 10. Authorization

`CREATE_CLIENT`, `ACTIVATE_CLIENT`, `UPDATE_CLIENT`, `CLOSE_CLIENT`, `READ_CLIENT`, `READ_CLIENT_PII` (needed to see a decrypted BVN or NIN; every such read is logged). Maker-checker is recommended for `UPDATE_CLIENT` when the BVN changes.

## 11. Transactional & accounting implications

None. Clients do not post to the GL.

## 12. Error handling & edge cases

| Case | Behaviour |
|---|---|
| Race: two creates with the same phone | The unique partial index makes one fail with a constraint violation. The handler catches it and returns the existing client (compat) or 409 (native) |
| Client exists in another tenant (cross-lender borrower) | Allowed. Tenants are isolated |
| Migrated clients with duplicate phones | Migration quarantines them, and the uniqueness index is created after cleanup. [A] Duplicate volume unknown |
| Phone number recycled by the telco | The operator closes the old client or changes its number (maker-checker) |

## 13. Testing

- Unit: phone normalisation table tests; dedupe policy.
- Integration: compat C1–C4 contract tests from recorded LendLot samples; concurrency test on dedupe.
- Security: BVN never appears in logs (log-capture assertion).

## 14. Status & gaps

- **Built (P1, 2026-12-10).**
  - Table: [`db/migrations/capability/kernel/0003_clients.sql`](../../../db/migrations/capability/kernel/0003_clients.sql), in the kernel schema; the kernel role cannot delete clients. Permission codes: `db/migrations/tenant/0008_client_permissions.sql`.
  - Commands: `src/kernel/clients/`. Routes: `src/api/fineract/clients.ts` (`/clients`, `/search`). Encryption: `src/platform/pii/`. Tests: `test/platform/kernel/clients/`, `test/platform/pii/`.
- How the built version reads the spec:
  - FR-CLI-01: no `gender` yet: Fineract takes it as a code value (`genderId`), and codes arrive with Extensibility. `legacy_fineract_id` is there for migration.
  - FR-CLI-02 / §7 `PiiCipher`: BVN and NIN are sealed with AES-256-GCM under a per-tenant key derived (HKDF) from `PII_MASTER_KEY`; the lookup hash is an HMAC under another derived key. They are sealed in the API layer, before the command bus, so the command log, maker-checker inbox, idempotency store, audit and events never hold them in clear. The encryption is deterministic (the IV comes from the value), so an idempotent retry is byte-identical. `PII_PREVIOUS_MASTER_KEY` keeps old values readable and findable during a rotation. Production refuses to start without the key. [A] KMS envelope encryption replaces the env key when the KMS (security-tenancy §4) is chosen.
  - FR-CLI-03 / BR-CLI-01: mobile numbers are stored in E.164. `0` + 10 digits and `234…` become `+234…`; `00…` becomes `+…`; anything else must already be E.164. Search matches a number in any of those forms exactly, and otherwise names (contains), account numbers and external ids. Only the `clients` resource is searched.
  - FR-CLI-04: BVN and NIN change through `PUT /clients/{id}` with only those fields, as the separate command `UPDATE_CLIENTIDENTIFIER`. It is **held for a checker by default** (a tenant can turn that off with `PUT /permissions`). `GET /clients/{id}` shows them only to callers with `READ_CLIENT_PII` or `ALL_FUNCTIONS`, never `ALL_FUNCTIONS_READ`, and logs each disclosure without the values.
  - FR-CLI-06 / BR-CLI-02 / §12 race: creates take advisory locks on the mobile number and BVN hash before looking for a duplicate, so ten concurrent creates make one client (tested). The partial unique indexes stay as the backstop. BVN wins over mobile number when both match different clients. A pending create is de-duplicated against active clients too. Activation and updates refuse a number or BVN an active client already has (403 `error.msg.client.duplicate.mobileNo` / `.bvn`).
  - BR-CLI-03: activation must be on or after the office opening and submission dates and not after the business date; the other transitions check their own dates the same way. BR-CLI-04 joins the closure check in P2, when loans exist. BR-CLI-06: the account number is the id padded to 9 digits.
  - `userdata` and the tenant's own client datatables: rows live in `attributes` under the datatable's name; `userdata.email` is the client's email column. Keys a datatable does not define are kept under `attributes._legacy.<datatable>` (BR-EXT-01). `PUT /datatables/userdata/{id}` is served by Extensibility ([extensibility-datatables.md](extensibility-datatables.md) §14).
  - §9: events `client.created`, `client.updated` (with the changed field names) and `client.closed`, with ids only: no names or contact details.
  - Reason ids (`closureReasonId` and the others) are accepted and stored but not checked until code values exist.
- Not served yet: `/clients/{id}/identifiers`, `familymembers`, `documents`, `images`, `charges` (their modules), the summary of FR-CLI-08 (P2, with loans), FR-CLI-09..11 (risk, KYC tier and corporate clients: P5 and P6). `GET /clients/{id}/accounts` answers `{}` until loan and savings accounts exist.
- [A version] Error codes we could not confirm against Fineract are marked [A] in the code (identity, duplicate and search codes). They are checked when D12 pins the release.
- [A] Production rule for duplicate phones across inactive clients.
- [A] Whether `userdata` holds more columns than `email` in production (inspect `x_registered_table`).
