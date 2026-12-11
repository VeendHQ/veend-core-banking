/**
 * Fineract error bodies (`ApiGlobalErrorResponse`) and status codes (ADR-012; api-design §2 "Errors").
 *
 * Every error a Fineract route returns has this shape. The factories mirror Apache Fineract's
 * `ApiGlobalErrorResponse` and `ApiParameterError` ([V] read from apache/fineract `develop`,
 * fineract-core `infrastructure/core/data`, 2026-12-09; the pinned version comes with D12):
 * - `httpStatusCode` is a string ("400"), as in Fineract.
 * - 400 validation, 401 unauthenticated, 403 no permission **and** business-rule violations,
 *   404 not found (cross-tenant ids too), 409 concurrency or COB lock, 503 unavailable, 500 platform.
 * - Codes (`userMessageGlobalisationCode`) are Fineract's; message text may differ (api-design §4).
 *
 * [A] Two serialisation details are not verified against a running Fineract: factories that build
 * no `errors` list leave it null in Java, and we omit the key (Gson's default); `args` entries are
 * `{ value }` objects (`ApiErrorMessageArg`).
 */

export interface ApiErrorMessageArg {
  value: unknown;
}

export interface ApiParameterError {
  developerMessage: string;
  defaultUserMessage: string;
  userMessageGlobalisationCode: string;
  parameterName: string;
  value: unknown;
  args: ApiErrorMessageArg[];
}

export interface ApiGlobalErrorResponse {
  developerMessage: string;
  httpStatusCode: string;
  defaultUserMessage: string;
  userMessageGlobalisationCode: string;
  errors?: ApiParameterError[];
}

/** An error that already knows its Fineract status and body. Throw it from any Fineract route. */
export class FineractApiError extends Error {
  readonly name = 'FineractApiError';
  constructor(
    readonly status: number,
    readonly body: ApiGlobalErrorResponse,
    options?: { cause?: unknown }
  ) {
    super(body.developerMessage, options);
  }
}

// ---------------------------------------------------------------------------------------------
// ApiParameterError factories ([V] ApiParameterError.java)

function toArgs(args: unknown[]): ApiErrorMessageArg[] {
  return args.map((value) => ({ value }));
}

/** An error not tied to a request parameter: `parameterName` is "id". */
export function generalError(code: string, defaultUserMessage: string, ...args: unknown[]): ApiParameterError {
  return {
    developerMessage: defaultUserMessage,
    defaultUserMessage,
    userMessageGlobalisationCode: code,
    parameterName: 'id',
    value: null,
    args: toArgs(args)
  };
}

/** An error about one request parameter. */
export function parameterError(code: string, defaultUserMessage: string, parameterName: string, ...args: unknown[]): ApiParameterError {
  return {
    developerMessage: defaultUserMessage,
    defaultUserMessage,
    userMessageGlobalisationCode: code,
    parameterName,
    value: null,
    args: toArgs(args)
  };
}

/** An error about one request parameter, echoing the value that was sent. */
export function parameterErrorWithValue(
  code: string,
  defaultUserMessage: string,
  parameterName: string,
  value: string | null,
  ...args: unknown[]
): ApiParameterError {
  return { ...parameterError(code, defaultUserMessage, parameterName, ...args), value };
}

// ---------------------------------------------------------------------------------------------
// ApiGlobalErrorResponse factories ([V] ApiGlobalErrorResponse.java)

function response(
  status: number,
  code: string,
  developerMessage: string,
  defaultUserMessage: string,
  errors?: ApiParameterError[]
): FineractApiError {
  const body: ApiGlobalErrorResponse = {
    developerMessage,
    httpStatusCode: String(status),
    defaultUserMessage,
    userMessageGlobalisationCode: code
  };
  if (errors) body.errors = errors;
  return new FineractApiError(status, body);
}

export const VALIDATION_ERRORS_EXIST = 'validation.msg.validation.errors.exist';

/** 400: the request is invalid; `errors` lists each problem (PlatformApiDataValidationException). */
export function validationErrors(errors: ApiParameterError[]): FineractApiError {
  return badClientRequest(VALIDATION_ERRORS_EXIST, 'Validation errors exist.', errors);
}

/** 400 with a caller-chosen top-level code. */
export function badClientRequest(code: string, defaultUserMessage: string, errors: ApiParameterError[] = []): FineractApiError {
  return response(
    400,
    code,
    'The request was invalid. This typically will happen due to validation errors which are provided.',
    defaultUserMessage,
    errors
  );
}

/** 401: no or bad credentials. */
export function unAuthenticated(): FineractApiError {
  return response(401, 'error.msg.not.authenticated', 'Invalid authentication details were passed in api request.', 'Unauthenticated. Please login.');
}

/** 401: unknown or mismatched tenant. */
export function invalidTenantIdentifier(): FineractApiError {
  return response(
    401,
    'error.msg.invalid.tenant.identifier',
    'Invalid tenant details were passed in api request.',
    'Invalid tenant identifier provided with request.'
  );
}

/** 403: the principal lacks the permission. */
export function unAuthorized(defaultUserMessage: string): FineractApiError {
  const code = 'error.msg.not.authorized';
  return response(
    403,
    code,
    'The user associated with credentials passed on this request does not have sufficient privileges to perform this action.',
    'Insufficient privileges to perform this action.',
    [generalError(code, defaultUserMessage)]
  );
}

/** 403: a business rule refused the request (invalid state, closed period, limits). */
export function domainRuleViolation(code: string, defaultUserMessage: string, ...args: unknown[]): FineractApiError {
  return response(
    403,
    'validation.msg.domain.rule.violation',
    'Request was understood but caused a domain rule violation.',
    'Errors contain reason for domain rule violation.',
    [generalError(code, defaultUserMessage, ...args)]
  );
}

/** 403: a uniqueness or reference rule enforced by the database. */
export function dataIntegrityError(code: string, defaultUserMessage: string, parameterName: string, ...args: unknown[]): FineractApiError {
  const developerMessage = 'The request caused a data integrity issue to be fired by the database.';
  return response(403, code, developerMessage, defaultUserMessage, [
    { ...parameterError(code, defaultUserMessage, parameterName, ...args), developerMessage }
  ]);
}

/** 404: the resource does not exist, or belongs to another tenant. */
export function notFound(code: string, defaultUserMessage: string, ...args: unknown[]): FineractApiError {
  const message = 'The requested resource is not available.';
  return response(404, 'error.msg.resource.not.found', message, message, [generalError(code, defaultUserMessage, ...args)]);
}

/** 409: concurrent modification; the client may retry (OptimisticLockExceptionMapper). */
export function conflict(type?: string, identifier?: string): FineractApiError {
  const t = type ?? 'unknown';
  const details = ` on ${t}${identifier !== undefined ? ` [${identifier}]` : ''}`;
  const message = `The server is currently unable to handle the request due to concurrent modification${details}, please try again`;
  return response(409, `error.msg.platform.service.${t}.conflict`, message, message);
}

/** 409: the request would create a duplicate (e.g. `error.msg.client.duplicate` with `?strictCreate=true`). */
export function duplicateEntity(code: string, defaultUserMessage: string, ...args: unknown[]): FineractApiError {
  return response(409, code, defaultUserMessage, defaultUserMessage, [generalError(code, defaultUserMessage, ...args)]);
}

/** 409: a batch request whose referenced request failed was not run (`POST /batches`) [A version]. */
export function batchParentFailed(requestId: number, parentId: number): FineractApiError {
  const message = `Request ${parentId} failed, so request ${requestId} was not run.`;
  return response(409, 'error.msg.batch.parent.request.failed', message, message);
}

/** 409: the loan is locked by close-of-business processing (COBApiFilter). */
export function loanIsLocked(loanId: number | string): FineractApiError {
  const message = `Loan is locked by the COB job. Loan ID: ${loanId}`;
  return response(409, 'error.msg.loan.locked', message, message);
}

/** 501: understood but not implemented. */
export function notImplemented(code: string, defaultUserMessage: string, ...args: unknown[]): FineractApiError {
  return response(
    501,
    'validation.msg.not.implemented',
    'Request was understood but not implemented.',
    'Errors contain reason for not implemented violation.',
    [generalError(code, defaultUserMessage, ...args)]
  );
}

/** 503: temporarily unable to serve; the client may retry. */
export function serviceUnavailable(code: string, defaultUserMessage: string, ...args: unknown[]): FineractApiError {
  const message = 'The server is currently unable to handle the request , please try after some time.';
  return response(503, 'error.msg.platform.service.unavailable', message, message, [generalError(code, defaultUserMessage, ...args)]);
}

/** 500: anything unexpected. Never carries internal detail. */
export function serverSideError(code = 'error.msg.platform.server.side.error', defaultUserMessage = 'An unexpected error occurred on the platform server.'): FineractApiError {
  const message = 'An unexpected error occurred on the platform server.';
  return response(500, 'error.msg.platform.server.side.error', message, message, [generalError(code, defaultUserMessage)]);
}

// ---------------------------------------------------------------------------------------------
// Fineract-Mod additions, in Fineract's shape

/** 400: the body is not valid JSON. [A] Fineract's code for this case is not verified. */
export function invalidJson(): FineractApiError {
  return badClientRequest('error.msg.invalid.request.body', 'The request body is not valid JSON.', [
    parameterError('error.msg.invalid.request.body', 'The request body is not valid JSON.', 'body')
  ]);
}

/** 404 for a path the API does not serve (unknown resource, or out of scope per api-design §2). */
export function resourceNotServed(method: string, path: string): FineractApiError {
  return notFound('error.msg.resource.not.found', `No resource is served at ${method} ${path}.`, path);
}

/** 413: the body is larger than the API accepts. */
export function payloadTooLarge(maxBytes: number): FineractApiError {
  return response(413, 'error.msg.request.body.too.large', 'The request body is too large.', `The request body exceeds ${maxBytes} bytes.`);
}

/** 413: an entity's custom fields would exceed their cap (Extensibility BR-EXT-04). */
export function attributesTooLarge(code: string, message: string): FineractApiError {
  return response(413, code, 'The custom fields are too large.', message);
}

/** 429: rate limit reached (ours, additive; api-design §2 "Rate limits"). */
export function tooManyRequests(): FineractApiError {
  const message = 'Too many requests. Try again later.';
  return response(429, 'error.msg.rate.limit.exceeded', message, message);
}

/** 409: the Idempotency-Key was used before for a different request (ours, api-design §2). */
export function idempotencyKeyReused(): FineractApiError {
  const message = 'This Idempotency-Key was already used for a different request.';
  return response(409, 'error.msg.idempotency.key.reused', message, message);
}

/**
 * 425: a request with this Idempotency-Key is still being processed ([V] Fineract's
 * IdempotentCommandExceptionMapper answers 425 Too Early). [A] Fineract's body for it is not verified;
 * we answer in ApiGlobalErrorResponse shape.
 */
export function idempotentCommandInProgress(): FineractApiError {
  const message = 'A request with this Idempotency-Key is still being processed. Retry later.';
  return response(425, 'error.msg.idempotent.command.in.progress', message, message);
}
