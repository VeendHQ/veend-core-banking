/**
 * Transaction failures that callers handle by class, not by parsing driver messages.
 *
 * `httpStatus` is what the API layer returns (processing §1 R4: a lock timeout is a retryable 409).
 * The Fineract error body (`ApiGlobalErrorResponse`) is built from these by `src/api/fineract/error-handler.ts`:
 * TxConflictError → 409 `error.msg.platform.service.unknown.conflict`, TxTimeoutError → 503
 * `error.msg.platform.service.unavailable`.
 */

export type TxConflictReason = 'LOCK_TIMEOUT' | 'DEADLOCK' | 'SERIALIZATION_FAILURE';

/** Another transaction holds what this one needs. Safe to retry the whole command. */
export class TxConflictError extends Error {
  readonly httpStatus = 409;
  readonly retryable = true;
  constructor(
    readonly reason: TxConflictReason,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'TxConflictError';
  }
}

/**
 * A statement ran past the transaction's statement_timeout (processing §1 R5).
 * Mapped to Fineract's `serviceUnavailable` (503, retryable). [A] Which status Fineract returns for a
 * statement timeout depends on its database and driver; confirm against the pinned version (D12).
 */
export class TxTimeoutError extends Error {
  readonly httpStatus = 503;
  readonly retryable = true;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TxTimeoutError';
  }
}

/** Misuse of the transaction API (for example joining a transaction of another tenant). A bug, not retryable. */
export class TxUsageError extends Error {
  readonly httpStatus = 500;
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = 'TxUsageError';
  }
}

// PostgreSQL SQLSTATE codes (Appendix A of the PostgreSQL manual).
const LOCK_NOT_AVAILABLE = '55P03';
const DEADLOCK_DETECTED = '40P01';
const SERIALIZATION_FAILURE = '40001';
const QUERY_CANCELED = '57014';

/** SQLSTATE from a node-postgres error or a Sequelize error wrapping one. */
export function sqlStateOf(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { code?: unknown; original?: { code?: unknown }; parent?: { code?: unknown } };
  for (const code of [e.original?.code, e.parent?.code, e.code]) {
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}

const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';
const CHECK_VIOLATION = '23514';

/** The constraint a node-postgres error (or a Sequelize error wrapping one) names, if any. */
export function constraintOf(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { constraint?: unknown; original?: { constraint?: unknown }; parent?: { constraint?: unknown } };
  for (const name of [e.original?.constraint, e.parent?.constraint, e.constraint]) {
    if (typeof name === 'string' && name !== '') return name;
  }
  return undefined;
}

/** The unique constraint `err` violates, or undefined when it is not a unique violation. */
export function uniqueViolation(err: unknown): string | undefined {
  return sqlStateOf(err) === UNIQUE_VIOLATION ? (constraintOf(err) ?? '') : undefined;
}

/** The foreign key `err` violates, or undefined when it is not a foreign-key violation. */
export function foreignKeyViolation(err: unknown): string | undefined {
  return sqlStateOf(err) === FOREIGN_KEY_VIOLATION ? (constraintOf(err) ?? '') : undefined;
}

/** The check constraint `err` violates (a CHECK, or a trigger raising check_violation with CONSTRAINT), or undefined. */
export function checkViolation(err: unknown): string | undefined {
  return sqlStateOf(err) === CHECK_VIOLATION ? (constraintOf(err) ?? '') : undefined;
}

/** Translate driver errors into the classes above; anything else is returned unchanged. */
export function translateDbError(err: unknown): unknown {
  switch (sqlStateOf(err)) {
    case LOCK_NOT_AVAILABLE:
      return new TxConflictError('LOCK_TIMEOUT', 'Timed out waiting for a row lock held by another transaction', {
        cause: err
      });
    case DEADLOCK_DETECTED:
      return new TxConflictError('DEADLOCK', 'Deadlock detected; the transaction was rolled back', { cause: err });
    case SERIALIZATION_FAILURE:
      return new TxConflictError('SERIALIZATION_FAILURE', 'Concurrent update; the transaction was rolled back', {
        cause: err
      });
    case QUERY_CANCELED:
      return new TxTimeoutError('A statement exceeded the transaction statement timeout', { cause: err });
    default:
      return err;
  }
}
