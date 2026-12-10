/**
 * Errors the command bus raises. They carry no HTTP detail: the Fineract API layer maps each to its
 * Fineract error (src/api/fineract/error-handler.ts), so the platform layer never imports the API layer.
 */

import type { ZodError } from 'zod';
import type { Money } from '../money/index.js';
import { TxConflictError, TxTimeoutError } from '../tx/errors.js';

export abstract class CommandError extends Error {
  /** A stable code, recorded in `command_log.error`. */
  abstract readonly code: string;
}

/** A programming error: no command of this type is registered, or a definition is invalid. */
export class CommandDefinitionError extends Error {
  readonly name = 'CommandDefinitionError';
}

/** The principal does not hold the command's permission (Fineract 403 `error.msg.not.authorized`). */
export class CommandNotPermittedError extends CommandError {
  readonly name = 'CommandNotPermittedError';
  readonly code = 'error.msg.not.authorized';
  constructor(readonly permission: string) {
    super(`User has no authority to: ${permission}`);
  }
}

/** The input does not match the command's schema (Fineract 400). */
export class CommandValidationError extends CommandError {
  readonly name = 'CommandValidationError';
  readonly code = 'validation.msg.validation.errors.exist';
  constructor(
    /** The Fineract resource the parameter errors name, e.g. `client`. */
    readonly resource: string,
    readonly zodError: ZodError
  ) {
    super('Validation errors exist.');
  }
}

/** The command needs an `Idempotency-Key` and none was sent (ours, api-design §2). */
export class IdempotencyKeyRequiredError extends CommandError {
  readonly name = 'IdempotencyKeyRequiredError';
  readonly code = 'error.msg.idempotency.key.required';
  constructor() {
    super('An Idempotency-Key header is required for this command.');
  }
}

/** The key is empty, too long, or uses characters outside printable ASCII. */
export class IdempotencyKeyInvalidError extends CommandError {
  readonly name = 'IdempotencyKeyInvalidError';
  readonly code = 'error.msg.idempotency.key.invalid';
  constructor() {
    super('The Idempotency-Key header must be 1 to 200 printable ASCII characters.');
  }
}

/** The key was used before with a different request (409, BR-PLT-02). */
export class IdempotencyKeyReusedError extends CommandError {
  readonly name = 'IdempotencyKeyReusedError';
  readonly code = 'error.msg.idempotency.key.reused';
  constructor() {
    super('This Idempotency-Key was already used for a different request.');
  }
}

/** The first request with this key is still running after the wait (Fineract 425). */
export class CommandInProgressError extends CommandError {
  readonly name = 'CommandInProgressError';
  readonly code = 'error.msg.idempotent.command.in.progress';
  constructor() {
    super('A request with this Idempotency-Key is still being processed. Retry later.');
  }
}

/**
 * A business rule refused the command (Fineract 403 `validation.msg.domain.rule.violation`, with this
 * code in `errors[0]`). Handlers throw it for invalid state transitions and similar refusals.
 */
export class DomainRuleError extends CommandError {
  readonly name: string = 'DomainRuleError';
  readonly args: readonly unknown[];
  constructor(
    readonly code: string,
    message: string,
    ...args: unknown[]
  ) {
    super(message);
    this.args = args;
  }
}

/** An entity the command or query names does not exist (Fineract 404, with this code). */
export class EntityNotFoundError extends CommandError {
  readonly name: string = 'EntityNotFoundError';
  readonly args: readonly unknown[];
  constructor(
    readonly code: string,
    message: string,
    ...args: unknown[]
  ) {
    super(message);
    this.args = args;
  }
}

/**
 * A uniqueness or reference rule refused the command: a duplicate name or external id, say (Fineract 403
 * PlatformDataIntegrityException, which names the parameter). Handlers map the database's constraint
 * violations to it (src/platform/tx/errors.ts `uniqueViolation`).
 */
export class DataIntegrityViolationError extends CommandError {
  readonly name: string = 'DataIntegrityViolationError';
  readonly args: readonly unknown[];
  constructor(
    readonly code: string,
    message: string,
    readonly parameterName: string,
    ...args: unknown[]
  ) {
    super(message);
    this.args = args;
  }
}

/**
 * The command would create something that already exists and the caller asked to be told rather than
 * given the existing one (Clients `?strictCreate=true`, BR-CLI-02): 409 with this code.
 */
export class DuplicateEntityError extends CommandError {
  readonly name: string = 'DuplicateEntityError';
  readonly args: readonly unknown[];
  constructor(
    readonly code: string,
    message: string,
    ...args: unknown[]
  ) {
    super(message);
    this.args = args;
  }
}

/**
 * An entity's attributes document would exceed its cap (Extensibility BR-EXT-04): 413. [A] The code is
 * ours; Fineract has no such limit.
 */
export class AttributesTooLargeError extends CommandError {
  readonly name = 'AttributesTooLargeError';
  readonly code = 'error.msg.attributes.too.large';
  constructor(
    readonly maxBytes: number,
    readonly bytes: number
  ) {
    super(`The custom fields of this entity would take ${bytes} bytes; at most ${maxBytes} are allowed.`);
  }
}

/** No maker-checker entry has this id in the caller's tenant (Fineract 404 `error.msg.command.id.invalid`). */
export class MakerCheckerEntryNotFoundError extends EntityNotFoundError {
  readonly name = 'MakerCheckerEntryNotFoundError';
  constructor(readonly auditId: number | string) {
    super('error.msg.command.id.invalid', `Audit with identifier ${auditId} does not exist`, auditId);
  }
}

export type LimitKind = 'PER_TRANSACTION' | 'PER_DAY';

/** The amount is over a transaction limit of the principal's roles (FR-PLT-11; Fineract 403 domain rule). */
export class TransactionLimitExceededError extends CommandError {
  readonly name = 'TransactionLimitExceededError';
  readonly code = 'error.msg.transaction.limit.exceeded';
  constructor(
    readonly kind: LimitKind,
    readonly permission: string,
    readonly limit: Money
  ) {
    super(
      `The amount exceeds the ${kind === 'PER_TRANSACTION' ? 'per-transaction' : 'daily'} limit of ` +
        `${limit.amount.toFixed()} ${limit.currency.code} for ${permission}.`
    );
  }
}

/** What `command_log.error` records about a failure: a code and, for expected errors, the message. */
export interface ErrorSummary {
  name: string;
  code: string;
  message?: string;
  status?: number;
}

const SERVER_ERROR = 'error.msg.platform.server.side.error';

/**
 * Describe an error for the audit log without leaking internals: command errors and errors shaped like
 * Fineract API errors (`status` plus a body with a code) keep their message; anything else is recorded
 * only by name, since its message may carry SQL or data.
 */
export function summariseError(err: unknown): ErrorSummary {
  if (err instanceof CommandError) return { name: err.name, code: err.code, message: err.message };
  if (err instanceof TxConflictError) return { name: err.name, code: 'error.msg.platform.service.conflict', message: err.message };
  if (err instanceof TxTimeoutError) return { name: err.name, code: 'error.msg.platform.statement.timeout' };
  if (err && typeof err === 'object') {
    const e = err as { name?: unknown; status?: unknown; body?: { userMessageGlobalisationCode?: unknown; defaultUserMessage?: unknown; errors?: Array<{ userMessageGlobalisationCode?: unknown; defaultUserMessage?: unknown }> } };
    if (typeof e.status === 'number' && typeof e.body?.userMessageGlobalisationCode === 'string') {
      const detail = e.body.errors?.[0];
      return {
        name: typeof e.name === 'string' ? e.name : 'Error',
        status: e.status,
        code: typeof detail?.userMessageGlobalisationCode === 'string' ? detail.userMessageGlobalisationCode : e.body.userMessageGlobalisationCode,
        message: typeof detail?.defaultUserMessage === 'string' ? detail.defaultUserMessage : String(e.body.defaultUserMessage ?? '')
      };
    }
    if (typeof e.name === 'string') return { name: e.name, code: SERVER_ERROR };
  }
  return { name: 'Error', code: SERVER_ERROR };
}
