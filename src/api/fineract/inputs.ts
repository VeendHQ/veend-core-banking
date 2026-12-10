/**
 * Request readers the Fineract resources share: the caller's tenant, path ids, query flags, and the
 * command input built from a Fineract body (dates read with `dateFormat` + `locale`, unsupported
 * parameters refused, as Fineract does).
 */

import type { Request } from 'express';
import { parameterError, parameterErrorWithValue, unAuthenticated, validationErrors, type FineractApiError } from './errors.js';
import { FineractRequest } from './validation.js';

/** The caller's tenant key; 401 when there is no tenant principal. */
export function tenantKeyOf(req: Request): string {
  const tenantKey = req.principal?.tenantKey;
  if (!tenantKey) throw unAuthenticated();
  return tenantKey;
}

/** A positive integer path parameter; anything else is the resource's 404, as an unknown id would be. */
export function idParam(req: Request, name: string, notFound: (raw: string) => Error | FineractApiError): number {
  const raw = req.params[name] ?? '';
  if (!/^[1-9]\d{0,15}$/.test(raw)) throw notFound(raw);
  return Number(raw);
}

export interface CommandInputOptions {
  /** The body parameters the endpoint takes (besides `dateFormat` and `locale`). */
  supported: readonly string[];
  /** Which of them are dates, read with the body's `dateFormat` and `locale` into `YYYY-MM-DD`. */
  dates?: readonly string[];
  /** Which of them are decimals: JSON numbers, or strings read with the body's `locale`, into exact strings. */
  decimals?: readonly string[];
  /** Fields from the path, added after the body (they win). */
  extra?: Record<string, unknown>;
  /** The body to read in place of `req.body` (a resource that first normalises what it was sent). */
  body?: Record<string, unknown>;
}

/**
 * The command input for a Fineract body: the body without `dateFormat`/`locale`, its dates as ISO strings
 * (null or '' stays null, which clears an optional date on update), plus `extra`. Field rules are the
 * command schema's; only what needs the request (formats, unsupported parameters) is checked here.
 */
export function commandInput(req: Request, options: CommandInputOptions): Record<string, unknown> {
  const raw = options.body ?? req.body;
  const body: Record<string, unknown> = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const request = new FineractRequest(body).supportedParameters(...options.supported);
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key !== 'dateFormat' && key !== 'locale') input[key] = value;
  }
  for (const name of options.dates ?? []) {
    if (!(name in body)) continue;
    const value = body[name];
    input[name] = value === null || value === '' ? null : request.date(name);
  }
  for (const name of options.decimals ?? []) {
    if (!(name in body)) continue;
    const value = body[name];
    input[name] = value === null || value === '' ? null : request.decimal(name);
  }
  request.throwIfErrors();
  return { ...input, ...options.extra };
}

/** 400 for a `?command=` the endpoint does not take. */
export function badCommand(resource: string, command: unknown, expected: readonly string[]): FineractApiError {
  return validationErrors([
    parameterErrorWithValue(
      `validation.msg.${resource}.command.is.not.one.of.expected.enumerations`,
      `The parameter \`command\` must be one of [ ${expected.join(', ')} ] .`,
      'command',
      typeof command === 'string' ? command : null,
      expected
    )
  ]);
}

/** A string query parameter, trimmed; undefined when absent or blank. */
export function queryText(req: Request, name: string): string | undefined {
  const v = req.query[name];
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** `?name=true` (case-insensitive). */
export function queryFlag(req: Request, name: string): boolean {
  return queryText(req, name)?.toLowerCase() === 'true';
}

/** A positive integer query parameter; 400 when present and not one. */
export function queryId(req: Request, resource: string, name: string): number | undefined {
  const v = queryText(req, name);
  if (v === undefined) return undefined;
  if (!/^[1-9]\d{0,15}$/.test(v)) {
    throw validationErrors([
      parameterError(`validation.msg.${resource}.${name}.not.greater.than.zero`, `The parameter \`${name}\` must be greater than 0.`, name, v, 0)
    ]);
  }
  return Number(v);
}

/** A query parameter that must be one of `values` (compared case-insensitively); 400 otherwise. */
export function queryEnum<T extends string>(req: Request, resource: string, name: string, values: readonly T[]): T | undefined {
  const v = queryText(req, name);
  if (v === undefined) return undefined;
  const match = values.find((x) => x.toLowerCase() === v.toLowerCase());
  if (match === undefined) {
    throw validationErrors([
      parameterErrorWithValue(
        `validation.msg.${resource}.${name}.is.not.one.of.expected.enumerations`,
        `The parameter \`${name}\` must be one of [ ${values.join(', ')} ] .`,
        name,
        v,
        values
      )
    ]);
  }
  return match;
}

/** A date query parameter read with the query's `dateFormat` and `locale` (Fineract's GET filters). */
export function queryDate(req: Request, name: string): string | undefined {
  const value = queryText(req, name);
  if (value === undefined) return undefined;
  const request = new FineractRequest({ [name]: value, dateFormat: queryText(req, 'dateFormat'), locale: queryText(req, 'locale') });
  const date = request.date(name);
  request.throwIfErrors();
  return date;
}
