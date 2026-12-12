# ADR-002: PostgreSQL, decimal money, Sequelize with umzug migrations

- Status: **Accepted** (decided per [engineering hand-off §7](../../11-handoff/engineering-handoff.md#7-decisions-you-can-rely-on-and-open-items-that-block-you); implementation started 2026-12-08: S1 Postgres + migrations in `src/platform/db`)

## Context

- The framework supports MySQL, Postgres, SQLite and MSSQL through Sequelize 6, with `.sync()` and no migrations, no DECIMAL and no transactions ([V] D1.3 G1–G4).
- Fineract supports MariaDB, MySQL and Postgres ([V]).
- A CBA needs exact arithmetic, ACID transactions with row locks, deferred constraints (balanced journals), JSONB, and schemas for tenancy.

## Decision

1. **PostgreSQL 16** is the only supported database. We need deferrable constraint triggers, `SKIP LOCKED`, schemas and roles per tenant, JSONB, and `NUMERIC`.
2. **Money** is stored as `NUMERIC(19,6)` and handled in code as `decimal.js`. Sequelize is configured so that DECIMAL returns strings (`dialectOptions: { decimalNumbers: false }` for pg is the default string behaviour). Repositories convert to `Decimal`, and ESLint bans `number` arithmetic on money types.
3. **ORM:** keep **Sequelize 6** to stay within the framework idiom, but:
   - use **umzug** for SQL-file migrations (platform and tenant runners); format and rules in [`db/migrations/README.md`](../../../../db/migrations/README.md);
   - use **managed transactions** with an AsyncLocalStorage namespace (no `cls-hooked` dependency; [V] `src/platform/tx/cls.ts`), so all queries in a command join the transaction automatically;
   - use `lock: Transaction.LOCK.UPDATE` and raw SQL for hot paths (posting, COB selection);
   - remove `.sync()` from all models (enforced by a lint rule).
4. Alternative considered: **Kysely** (typed SQL builder). It is better for complex SQL, but adds a second data-access idiom. It is revisit-able for the reporting module only.

## Consequences

- MySQL and MSSQL support from the template is dropped for Fineract-Mod.
- The test harness needs Testcontainers Postgres (the framework CI uses MySQL; [V] `.github/workflows/ci.yml`).
- Migration from LendLot (MariaDB/MySQL [A]) needs type mapping, e.g. `DECIMAL(19,6)` → `NUMERIC(19,6)` is lossless.

## Implementation notes (P4 performance run, 2026-12-12)

- Transactions still open and commit through Sequelize, but `TxHandle` statements go straight to the transaction's node-postgres connection whenever Sequelize would send them unchanged (no `$$`, no NUL in string values). Sequelize's per-query work, a stack capture included, was a fifth of a close-of-business worker's CPU. Errors stay node-postgres errors; `sqlStateOf` and `constraintOf` read both kinds.
- A transaction's role, `search_path`, isolation level and timeouts go in one round trip; a capability switch is one round trip.
- `QueryOptions.reuse` lets a transaction reuse an identical earlier read (same SQL, values and role) until it writes or locks anything; the loan, account, balance and instalment reads use it.
- `DB_PREPARED_STATEMENTS=true` (off by default, for PgBouncer before 1.21) prepares each statement once per connection: about 25% more close-of-business throughput.
