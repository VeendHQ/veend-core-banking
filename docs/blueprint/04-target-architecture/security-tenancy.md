# D3.4 Authentication, Authorization and Multi-Tenancy

> [R] throughout. Decisions: [ADR-003](adr/ADR-003-tenancy-model.md), [ADR-005](adr/ADR-005-command-pipeline.md).

## 1. Identity

| Principal type | Mechanism | Used by |
|---|---|---|
| **Service client** | OAuth2 client-credentials. Short-lived JWT (10 min), `aud=fineract-mod`, claims `tenant`, `client_id`, `scopes`. mTLS optional for production | veend-tenant workers and API (one client per tenant, or one platform client with an explicit `tenant` claim limited to an allowlist) |
| **Human user** | OIDC (authorization code + PKCE) against the corporate IdP or the built-in user store. MFA (TOTP) mandatory for checker, finance and admin roles | Back-office UI |
| **Basic (Fineract `/authentication`)** | Username/password mapped to a tenant-scoped service client; allow-listed clients and IPs; argon2 hashes; rate-limited | veend-tenant and Giro as they are today; back-office tools that already use Basic (ADR-012) |

Token validation is a single Express middleware. It sets `req.principal = {tenantKey, actorType, actorId, permissions[]}`. This replaces the framework's unset `req.accountId/appId/developer` (G6).

[V] S7 (2026-12-09) built the service-client rows:
- **Code:** `src/api/fineract/authenticate.ts` and `src/platform/iam/*`.
- **Token endpoint:** `POST /fineract-provider/oauth2/token`. The JWT is HS256, `typ at+jwt`, with `kid` and claims `client_id`, `tenant` and `scope` (platform clients only).
- **Signing key:** `AUTH_TOKEN_SIGNING_KEY` is required in production; key rotation uses `AUTH_TOKEN_PREVIOUS_SIGNING_KEY`.
- **Platform clients** (no tenant) hold scopes, such as PLATFORM_ADMIN for `/tenants`, and never tenant data.
- **Human users** (OIDC, MFA, the BR-PLT-08 lockout) wait for the IdP choice (platform-core §14). [V] P1 (2026-12-10) built the user store behind `/users` (`app_user`, argon2id passwords hashed before the command bus, never in the command log), so users and their roles can be set up and migrated; nothing signs in with them yet. Decided 2026-12-10: passwords are 12–100 characters with upper, lower, digit and symbol, and are never emailed (new users get a set-password link instead).

## 2. Authorization: RBAC with Fineract-style permission codes

- **Permission code** = `ACTION_ENTITY`, matching Fineract (`CREATE_LOAN`, `APPROVE_LOAN`, `DISBURSE_LOAN`, `REPAYMENT_LOAN`, `ADJUST_LOAN` (reversal), `WRITEOFF_LOAN`, `CREATE_JOURNALENTRY`, …). This allows migrated `m_role` and `m_permission` data to map directly.
- **Checker permission** = `<code>_CHECKER` (Fineract convention).
- **Roles** are tenant-scoped bundles of permissions. Users and service clients hold roles.
- **Data scope:** users may be restricted to an office subtree, and queries are filtered by `office.hierarchy LIKE '<path>%'`.
- **No self-escalation** [V] P1, decided 2026-12-10, `src/platform/iam/{roles,users}.ts`: a caller cannot change the permissions of a role it holds; ALL_FUNCTIONS, ALL_FUNCTIONS_READ and CHECKER_SUPER_USER can be granted only by a caller holding them; a user cannot change its own roles or delete itself. A role somebody holds cannot be disabled or deleted (Fineract).
- **Enforcement:** each command and query declares its permission. The command bus checks it before the handler runs, so there is no way to bypass it through an alternate route (MCP included; see ADR-008). [V] S8: `CommandBus.execute` checks it again behind the route rule, and `commandRoute` takes the route's rule from the command's permission.

### Baseline roles

| Role | Key permissions |
|---|---|
| `SERVICE_LENDING` (veend-tenant) | client CRUD, `CREATE/APPROVE/DISBURSE/REJECT/UNDOAPPROVAL_LOAN`, `REPAYMENT_LOAN`, `ADJUST_LOAN` (only within 24 h and below a threshold; above that it goes to maker-checker), `CALCULATE_LOANSCHEDULE`, `READ_*`, `RUN_REPORT_*` |
| `OPS_OFFICER` | Read all, initiate reversals, write-offs and waivers (maker) |
| `OPS_SUPERVISOR` | Checker for the above |
| `FINANCE` | GL accounts, manual JEs (maker), closures, provisioning runs, financial reports |
| `FINANCE_CONTROLLER` | Checker for manual JEs, closures and provisioning |
| `AUDITOR` | Read-only everything, including the audit log |
| `TENANT_ADMIN` | Users, roles, products, charges, config |
| `PLATFORM_ADMIN` | Tenant provisioning (platform schema only; no access to tenant business data by default) |
| `SERVICE_DEPOSITS` (Giro) | Fixed-deposit and savings commands for the Giro tenant; payout settlement; holds |
| `SERVICE_CHANNEL` (bank channels, `channel-api`) | Inbound credits, name enquiry, transfers within limits; no back-office commands |
| `TREASURY_OFFICER` | FD products and rate charts (maker), deployments, premature closures (maker) |
| `RECON_ANALYST` | Reconciliation exceptions; corrective journals linked to an exception (maker) |
| `COB_OPERATOR` | View COB and jobs; retry failed partitions; no data changes |
| `TELLER`, `HEAD_TELLER`, `BRANCH_MANAGER` | Teller sessions and cash; vault movements; branch approvals ([teller-branch-cash](../05-modules/teller-branch-cash.md)) |
| `RECOVERY_OFFICER`, `RECOVERY_SUPERVISOR`, `RECOVERY_AGENCY` | Recovery cases; never balances ([recovery-collections](../05-modules/recovery-collections.md)) |
| `COMPLIANCE_OFFICER` | Classification and provisioning criteria (with finance), return runs and overrides, bureau submissions, AML alerts |
| `HR_PAYROLL` | Payroll (restricted data) |

## 3. Maker-checker

- Configured per permission code in `maker_checker_config(permission_code, enabled, threshold_amount NULL)`, with optional amount thresholds. For example, an `ADJUST_LOAN` reversal needs approval when it is older than 1 day or larger than ₦500,000 [A: business to set].
- A held command is stored in `command_log` as `status = PENDING_APPROVAL`, together with the full validated payload and `maker_id`.
- **The checker must differ from the maker** (enforced). Approval re-validates against the **current** state, because state may have changed since submission, and then executes.
- Pending commands expire after a configurable TTL (default 72 h).
- Service clients can be given `checker superuser` only for specific automated commands. This mirrors Fineract's `isCheckerSuperUser` ([V] `PortfolioCommandSourceWritePlatformServiceImpl.java:80`).
- [V] P1 (2026-12-09), `src/platform/maker-checker`, `CommandBus.approve`, `/permissions`, `/makercheckers`:
  - `maker_checker_config` gained `threshold_currency`. Amounts up to the threshold in that currency run at once; larger amounts, other currencies and commands without an amount are held.
  - The held row is immutable, like every `command_log` row. Its decision (SUCCEEDED or FAILED on approval, REJECTED on rejection or withdrawal, EXPIRED) is a new row with `held_command_id`, `maker_id` and `checker_id`. `maker_checker_request` holds the inbox state, can be decided only once, and cannot be deleted by the tenant role.
  - Approval runs as the maker with the maker's **current** permissions and skips transaction limits (the checker approved the amount). A command over a limit is held rather than refused when its permission has maker-checker.
  - Exempt from holding: platform principals (the clock, a platform administrator's override) and principals granted `CHECKER_SUPER_USER` explicitly. `ALL_FUNCTIONS` alone does not exempt, so an administrator cannot skip four-eyes by accident [A: Fineract may treat ALL_FUNCTIONS as checker super user here].
  - The inbox shows only entries the caller may check. Office-hierarchy filtering arrives with offices.

## 4. Multi-tenancy

| Aspect | Design |
|---|---|
| Model | **Schema per tenant** in one Postgres cluster (ADR-003). The `platform.tenant` registry holds `key`, `schema`, `status`, `timezone`, `base_currency`, `config` |
| Resolution | From the authenticated principal's `tenant` claim **only**. The compat header `Fineract-Platform-TenantId` (or Fineract's `tenantIdentifier` query parameter) must equal it, otherwise `403`. An unknown, provisioning or closed tenant is `401 error.msg.invalid.tenant.identifier`; a suspended one serves reads only. [V] S6 `src/api/fineract/tenant-resolver.ts` |
| Isolation | `SET LOCAL search_path` per transaction. The app DB role has no `USAGE` on other schemas in a tenant transaction. Implemented by switching the role: `SET LOCAL ROLE <prefix>t_<key>`. The tenant role has DML on its own schema only, owns nothing (no DDL), and cannot read the platform schema or its migration history (ADR-003 amendment 2026-12-09). Defence in depth: `test/platform/tenancy/isolation.test.ts` asserts cross-tenant reads fail. Inside a tenant (S11, ADR-011), each capability has its own schema `t_<key>__<capability>` and role, with access to its own schema and the kernel's only. Command handlers run under it, and `test/platform/capabilities/boundaries.test.ts` asserts cross-capability reads fail |
| Provisioning | `POST /tenants` [Extension] (PLATFORM_ADMIN; `npm run tenant -- provision` for operators) creates the schema, role, migrations, seed CoA template, default roles and admin user. Idempotent; a crashed run resumes. [V] S6 builds schema, role and migrations; the seeds arrive with their slices. This replaces the external tenant-creator service ([V] `veend-tenant` `jobs.createTenant`) |
| Per-tenant config | Timezone (business date roll), currency, rounding, COB schedule, webhook endpoints, maker-checker rules |
| Cross-tenant operations | Prohibited in normal commands. On-lending and participation is a **platform-level inter-tenant service** that runs two tenant transactions coordinated by a saga with compensations, recorded in `platform.inter_tenant_transfer`. See [future/investor](../05-modules/future/investor.md) |
| Non-production | Each tenant has a sandbox tenant (`<key>_sbx`). This removes the shared `veendhqautolending` pattern ([V] DS-04) |
| Tenant types (ADR-010) | `LENDER` (Veend lending tenants: lending + GL), `TREASURY` (Giro: fixed deposits, wallet mirror), `BANK` (licensed MFB: all modules incl. CASA, teller, NIBSS, cards, payroll, shareholders, regulatory returns). `platform.tenant.type` gates module routes and COB steps. BANK tenants also need: branch-scoped users, transaction limits per KYC tier, PCI-DSS segmentation for card endpoints, and NIBSS connectivity per tenant |
| Treasury tenant | Giro's Fineract tenant (`config.CBATenantId`; [V] D1.4 §1) becomes a dedicated `giro` (treasury) tenant. It holds investor clients and fixed deposits, and records deployments to lender tenants through the inter-tenant service. Service client role: `SERVICE_TREASURY` |
| Noisy neighbour | Rate limit per tenant; COB partitions per tenant run at bounded concurrency |

## 5. Security controls (summary)

| Control | Implementation |
|---|---|
| Transport | TLS 1.2+ everywhere, HSTS. No `rejectUnauthorized:false` in clients |
| Secrets | From a secret manager or env injection. **Boot fails if a required secret is missing.** No default credentials (fixes DS-02) |
| Input validation | zod schemas on every route (body, query, params). Unknown fields are ignored and logged, as Fineract does (ADR-012); known-bad payloads (DF-08) are rejected |
| Output | No stack traces. Errors in Fineract's `ApiGlobalErrorResponse` shape (ADR-012), with `X-Request-Id` echoed |
| Logging | Pino/winston redaction of `authorization`, `cookie`, `password`, `bvn`, `nin`, `accountNumber` (fixes DS-01) |
| PII | BVN and NIN encrypted (AES-256-GCM, KMS-wrapped data key) plus HMAC hash for lookup. Phone and email in clear (needed for search) but excluded from logs <br>**Built (P1, 2026-12-10)**, `src/platform/pii`: per-tenant keys derived by HKDF from `PII_MASTER_KEY` (required in production) until the KMS is chosen [A]; sealed in the API layer, so the command log, maker-checker inbox, idempotency store, audit and events hold only ciphertext and the hash; clear values only for `READ_CLIENT_PII` (or `ALL_FUNCTIONS`), each disclosure logged without the value; `PII_PREVIOUS_MASTER_KEY` for rotation. A test asserts no BVN or NIN in any of those tables or the log output. The `query` parameter (phone search) is redacted from logs |
| Webhooks | HMAC-SHA256 signature (`X-FM-Signature: t=<ts>,v1=<hex>`), 5 min timestamp tolerance, per-subscription secret rotation |
| Admin surfaces | Bull Board and MCP are disabled in production, or exposed only behind VPN with `PLATFORM_ADMIN` (ADR-008) |
| Dependency hygiene | `npm audit` in CI, Renovate, SBOM (CycloneDX) per build. [V] S12: CycloneDX SBOM and a Trivy scan of the image (fixable HIGH/CRITICAL fail the build) in `.github/workflows/ci.yml`; Trivy covers the npm dependencies in the image. Renovate not set up yet |
| Pen-test | Before the first production tenant cut-over (gate G-SEC in the roadmap) |

## 6. G0 security review (2026-12-09)

Scope: everything on `feat/p0-foundations` that authenticates, authorises or isolates. That is OAuth2 client credentials, compat Basic with IP allow-lists, token signing and rotation, `/authentication`, `/userdetails`, route access rules, tenant resolution, tenant and capability DB roles, the `TxHandle` role guard, command-bus idempotency and the audit chain, log redaction, MCP, and the S12 entry points (channel-api, report-worker, Dockerfile, compose, CI).

**Holds up.**
- Tokens: HS256 only, verified by `kid`, with issuer, audience, `typ` and expiry checked. A deactivated or re-tenanted client's tokens stop within 30 s.
- Secrets: argon2id. Unknown clients cost the same as known ones (dummy hash).
- Tenancy: the tenant comes from the credential only, and a mismatched tenant header gets 403. Suspended tenants are read-only. Every tenant transaction runs under the tenant's DB role, and capability handlers under their capability's role.
- Routes: every route has an access rule, checked for 401 and 403 by the route-table test.
- SQL: values always go in as bind parameters. The only interpolated identifiers are constants or `quoteIdent` of validated names.
- Logs: redacted before any transport (log-capture test).
- MCP: platform-admin token only, and no financial tables exposed.

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | `TRUST_PROXY=yes` made Express trust every `X-Forwarded-For` hop, so a caller chose `req.ip`. With a leaked compat Basic credential (R-SEC-01) anyone could claim an allow-listed address and pass the IP allow-list, and evade the per-IP rate limit | High (behind a load balancer) | **Fixed.** `src/config/trust-proxy.ts`: `yes` is one hop; hop counts or proxy CIDRs otherwise; never "all". Test: `test/platform/config/trust-proxy.test.ts` |
| 2 | `NODE_ENV` defaults to `development`. A deployment that forgets it fails open: MCP on with anonymous access, an ephemeral token key | Medium (misconfiguration) | **Fixed.** `src/config/boot.ts`: compiled code (`dist/`) refuses to start without an explicit `NODE_ENV`; `npm run dev` from a checkout keeps the default. Test: `test/platform/config/boot.test.ts` |
| 3 | Unauthenticated callers can make the server run argon2id (19 MiB) per attempt, and the general rate limiter fails open when Redis is slow | Medium (availability) | **Fixed.** `src/platform/iam/throttle.ts` guards every secret check (`/oauth2/token`, compat Basic, `POST /authentication`): a per-IP failure budget kept in Redis (`AUTH_FAILURE_LIMIT` per `AUTH_FAILURE_WINDOW_MS`, default 20 per 5 min), checked before hashing; at most `AUTH_MAX_CONCURRENT_VERIFICATIONS` hashes at once per process (default 16); 429 with `Retry-After` when over either, and also when Redis errors or takes over 1 s (fail closed). Callers whose secret was verified in the last minute and bearer tokens skip it. Test: `test/platform/iam/throttle.test.ts` |
| 4 | Capability code can call `withCapability` itself and switch to another capability's role | Low (the boundary targets mistakes) | **Fixed.** Lint rule `boundaries/capability-switch` (`eslint-rules/boundaries.js`) rejects any import, re-export or member access of `withCapability` outside `src/platform` and `src/kernel`. Test: `test/platform/lint/boundaries.test.ts` |
| 5 | A verified client secret is cached for 60 s per process, so a secret removed by rotation still works for up to 60 s | Low | Accepted: rotation keeps both secrets valid by design; deactivation is checked on every request |
| 6 | The role guard on `TxHandle` is a pattern match, not a parser | Low | Accepted, documented (ADR-003 amendment): it stops mistakes; all SQL uses bind parameters |

Not reviewed here: human users, OIDC and MFA (not built), webhooks (P5), PII encryption (P1 clients) and maker-checker (P1). The pen test stays at gate G-SEC.

