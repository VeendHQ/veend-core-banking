# ADR-008: Harden the fineract-mod framework for financial workloads

- Status: **Accepted** (decided per [engineering hand-off §7](../../11-handoff/engineering-handoff.md#7-decisions-you-can-rely-on-and-open-items-that-block-you)). Implemented: G1, G13 (Mongo optional; moving Trash, RequestLogs and Clock to Postgres is still open), G14 (S1); G3, G4 (S3); G7, G8, G10, G11, G12, G15 (S4), all 2026-12-08. Open: G2 lint is done (S2) but money columns arrive with the modules; G5 and G9 land with the command bus (S8); G6 with tenancy and IAM (S6, S7)

## Context

[V] D1.3 lists gaps G1–G15 in the framework (no migrations, no decimal, no transactions or locking, no auth, unsafe bulk endpoints, unauthenticated MCP CRUD, stale caching, mandatory Mongo, and others).

## Decision

| Gap | Change |
|---|---|
| G1 | umzug migrations; ban `.sync()` |
| G2 | `NUMERIC` + decimal.js; lint rule against money as `number` |
| G3/G4 | AsyncLocalStorage-scoped managed transactions; `FOR UPDATE` helpers; lock and statement timeouts |
| G5 | Idempotency middleware and store (ADR-005) |
| G6 | IAM middleware: OAuth2/OIDC, RBAC, tenant resolution |
| G7 | Financial modules do **not** use generated CRUD controllers. The generator stays available for non-financial data, with bulk PUT/DELETE removed from the templates. [V] S4, amended 2026-12-08 (see below): MongoDB and API-backed services only; `--sql` is refused |
| G8 | MCP disabled in production by default. When enabled: authenticated, admin tenants only. Any tool that writes banking data must call the `CommandBus`. [V] every `/mcp` route needs a platform administrator's OAuth2 access token (amendment 2026-12-09 "MCP on platform-admin tokens", which replaced S4's shared `MCP_AUTH_TOKEN`). Amended 2026-12-09 (see below): write tools exist for generated services only |
| G9 | Synchronous `command_log` audit; request logs stay asynchronous (non-authoritative). [V] 2026-12-09 (N11): request logs keep no body on the Fineract API and a redacted body elsewhere, with sensitive query values redacted; info-level logs carry no bodies; every log entry passes the redactor in `src/platform/logging/redact.ts`; tested by `test/hardening/n11-log-redaction.test.ts` |
| G10 | GET cache disabled for `/v1` and compat routes (`Cache-Control: no-store`) |
| G11 | Remove the x-tag "encryption" path from the Fineract-Mod routes; TLS + OAuth2 instead |
| G12 | Remove the `searchIndex` PII tagging; use explicit indexed search columns. [V] S4: the `searchIndex` queue, worker and job are deleted; generated models have no `tags` field and search through a text index on fields named in the model |
| G13 | Make Mongo optional; move Trash, RequestLogs and Clock to Postgres |
| G14 | Configurable pool size; read-replica connection for reports |
| G15 | Fix the route-version loader to pick the max version, not a contiguous count |

## Consequences

- These changes affect the shared template. [R] Do them in fineract-mod only, and offer them upstream as optional features. Do not change veend-tenant.
- P0 roadmap items map 1:1 to these rows.

## Amendment 2026-12-08: generator kept for MongoDB and API services

- Decided by the product owner on 2026-12-08. It narrows the G7 sentence "the generator stays available for non-financial reference data": the generator stays, for MongoDB and API-backed services only.
- **Why:** the generator came with the upstream boilerplate and is still useful for non-financial side services. Its SQL mode is not: it relies on `Model.sync()` (banned by G1) and creates tables outside the tenant schemas (ADR-003). Banking resources are still written by hand as Fineract routes over the command bus (ADR-005, ADR-012), following the recipes in the [engineering hand-off §5](../../11-handoff/engineering-handoff.md#5-recipes).
- **Change:**
  - `npm run generate` and the gulp `service` task make MongoDB services (default) or API-backed services (`--baseurl`, `--endpoint`).
  - `--sql` stops with an error that points to `db/migrations`, and writes no files. The `*_sql*.tmpl` files stay in `template/` as they came with the boilerplate, but nothing renders them.
  - Injection: list filters (`?field=value` or a JSON `search` object) go through `toSafeFilter` (`src/services/query/filter.ts`); a query operator, nested object or array gets 400, so a caller cannot run `$ne`, `$regex`, `$where` and the like.
  - G7: generated routes have no `PUT /<service>` or `DELETE /<service>` by query; records are updated (`PATCH /<service>/:id`) and deleted (`DELETE /<service>/:id`) one at a time, and deletes still go to Trash. Generated controllers have no `update` or `delete` handler.
  - G12: generated models have no `tags` field and no `searchIndex` hook. `Model.search` uses a text index over fields named in the model (placeholders `name`, `someOtherStringData`), and the template says never to index personal data. The update hook only stamps `updatedAt`, now also on `findOneAndUpdate`.
  - The generated tests check the hardened behaviour: bulk PUT and DELETE return 404, the controller has no bulk handlers, records carry no `tags`, list filters with query operators get 400, and MCP lists and runs the service's write tools (G8, amendment 2026-12-09).
- **Limits:** generated routes are plain framework routes: not under `/fineract-provider`, not behind IAM (S7) and not on the command bus (N3). They must not hold money, client or account data.
- **Regression test:** `test/hardening/g7-g12-generator.test.ts`.

## Amendment 2026-12-09: MCP write tools for generated services

- Decided by the product owner on 2026-12-09. It replaces "read-only resources" in G8 for services made by the generator; everything else in G8 stands.
- **Change:** `src/mcp/servers/models/tools.ts` is restored. It registers `create_<model>`, `create_many_<model>`, `update_<model>` and `delete_<model>` for:
  - models that set `_mcpWritable = true`, which the generator's model templates do and hand-written models do not;
  - never `RequestLogs` or `Trash`, marked or not, so MCP cannot alter the request log or the deleted-record store. Since 2026-12-09 these two models are not MCP resources either (`src/mcp/policy.ts`): the request log holds IP addresses and redacted bodies, and Trash holds copies of deleted records (N11).
- **Safeguards:**
  - Field names that are, or contain, MongoDB operators (`$set`, `$where`, ...) are refused, and so is `_id`.
  - `create_many` takes at most 100 items.
  - `update` and `delete` act on one record by id.
  - `delete` backs the record up to Trash first and deletes nothing if the backup fails.
  - API-backed models return errors as tool errors instead of hanging.
  - MCP still needs the bearer token and stays off in production without one.
  - `/mcp/config` and `/mcp/info` list exactly the registered tools.
  - When no generated model exists, the server does not advertise the tools capability.
- **Limits:** generated services must not hold banking or personal data; banking writes go through the `CommandBus` (ADR-005).
- **Regression tests:** `test/hardening/g8-mcp.test.ts`; each generated service's `test/mcp/<service>.test.ts`.

## Amendment 2026-12-09: MCP on platform-admin tokens

[V] `src/mcp/auth.ts`, `test/hardening/g8-mcp.test.ts`.

- **Credential:** every `/mcp` route needs `Authorization: Bearer <access token>` of a platform client holding the `PLATFORM_ADMIN` scope. That is the same token `/tenants` takes (S7, BR-PLT-07). Tenant clients get 403; missing or invalid tokens get 401.
- **Shared token removed:** S4's interim `MCP_AUTH_TOKEN` is gone, so there is no shared secret to leak or rotate by hand.
- **Calls without a token** are allowed only when `NODE_ENV` is `development` or `test`. Before, any non-production environment was open, staging included.
- **Enablement:** MCP runs when `ENABLE_MCP` is set, and by default in development. Production still needs it explicitly. It no longer depends on a token setting, because the token signing key is itself required in production.
- **Cost:** tokens last 10 minutes, so an MCP client outside local development must fetch a fresh token per session.

