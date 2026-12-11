# Module: Platform Core

> Phase: P0 (foundations) and P1 (maker-checker UI hooks) · Priority: P0 · Status: Spec draft
> Capability: **Platform (L1)** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Fineract reference: `fineract-core` (commands, tenants, business date, useradministration), `fineract-security`, `fineract-command*`
> veend-tenant touchpoints: none directly. veend-tenant authenticates as a service client.

## 1. Overview & business purpose

This module provides the cross-cutting capabilities every financial module relies on:
- **tenancy**: resolution, isolation and provisioning
- **identity and RBAC**: users, service clients, roles and permissions
- the **command bus**: validation, idempotency, maker-checker, transaction scope and audit
- **business date** and tenant configuration
- the **outbox** (shared with [events-notifications](events-notifications.md))

It owns the platform schema and the `command_log`, `entity_audit`, `idempotency_key`, `business_date`, `app_user`, `role`, `permission` and `maker_checker_config` tables in each tenant schema.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-PLT-01 | Provision a tenant idempotently: schema, DB role, migrations, CoA template, default roles, admin user, sandbox twin |
| FR-PLT-02 | Authenticate service clients (OAuth2 client credentials) and human users (OIDC + MFA). Compat Basic auth on compat routes only |
| FR-PLT-03 | Resolve the tenant only from the principal. Reject a mismatching `Fineract-Platform-TenantId` header |
| FR-PLT-04 | Authorise every command and query against permission codes in the `ACTION_ENTITY` form |
| FR-PLT-05 | Enforce idempotency on every money-moving or creating command (`Idempotency-Key` or derived) |
| FR-PLT-06 | Hold commands for approval when maker-checker is enabled for the permission (optionally above an amount threshold). Approve or reject by a different user. Expire after the TTL. [V] P1 `src/platform/maker-checker`, `CommandBus.approve` |
| FR-PLT-07 | Record every command (success, failure, pending, rejected) in a hash-chained `command_log`, plus entity before/after diffs |
| FR-PLT-08 | Maintain a per-tenant business date and COB date. Allow manual advance for operations (with permission) and an automatic daily roll in the tenant timezone. [V] S10 |
| FR-PLT-09 | Expose a typed tenant configuration (timezone, currency, rounding default, max backdate days, COB schedule, reversal window). [V] P3 2026-12-11: max backdate days is the `max-backdate-days` global configuration (tenant migration 0013, `src/platform/configuration/`), default 3 days, enabled; timezone and currency are on the tenant record; the others come with their modules |
| FR-PLT-10 | Provide health and readiness checks, and a migration-status endpoint |
| FR-PLT-11 | **Transaction limits** (RT-10): per role and permission, a maximum amount per command and per business day. A command above the limit is refused with Fineract's 403 domain-rule violation `error.msg.transaction.limit.exceeded` (ADR-012), or routed to maker-checker when configured (P1). Limits are stored in `transaction_limit(role_id, permission_code, currency, per_txn_max, per_day_max)`. [V] S8 |

## 3. Features & sub-features

| Feature | Sub-feature | MVP? | Notes |
|---|---|---|---|
| Tenancy | Registry, provisioning, schema migration runner, sandbox twin, suspend/close | Yes | ADR-003 |
| IAM | Service clients (secret rotation), users, roles, permissions, MFA, password policy, lockout | Yes | Users may also come from an IdP |
| | Office-scoped data access | Yes | Hierarchy path filter |
| Command bus | Validation, idempotency, authz, transaction, audit, outbox hook | Yes | ADR-005 |
| Maker-checker | Per permission, thresholds, inbox, approve/reject, expiry | Yes | |
| Business date | Get, advance, auto-roll | Yes | |
| Config | Typed config with versioned history | Yes | |
| Global configuration flags (Fineract `c_configuration`) | Subset only | Partial | Only the flags we use |

## 4. Business rules & validations

| ID | Rule |
|---|---|
| BR-PLT-01 | The tenant key matches `^[a-z][a-z0-9_]{2,30}$` and does not contain `__` (S11: the separator of capability schemas `t_<key>__<capability>`). The schema is `t_<key>` and is immutable after creation |
| BR-PLT-02 | An idempotency record is `(tenant, client_id, key)`. A replay with the same `request_hash` returns the stored status and body. A different hash returns 409. A record is written **only on commit** |
| BR-PLT-03 | The maker cannot be the checker. A checker needs `<PERMISSION>_CHECKER` (or `CHECKER_SUPER_USER`). The approval re-validates against current state. [V] P1: approval validates the stored request against the schema again and runs it as the maker, with the maker's current permissions; a failure closes the entry as FAILED, except a transient one (lock or statement timeout), which leaves it pending |
| BR-PLT-04 | A pending command expires after `maker_checker_ttl_hours` (default 72) and becomes EXPIRED. [V] P1: tenant config `makerCheckerTtlHours`; the clock leader sweeps every minute, and deciding an overdue entry expires it first |
| BR-PLT-05 | The business date never goes backwards. Advancing more than 1 day queues COB for each skipped date in order. [V] S10: never backwards is enforced in the command and by a trigger. Because a forward move cannot be undone, a manual move may go at most one day past today in the tenant timezone (`error.msg.businessdate.too.far.ahead`). Beyond that it needs a platform administrator, via `POST /tenants/{key}/businessdate` (decided 2026-12-09). A jump lists the skipped COB dates in the `business_date.changed` event, which COB (P2) will consume |
| BR-PLT-06 | `command_log.hash = sha256(prev_hash ‖ id ‖ type ‖ payload_hash ‖ status ‖ finished_at)`. The genesis row has `prev_hash = sha256(tenant_key)` |
| BR-PLT-07 | Service-client tokens last 10 minutes. Client secrets are stored as argon2id hashes and rotated with 2 active secrets |
| BR-PLT-08 | A human user locks after 5 failed logins in 15 minutes |

## 5. Data model

```sql
-- platform schema
-- [V] db/migrations/platform/0002_tenant_registry.sql (S6): plus checks on key and schema = 't_' || key,
-- and a trigger that keeps key and schema immutable (BR-PLT-01)
CREATE TABLE platform.tenant (key TEXT PRIMARY KEY, schema TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'LENDER' CHECK (type IN ('LENDER','TREASURY','BANK')),  -- ADR-010
  status TEXT NOT NULL CHECK (status IN ('PROVISIONING','ACTIVE','SUSPENDED','CLOSED')),
  timezone TEXT NOT NULL DEFAULT 'Africa/Lagos', base_currency CHAR(3) NOT NULL DEFAULT 'NGN',
  sandbox_of TEXT REFERENCES platform.tenant(key), config JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
-- [V] db/migrations/platform/0003_oauth_client.sql (S7): plus name, timestamps, 1–2 secret hashes, and checks that
-- Basic usernames belong to tenant clients with a non-empty ip_allowlist and platform clients hold scopes
CREATE TABLE platform.oauth_client (client_id TEXT PRIMARY KEY, tenant_key TEXT REFERENCES platform.tenant(key),
  secret_hashes TEXT[] NOT NULL, scopes TEXT[] NOT NULL, legacy_basic_username TEXT UNIQUE, ip_allowlist CIDR[], active BOOLEAN DEFAULT true);
-- keyed by schema name ('platform' or 't_<key>'), so the platform schema's own history fits; mirrors each <schema>.schema_migrations [V] db/migrations
CREATE TABLE platform.schema_migration_status (schema_name TEXT, version TEXT, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ, PRIMARY KEY (schema_name, version));

-- tenant schema
CREATE TABLE app_user (id BIGSERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT, office_id BIGINT,
  idp_subject TEXT UNIQUE, password_hash TEXT, mfa_secret_enc BYTEA, status TEXT NOT NULL, failed_logins INT DEFAULT 0);
CREATE TABLE role (id BIGSERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL, description TEXT, disabled BOOLEAN DEFAULT false);
-- [V] db/migrations/tenant/0002_iam.sql (S7): permission, role, role_permission, principal_role (principal_type USER | SERVICE),
-- with the permission catalogue for the §10 entities; the tenant role may read the catalogue but not change it
CREATE TABLE permission (code TEXT PRIMARY KEY, grouping TEXT, entity TEXT, action TEXT, can_maker_checker BOOLEAN NOT NULL);
CREATE TABLE role_permission (role_id BIGINT REFERENCES role(id), permission_code TEXT REFERENCES permission(code), PRIMARY KEY (role_id, permission_code));
CREATE TABLE principal_role (principal_type TEXT, principal_id TEXT, role_id BIGINT REFERENCES role(id), PRIMARY KEY (principal_type, principal_id, role_id));
-- [V] db/migrations/tenant/0006_maker_checker.sql (P1): plus threshold_currency (a threshold applies to amounts in its
-- currency; others are held), a trigger allowing only can_maker_checker codes, the maker_checker_request inbox (one
-- mutable row per held command, decided once) and command_log.held_command_id linking each decision row to its
-- PENDING_APPROVAL row. Adds READ_PERMISSION and UPDATE_PERMISSION (+ _CHECKER) to the catalogue.
CREATE TABLE maker_checker_config (permission_code TEXT PRIMARY KEY REFERENCES permission(code), enabled BOOLEAN NOT NULL, threshold_amount NUMERIC(19,6));
-- [V] db/migrations/tenant/0003_commands.sql (S8): command_log, entity_audit, idempotency_key and transaction_limit, plus
-- chain_seq, amount and currency on command_log and a command_chain head row (BR-PLT-06). Rows are written once, at
-- their final status, and the tenant role may insert and read command_log and entity_audit but never change them.
-- idempotency_key.response is JSON (not JSONB) so replays are byte-identical, and `derived` marks 24-hour derived keys.
CREATE TABLE command_log (id BIGSERIAL PRIMARY KEY, type TEXT NOT NULL, permission_code TEXT NOT NULL,
  entity TEXT, entity_id BIGINT, actor_type TEXT, actor_id TEXT, maker_id TEXT, checker_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('PENDING_APPROVAL','RUNNING','SUCCEEDED','FAILED','REJECTED','EXPIRED')),
  payload_canonical JSONB NOT NULL, payload_hash TEXT NOT NULL, idempotency_key TEXT, result JSONB, error JSONB,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(), approved_at TIMESTAMPTZ, finished_at TIMESTAMPTZ,
  prev_hash TEXT, hash TEXT);
CREATE INDEX ON command_log (entity, entity_id);
CREATE INDEX ON command_log (status) WHERE status = 'PENDING_APPROVAL';
CREATE TABLE entity_audit (id BIGSERIAL PRIMARY KEY, command_id BIGINT REFERENCES command_log(id), entity TEXT, entity_id BIGINT, before JSONB, after JSONB);
CREATE TABLE idempotency_key (client_id TEXT, key TEXT, request_hash TEXT NOT NULL, status_code INT NOT NULL, response JSONB NOT NULL,
  command_id BIGINT, created_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (client_id, key));
-- [V] db/migrations/tenant/0005_business_date.sql (S10): seeded with today in the tenant timezone. A trigger refuses backwards
-- moves, and a deferred trigger keeps COB < BUSINESS. command_log and outbox_event gain business_date.
CREATE TABLE business_date (type TEXT PRIMARY KEY CHECK (type IN ('BUSINESS','COB')), date DATE NOT NULL, updated_at TIMESTAMPTZ);
CREATE TABLE tenant_config (key TEXT PRIMARY KEY, value JSONB NOT NULL, version INT NOT NULL, updated_by TEXT, updated_at TIMESTAMPTZ);
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `POST /authentication` (Basic → `base64EncodedAuthenticationKey`, `permissions[]`) | Fineract [V] | Allow-listed service clients only; argon2 hashes; rate-limited. [V] S7 `src/api/fineract/authentication.ts` (JSON body only) |
| OAuth2 bearer tokens (client credentials / OIDC via the IdP); `GET /tenants/{tenantId}/oidc-config` | Fineract [V] resource; IdP is ours | Recommended for new clients. [V] S7: client credentials at `POST /fineract-provider/oauth2/token` [Extension]; OIDC and `oidc-config` wait for the IdP choice |
| `GET /userdetails` | Fineract [V] | Principal, tenant, permissions. [V] S7 |
| `GET/POST/PUT/DELETE /users`, `/users/{id}`, `/users/template`, `POST /users/{id}?command=...` [A version] | Fineract [V] | Password changes go to the IdP where OIDC is used. [V] P1 `src/api/fineract/users.ts`: `password`/`repeatPassword` are hashed in the API layer; `POST /users/{id}?command=` and `/users/{id}/pwd` are not served (PUT changes a password) |
| `GET/POST/PUT /roles`, `/roles/{id}/permissions`, `POST /roles/{id}?command=enable|disable` | Fineract [V] | [V] P1 `src/api/fineract/roles.ts`, plus `DELETE /roles/{id}` |
| `GET /permissions?makerCheckerable=true`, `PUT /permissions` (maker-checker config) | Fineract [V] | Replaces a bespoke `/maker-checker/config`. [V] P1 `src/api/fineract/permissions.ts`: PUT is the UPDATE_PERMISSION command; `makerCheckerThresholds` in the body and `makerCheckerThreshold` on each entry are [Extension] fields |
| `GET /makercheckers?...`, `GET /makercheckers/searchtemplate`, `POST /makercheckers/{auditId}?command=approve|reject`, `DELETE /makercheckers/{auditId}` | Fineract [V] | Checker inbox. [V] P1 `src/api/fineract/makercheckers.ts`: also `DELETE ?command=reject` (Fineract's reject); a plain DELETE withdraws (the maker, or a checker). Filters: actionName, entityName, makerId, makerDateTimeFrom/To; the office, client and loan filters come with those modules |
| `GET /audits`, `GET /audits/{auditId}`, `GET /audits/searchtemplate` | Fineract [V] | Backed by `command_log`; before/after diff on the detail. [V] P1 `src/api/fineract/audits.ts`: at most `limit` entries (default 200, max 1000) paged or not; secrets redacted in `commandAsJson` |
| `GET /businessdate`, `POST /businessdate` (`{type: BUSINESS_DATE|COB_DATE, date}`) | Fineract [V] | Ops permission `UPDATE_BUSINESS_DATE`. [V] S10 `src/api/fineract/businessdate.ts`, also `GET /businessdate/{type}`. POST is the UPDATE_BUSINESS_DATE command. Setting BUSINESS_DATE sets COB_DATE to the day before. Neither date moves backwards, and the business date moves at most one day past today (403 domain rules; stricter than Fineract) |
| `GET/PUT /configurations`, `/configurations/{id}`, `/configurations/name/{name}` | Fineract [V] | [V] P3 `src/api/fineract/configurations.ts`: `GET /configurations`, `GET` and `PUT /configurations/{id}` (UPDATE_CONFIGURATION), `GET /configurations/name/{name}` [A version]. Only the settings this service uses are seeded; none can be added or deleted |
| `GET /jobs`, `GET /jobs/{jobId}`, `POST /jobs/{jobId}?command=executeJob`, `GET /jobs/{jobId}/runhistory`, `PUT /jobs/{jobId}` | Fineract [V] | COB and periodic jobs appear here |
| `POST /caches` | Fineract [V] | No-op acknowledgement |
| `POST /tenants` (`{key, name, type, timezone, baseCurrency, coaTemplate, sandbox}`), `GET /tenants`, `GET /tenants/{key}`, `POST /tenants/{key}?command=suspend\|activate\|close`, `POST /tenants/{key}/businessdate` (business-date override, S10) | [Extension] | Platform admin only; Fineract provisions tenants at DB level. [V] S6 `src/api/fineract/tenants.ts`; since S7 a platform client holding the `PLATFORM_ADMIN` scope |
| `GET /actuator/health`, `/actuator/health/liveness`, `/actuator/health/readiness` | Fineract (Spring actuator) [V] | Same path so existing probes work |

## 7. Service-layer responsibilities

- `TenantProvisioner`: creates the schema and role, runs migrations, seeds data.
- `TenantContext`: AsyncLocalStorage holding `{tenantKey, principal, businessDate, cobDate, txn}`.
- `CommandBus.execute`, `CommandRegistry`: each entry is `{type, schema, permission, makerChecker, amountOf?, idempotency:'required'|'optional', deriveKey?, handler}`. [V] S8 `src/platform/commands` (`defineCommand`). Maker-checker is configured per permission in the database (`PUT /permissions`), not on the definition, so no `makerChecker` field is needed (P1). `required` means OAuth2 callers must send `Idempotency-Key` and compat Basic callers get a key derived from `deriveKey(payload)` (D6 §4); `optional` honours a key when sent.
- `IdempotencyStore`, `MakerCheckerService`, `AuditWriter` (hash chain), `BusinessDateService`, `ConfigService`.
- `AuthMiddleware`: JWT verification, compat Basic auth mapping, tenant-header check.

## 8. Dependencies

- Upstream: Postgres, Redis, KMS/secret manager.
- Downstream: every module.

## 9. Integration requirements

- OIDC IdP (configurable).
- The outbox shares the transaction.
- A metrics exporter.

## 10. Authorization & permissions

Seed permissions mirror Fineract codes for the entities in scope: `CLIENT`, `LOAN`, `LOANPRODUCT`, `CHARGE`, `GLACCOUNT`, `JOURNALENTRY`, `GLCLOSURE`, `PROVISIONING`, `OFFICE`, `STAFF`, `PAYMENTTYPE`, `USER`, `ROLE`, `REPORT`, `BUSINESS_DATE`, `MAKERCHECKER`, `CONFIGURATION`, `AUDIT`, `WEBHOOK`. Each has `CREATE_`, `UPDATE_`, `DELETE_`, `READ_`, and domain actions (for example `APPROVE_LOAN`, `DISBURSE_LOAN`, `REPAYMENT_LOAN`, `ADJUST_LOAN`, `WRITEOFF_LOAN`, `UNDOAPPROVAL_LOAN`, `REJECT_LOAN`) and `_CHECKER` variants.

## 11. Transactional & accounting implications

- This module defines the transaction boundary for all modules (one command, one transaction).
- It does not post journals itself.

## 12. Error handling & edge cases

| Case | Behaviour |
|---|---|
| Idempotent replay while the original is still running | The second request waits on an advisory lock `pg_advisory_xact_lock(hash(client,key))` up to 5 s, then replays; if the original is still running it gets 425, Fineract's in-flight status (api-design §2). [V] S8; duplicates reaching the same process share the first request's result in memory instead of each holding a connection |
| Approval after the underlying state changed | Re-validation fails, the command becomes FAILED with the reason, and the maker is notified |
| Business-date advance while COB is still running for the previous date | Rejected (409). Arrives with COB (P2) |
| Tenant suspended | All non-read commands return 403 `validation.msg.domain.rule.violation` with `error.msg.tenant.suspended` [V] S6 |
| Audit write fails | The command fails; audit is never skipped |

## 13. Testing requirements

- **Unit:** permission resolution, hash chain, idempotency hashing (canonical JSON).
- **Property tests:** N concurrent identical requests produce exactly one execution and N identical responses.
- **Integration:** cross-tenant isolation (a token for tenant A gets 404 or 403 on B's ids; a raw SQL attempt on B's schema under A's role fails); maker-checker full cycle; expiry.
- **Security:** JWT tampering, alg confusion, expired tokens, Basic auth only on compat routes.

## 14. Implementation status & gaps

- Status: **partially implemented** (P0).
  - S1–S3: migrations, `Money`, transactions.
  - S6 (2026-12-09): tenancy, covering registry, provisioner, tenant roles, resolution and `/tenants`.
  - S7 (2026-12-09): IAM for service clients.
    - Clients, argon2id secrets with two-secret rotation, 10-minute OAuth2 tokens and compat Basic with IP allow-lists.
    - The permission catalogue and baseline roles (TENANT_ADMIN, AUDITOR, SERVICE_LENDING).
    - `/authentication`, `/userdetails`, and per-route access rules checked by the route-table test.
  - S8 (2026-12-09): the command bus.
    - `defineCommand`, `CommandRegistry` and `CommandBus` with zod validation and permission checks.
    - Idempotency: replays with `x-served-from-cache`, 409 on key reuse, 425 in flight, and derived keys for compat Basic callers.
    - The hash-chained `command_log`: refusals and failures are recorded in their own transaction. Also `entity_audit` and transaction limits.
    - `commandRoute` for Fineract write routes.
    - Maker-checker holding (FR-PLT-06) came with P1, and the outbox hook with S9.
  - S9 (2026-12-09): the outbox. `ctx.emit` writes `outbox_event` in the command transaction, and a dispatcher with SKIP LOCKED and NOTIFY hands events to the `outboxEvent` queue (ADR-006).
  - S10 (2026-12-09): the business date.
    - `business_date`, seeded per tenant timezone, never backwards.
    - `GET/POST /businessdate` and the UPDATE_BUSINESS_DATE command. Manual moves go at most to tomorrow; beyond that a platform administrator uses `POST /tenants/{key}/businessdate` (decided 2026-12-09).
    - The clock rolls each tenant at local midnight through the bus, with one leader elected by advisory lock.
    - `command_log` and `outbox_event` record the business date, so daily limits count per business day and events carry `businessDate`.
  - S11 (2026-12-09): capability boundaries (ADR-011).
    - One schema `t_<key>__<capability>` and one role per capability for each tenant, kernel included, created by the migrator, with optional `db/migrations/capability/<id>/` streams.
    - Command handlers run under their capability's role (`defineCommand({ capability })`, `withCapability`), so reading another capability's table fails with "permission denied".
    - The `boundaries/*` lint rules allow imports across kernel areas and capabilities only through `contract.ts`, and only downwards between layers.
  - S12 (2026-12-09): profiles, observability and CI.
    - `DEPLOYMENT_PROFILE` (`lender`, `treasury`, `bank`) selects the capabilities whose Fineract resources are mounted and the process types that may start (`src/config/profiles.ts`, `src/main.ts`).
    - `channel-api` and `report-worker` skeletons for the bank profile; the kernel's `pending_credit` table.
    - JSON log lines with process and profile; the log-capture test; GitHub Actions CI; one Docker image; compose on PostgreSQL 16.
  - P1 (2026-12-09): maker-checker (FR-PLT-06, BR-PLT-03, BR-PLT-04).
    - A held command is validated, recorded as a PENDING_APPROVAL `command_log` row plus a `maker_checker_request`, and answered 200 with its `commandId` (the audit id); an idempotent retry replays that answer.
    - Thresholds per permission and currency. A command over a transaction limit is held instead of refused when its permission has maker-checker (FR-PLT-11).
    - Approve, reject, withdraw and expiry each write a decision row pointing at the held one, so the hash chain covers them, and emit a `makerchecker.*` outbox event for the maker.
    - Platform principals and explicit `CHECKER_SUPER_USER` holders are not held (security-tenancy §3).
  - P1 (2026-12-10): users, roles and the audit trail.
    - `app_user` (db/migrations/tenant/0010_users.sql) is the built-in user store; users hold roles through `principal_role`. Delete is soft and frees the username. Office and staff are checked through the kernel (`src/platform/iam/organisation-directory.ts`, registered by the Organisation area), because the platform may not import the kernel.
    - Passwords: argon2id, hashed in the API layer before the bus, so `command_log` and the maker-checker inbox only hold `passwordHash`, which `/audits` and `/makercheckers` redact. The salt comes from the Idempotency-Key when one is sent, so retries match. Policy: 12–100 characters with upper, lower, digit and symbol, not containing the username (decided 2026-12-10: stricter than Fineract's 1–50 default). `sendPasswordToEmail` creates the user without a password and the `user.created` event asks for a set-password link; passwords are never emailed (decided 2026-12-10).
    - Roles: CREATE/UPDATE/DELETE/ENABLE/DISABLE/PERMISSIONS_ROLE. A role somebody holds cannot be disabled or deleted (Fineract).
    - Guards [Extension] (decided 2026-12-10): nobody changes the permissions of a role they hold; ALL_FUNCTIONS, ALL_FUNCTIONS_READ and CHECKER_SUPER_USER are granted (to a role or through a role given to a user) only by a holder, so each tenant needs one ALL_FUNCTIONS holder to hand them out; a user cannot change its own roles or delete itself.
    - `/audits` over `command_log` with Fineract's filters, paging and `processingResult` ids, and `entity_audit` diffs on the detail.
  - Still to come:
    - user sign-in (OIDC, MFA, the BR-PLT-08 lockout) once the IdP is chosen;
    - office-scoped data access for users (with sign-in);
    - the tenant admin user seed. (The CoA template landed with the chart of accounts in P3: `coaTemplate` is `veend-lending`, the default, or `none`; see accounting §14.)
- Open: [A] whether COB_DATE should follow the business date (Fineract's adjustment, what S10 does) or advance only when a COB run completes (cob-jobs §6); settle with COB in P2. [A] The IdP choice, the tenant count, and whether any lender requires a dedicated DB (handled by ADR-003's escape hatch).
