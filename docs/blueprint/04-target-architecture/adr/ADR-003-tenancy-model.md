# ADR-003: Schema-per-tenant on a shared PostgreSQL cluster

- Status: **Accepted** (2026-12-09, implemented in P0 slice S6; see the amendment below)

## Context

- Fineract uses **DB per tenant** with routing data sources ([V] `RoutingDataSource`, `JdbcTenantDetailsService`).
- veend-tenant maps one lender to one Fineract tenant ([V] `Accesstokens.config.lendlotTenantId`) and one Mongo database.
- Lenders are regulated institutions and expect data segregation. Per-tenant export and restore is a plausible contractual requirement [A].
- On-lending creates real cross-tenant financial relationships ([V] F5).

## Options

| Option | Isolation | Ops cost | Cross-tenant | Migration effort |
|---|---|---|---|---|
| DB per tenant (Fineract) | Strongest | High: N pools, N backups | Hard | N runs |
| **Schema per tenant** | Strong (schema + role) | Medium: one cluster, one pool, N schemas | Explicit platform service | N runs (parallel) |
| Shared tables + `tenant_id` + RLS | Policy-based | Lowest | Easy (too easy) | 1 run |

## Decision

**Schema per tenant**, with a `platform` schema for the registry and inter-tenant records:
- Each tenant has a dedicated DB role. Transactions run `SET LOCAL ROLE tenant_x; SET LOCAL search_path = t_x, platform`. Roles are cluster-wide while schemas are per database, so the role name carries a deployment prefix: `<DB_ROLE_PREFIX>t_<key>`, default `fm_t_<key>` ([V] `src/platform/tenancy/tenant-key.ts`).
- Tenant resolution comes only from the authenticated principal.
- Cross-tenant flows (on-lending, participation) use a platform saga service. They never use cross-schema joins inside business commands.
- Escape hatch: a very large tenant can be moved to its own cluster by changing its registry DSN. The schema layout is identical.

## Consequences

- The migration runner must handle about 50–200 schemas [A tenant count] in parallel with per-tenant version tracking.
- Cross-tenant platform reporting (Veend-level BI) uses the read replica and `UNION ALL` views generated per tenant, or ETL to a warehouse.
- Connection pooling: one pool, with role and path switched per transaction. PgBouncer must run in **transaction** mode, and `SET LOCAL` is compatible with that.

## Amendment 2026-12-09 (S6, as built)

[V] `src/platform/tenancy/*`, `src/platform/db/migrator.ts`, `src/api/fineract/tenant-resolver.ts`, `test/platform/tenancy/isolation.test.ts`.

- **Registry**: `platform.tenant` (key, schema, name, type, status, timezone, base currency, sandbox_of, config). The key and schema are immutable (BR-PLT-01): a check ties `schema` to `'t_' || key` and a trigger refuses changing either. No DSN column yet: the escape hatch adds one when a tenant first needs its own cluster.
- **Who owns what**: the migration role (the app's login) owns every schema and table. The tenant role owns nothing. It has `USAGE` on its own schema and `SELECT, INSERT, UPDATE, DELETE` on its tables and sequences, granted once and then by default privileges. So tenant code cannot change DDL, and a migration can narrow a privilege for good, for example making a table append-only with `REVOKE UPDATE, DELETE ... FROM %I` and `current_setting('fineract_mod.tenant_role')`. This is stricter than "each tenant role owning its schema" in security-tenancy §4.
- **What the tenant role cannot reach**: other tenants' schemas, the `platform` schema (the registry included), and its own `schema_migrations`.
- **Limit**: PostgreSQL checks `SET ROLE` against the *session* user, so SQL inside a tenant transaction could switch to another role. The role switch therefore stops mistakes (a wrong schema name, a missing filter), not hostile SQL. Two rules cover the rest:
  - `TxHandle` refuses `SET ROLE`, `RESET ROLE`/`ALL`, `SET SESSION AUTHORIZATION` and `set_config('role', ...)`;
  - values only ever go in as bind parameters.
- **Who creates the roles**: the migrator creates the role on every tenant run. So `DB_ASSUME_TENANT_ROLE` now defaults to on. The app's login needs `CREATEROLE`. On PostgreSQL 16+ the migrator grants itself `SET` on each tenant role (`INHERIT FALSE`).
- **Resolution**: the tenant comes from the principal (`req.principal.tenantKey`).
  - A `Fineract-Platform-TenantId` header (or `?tenantIdentifier=`) that does not match → 403 `error.msg.not.authorized`.
  - No principal → 401.
  - Unknown, PROVISIONING or CLOSED tenant → 401 `error.msg.invalid.tenant.identifier`, as Fineract does for an unknown tenant.
  - SUSPENDED tenant: reads only; writes → 403 `error.msg.tenant.suspended`.

