import winston from 'winston';
import config from '../../config/index.js';
import { ExpressRequest, ExpressResponse, ExpressNext } from '../../types/express.js';
import winstonLoggly from 'winston-loggly-bulk';
import { isSensitiveKey, redact, REDACTED } from '../../platform/logging/redact.js';

const PASS_THROUGH = new Set(['level', 'message', 'service', 'stack']);

/**
 * N11 backstop: every log entry's fields are redacted before any transport sees them (secrets and
 * personal data by key name, nested objects included). Callers still must not log bodies at info level.
 */
export const redactFormat = winston.format((info) => {
  const entry = info as Record<string, unknown>;
  for (const key of Object.keys(entry)) {
    if (PASS_THROUGH.has(key)) continue;
    entry[key] = isSensitiveKey(key) ? REDACTED : redact(entry[key]);
  }
  if (entry.message !== null && typeof entry.message === 'object') {
    entry.message = redact(entry.message);
  }
  return info;
});

/**
 * Fields stamped on every entry: which process type and deployment profile wrote it (S12). src/main.ts
 * sets the process type before the process's own modules load.
 */
const logContext: { process?: string; profile?: string } = { profile: config.profile };

export function setLogContext(fields: { process?: string; profile?: string }): void {
  Object.assign(logContext, fields);
}

const contextFormat = winston.format((info) => {
  for (const [key, value] of Object.entries(logContext)) {
    if (value !== undefined && (info as Record<string, unknown>)[key] === undefined) (info as Record<string, unknown>)[key] = value;
  }
  return info;
});

/**
 * S12 (operations.md "Logs"): one JSON object per line on stdout, which the platform's log shipper
 * collects; `pretty` for local development. Redaction runs before any format or transport.
 * Containers keep no log files: the framework's file transports are gone.
 */
export const logFormat = winston.format.combine(
  winston.format.errors({ stack: true }),
  redactFormat(),
  contextFormat(),
  winston.format.timestamp(),
  winston.format.json()
);

const log = winston.createLogger({
  level: config.log.level,
  format: logFormat,
  defaultMeta: { service: 'fineract-mod' },
  transports: [
    new winston.transports.Console(
      config.log.format === 'pretty' ? { format: winston.format.combine(winston.format.colorize(), winston.format.simple()) } : {}
    )
  ]
});

if (config.bugsnagKey) {
  // Note: Bugsnag support removed - the old 'bugsnag' package is deprecated.
  log.warn('Bugsnag key provided but Bugsnag package not installed. Install @bugsnag/js to enable error tracking.');
}
if (config.logglyToken) {
  log.add(new winstonLoggly({
    token: config.logglyToken,
    subdomain: config.logglySubdomain || '',
    tags: [config.logglyTag || ''],
    json: true,
    level: 'warn'
  }) as unknown as winston.transport);
}

export default log;

export function errorHandler(err: any, _req: ExpressRequest, res: ExpressResponse, _next: ExpressNext): void {
  log.error(err);
  
  if (err.statusCode === 404) {
    res.notFound?.(err);
  } else if (err.statusCode === 401) {
    res.unauthorized?.(err);
  } else if (err.statusCode === 400) {
    res.badRequest?.(err);
  } else if (err.statusCode === 403) {
    res.forbidden?.(err);
  } else if (err.statusCode === 422) {
    res.unprocessable?.(err);
  } else {
    res.serverError?.(err);
  }
}
