# ADR-005: Typed command bus with idempotency, maker-checker and audit

- Status: **Accepted** (2026-12-09, implemented in P0 slice S8: `src/platform/commands`)

## Context

- Fineract routes every write through `CommandWrapperBuilder` → `PortfolioCommandSourceWritePlatformServiceImpl` (maker-checker at `:80`) → `@CommandType` handlers. Each command is stored in `m_portfolio_command_source` ([V]).
- The newer `fineract-command` module moves to typed commands with hooks and a store ([V] D1.1).
- veend-tenant has no server-side idempotency guarantee, and its retries double-post ([V] DF-02).

## Decision

- **A single `CommandBus`.** Each command type declares:
  - a zod schema
  - its permission code
  - whether it is maker-checker eligible, plus an optional amount extractor for thresholds
  - its idempotency scope
  - a handler
- **Pipeline:** validate → idempotency lookup → authorize → (hold for approval) → transaction { lock, handle, post, outbox, audit, store response } → commit. See [processing §1](../processing.md#1-command-pipeline).
- **Idempotency** is keyed by `(tenant, principal.clientId, Idempotency-Key)` with a request-hash check. A failed command stores nothing, so retry is allowed.
- **Audit** is a `command_log` row per command (including rejected and failed ones, written in a separate autonomous transaction on failure) with a hash chain.
- **No bypass.** Repositories for financial tables are only exported to handlers (enforced by lint import boundaries). MCP and admin tools must call the bus.

## Consequences

- There is a little boilerplate per command, which is acceptable.
- Every write is replayable for audit and debugging from `command_log.payload_canonical`.

## Implementation notes (S8, 2026-12-09)

- **Order.** Authorisation runs before the idempotency lookup, so a caller whose permission was withdrawn gets 403, not a stored response. The rest follows the pipeline above. Maker-checker holding comes in P1 and the outbox in S9.
- **One write per command.** `command_log` rows are written once, at their final status. Successes are written in the command's transaction. REJECTED (permission, transaction limits) and FAILED (validation, handler errors) rows are written in a transaction of their own after the rollback. The tenant role may insert and read the log, never change it. `PENDING_APPROVAL` and `RUNNING` stay in the status list for maker-checker (P1). Its design must keep the log append-only, for example by recording an approval's outcome as a new row that refers to the pending one.
- **Hash chain.** Appending locks a one-row chain head until commit, so chain order is commit order and per-tenant command commits are serialised for that last step. `verifyCommandChain(tenant)` recomputes the chain.
- **Idempotent duplicates.**
  - Within a process, duplicates share the first request's result in memory.
  - Across processes, a transaction-scoped advisory lock on the key does the same job.
  - Both wait up to 5 s, then answer 425, Fineract's in-flight status.
  - Replays return the stored bytes with `x-served-from-cache: true`.
- **Derived keys.** On `required` commands, compat Basic callers without a key get one derived from the command's `deriveKey` fields. It lasts 24 hours (D6 §4). OAuth2 callers must send the key.

## Implementation notes (P3, 2026-12-11): enclosing transactions

- `CommandBus.enclose(tenantKey, fn)` serves Fineract's `POST /batches?enclosingTransaction=true` (composite booking, FR-LN-07): every command executed inside `fn` joins one tenant transaction, so they commit or roll back together. This is the one exception to one command = one transaction, and each command still gets its own `command_log` row, audit and events.
- The batch executor (`src/api/fineract/batches.ts`) serves each item with its normal route, outside the enclosing transaction (`outsideTx`), so input checks and reference-data reads behave as in a single call; only the command re-enters the transaction. Reads therefore see committed data only, which is why GET items are refused in an enclosing batch.
- A refusal inside an enclosing transaction is recorded after the rollback, in its own transaction, as for a single command.
- An enclosing batch holds one connection while its items' reads take others, so a process runs at most half its pool's worth at once and answers 503 beyond that.

## Implementation notes (P3, 2026-12-11): settings in the command context

A handler that names a capability runs under that capability's role, which cannot read the tenant's
`configuration` table. A command that needs a tenant setting names it on its definition
(`settings: ['route-repayments-to-recovery']`); the bus reads those rows under the tenant role, before
switching role, and hands them to the handler as `ctx.settings`. `requiresChecker` hooks still read settings
themselves, because they run under the tenant role.
