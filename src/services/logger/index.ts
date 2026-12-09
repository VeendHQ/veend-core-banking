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

const log = winston.createLogger({
  level: 'info',
  format: winston.format.combine(winston.format.errors({ stack: true }), redactFormat(), winston.format.json()),
  defaultMeta: { service: 'api-template' },
  transports: [
    new winston.transports.Console({
      format: winston.format.simple()
    })
  ]
});

if (config.env === 'production') {
  if (!config.bugsnagKey && !config.logglyToken) {
    log.add(new winston.transports.File({
      filename: `app-${new Date().toDateString().split(' ').join('_')}.log`,
      level: 'warn'
    }));
    log.remove(winston.transports.Console);
  } else {
    // Note: Bugsnag support removed - the old 'bugsnag' package is deprecated
    // To re-enable, install @bugsnag/js and @bugsnag/node, then update this code
    if (config.bugsnagKey) {
      log.warn('Bugsnag key provided but Bugsnag package not installed. Install @bugsnag/js to enable error tracking.');
    }
    if (config.logglyToken) {
      log.add(new winstonLoggly({
        token: config.logglyToken,
        subdomain: config.logglySubdomain || '',
        tags: [config.logglyTag || ''],
        json: true,
        level: 'warn'
      }) as any);
    }
    log.add(new winston.transports.File({
      filename: `app-${new Date().toDateString().split(' ').join('_')}.log`,
      level: 'warn'
    }));
    log.remove(winston.transports.Console);
  }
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
