/**
 * Turns anything thrown on a Fineract route into a Fineract error response (ADR-012; api-design §2).
 * Mounted twice: at the end of the Fineract router, and as a path-scoped error handler right after it,
 * so failures before the router (malformed JSON, oversize bodies) get the same shape.
 */

import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import log from '../../services/logger/index.js';
import { TxConflictError, TxTimeoutError } from '../../platform/tx/errors.js';
import { CobItemLockedError } from '../../platform/cob/runner.js';
import { AuthThrottledError } from '../../platform/iam/throttle.js';
import {
  CommandInProgressError,
  CommandNotPermittedError,
  CommandValidationError,
  DataIntegrityViolationError,
  DomainRuleError,
  AttributesTooLargeError,
  DuplicateEntityError,
  EntityNotFoundError,
  IdempotencyKeyInvalidError,
  IdempotencyKeyRequiredError,
  IdempotencyKeyReusedError,
  TransactionLimitExceededError
} from '../../platform/commands/errors.js';
import {
  conflict,
  dataIntegrityError,
  domainRuleViolation,
  attributesTooLarge,
  duplicateEntity,
  idempotencyKeyReused,
  idempotentCommandInProgress,
  FineractApiError,
  invalidJson,
  loanIsLocked,
  notFound,
  payloadTooLarge,
  resourceNotServed,
  serverSideError,
  parameterError,
  serviceUnavailable,
  tooManyRequests,
  unAuthorized,
  validationErrors
} from './errors.js';
import { fromZodError } from './validation.js';

export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/** Routes may name their resource (`client`, `loan`) so stray zod errors get Fineract codes for it. */
export const RESOURCE_LOCAL = 'fineractResource';

function bodyParserError(err: unknown): { type?: string; limit?: number } | undefined {
  if (err && typeof err === 'object' && 'type' in err && typeof (err as { type: unknown }).type === 'string') {
    return err as { type: string; limit?: number };
  }
  return undefined;
}

/** Command bus errors (src/platform/commands/errors.ts) in Fineract's shape. */
function commandError(err: unknown): FineractApiError | undefined {
  if (err instanceof CommandValidationError) return validationErrors(fromZodError(err.resource, err.zodError));
  if (err instanceof CommandNotPermittedError) return unAuthorized(err.message);
  if (err instanceof IdempotencyKeyRequiredError || err instanceof IdempotencyKeyInvalidError) {
    return validationErrors([parameterError(err.code, err.message, IDEMPOTENCY_KEY_HEADER)]);
  }
  if (err instanceof IdempotencyKeyReusedError) return idempotencyKeyReused();
  if (err instanceof CommandInProgressError) return idempotentCommandInProgress();
  if (err instanceof DomainRuleError) return domainRuleViolation(err.code, err.message, ...err.args);
  if (err instanceof EntityNotFoundError) return notFound(err.code, err.message, ...err.args);
  if (err instanceof DuplicateEntityError) return duplicateEntity(err.code, err.message, ...err.args);
  if (err instanceof AttributesTooLargeError) return attributesTooLarge(err.code, err.message);
  if (err instanceof DataIntegrityViolationError) return dataIntegrityError(err.code, err.message, err.parameterName, ...err.args);
  if (err instanceof TransactionLimitExceededError) {
    return domainRuleViolation(err.code, err.message, err.limit.amount.toFixed(), err.limit.currency.code);
  }
  return undefined;
}

/** The Fineract error for `err`. Unknown errors become a 500 that reveals nothing internal. */
export function toFineractError(err: unknown, resource = 'request'): FineractApiError {
  if (err instanceof FineractApiError) return err;
  if (err instanceof ZodError) return validationErrors(fromZodError(resource, err));
  const command = commandError(err);
  if (command) return command;
  if (err instanceof CobItemLockedError && err.target === 'LOAN') return loanIsLocked(err.itemId);
  if (err instanceof TxConflictError) return conflict('unknown', err.reason);
  if (err instanceof AuthThrottledError) return tooManyRequests();
  if (err instanceof TxTimeoutError) {
    return serviceUnavailable('error.msg.platform.statement.timeout', 'The request took too long and was cancelled. Please try again.');
  }
  const parser = bodyParserError(err);
  if (parser?.type === 'entity.parse.failed') return invalidJson();
  if (parser?.type === 'entity.too.large') return payloadTooLarge(parser.limit ?? 0);
  return serverSideError();
}

/** Express error middleware for Fineract paths. */
export function fineractErrorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  const error = toFineractError(err, (res.locals[RESOURCE_LOCAL] as string | undefined) ?? 'request');
  if (err instanceof AuthThrottledError) res.set('Retry-After', String(err.retryAfterSeconds));
  // BR-COB-09: a loan locked by COB is free again once its item closes, usually within seconds.
  if (err instanceof CobItemLockedError) res.set('Retry-After', '5');
  const requestId = (req as Request & { requestId?: string }).requestId;
  if (error.status >= 500) {
    log.error('Fineract API error', { requestId, status: error.status, code: error.body.userMessageGlobalisationCode, err });
  } else {
    log.warn('Fineract API request refused', { requestId, status: error.status, code: error.body.userMessageGlobalisationCode });
  }
  res.status(error.status).json(error.body);
}

/** 404 in Fineract's shape for anything under the base path that no route serves. */
export function fineractNotFound(req: Request, _res: Response, next: NextFunction): void {
  next(resourceNotServed(req.method, req.originalUrl.split('?')[0]));
}
