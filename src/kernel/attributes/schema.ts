/**
 * JSON Schemas for attributes (FR-EXT-01/02; §7 AttributeValidator).
 *
 * - `entitySchema(definitions)` is the document schema of an entity: one object property per datatable
 *   (its columns, no other keys), plus `_legacy`. It is what attribute_schema stores, version by version.
 * - Values are stored in canonical form: integers as numbers, decimals as strings (exact, NUMERIC(19,6)),
 *   dates as `YYYY-MM-DD`, date-times as `YYYY-MM-DDTHH:mm:ss`. The API layer converts Fineract's
 *   `dateFormat`/`locale` input before a command sees it.
 * - Validators are compiled once per schema text and cached (ajv, draft 2020-12).
 */

import { createHash } from 'node:crypto';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type { ZodIssue } from 'zod';
import type { ColumnType, Datatable, DatatableColumn } from './model.js';

export const SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';
export const INT_MIN = -2147483648;
export const INT_MAX = 2147483647;
export const TEXT_MAX_LENGTH = 65535;
export const STRING_MAX_LENGTH = 4000;
export const DECIMAL_PATTERN = '^-?\\d{1,13}(\\.\\d{1,6})?$';
export const DATETIME_PATTERN = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}$';
/** BR-EXT-04: an entity's whole attributes document, as JSON text. */
export const MAX_ATTRIBUTES_BYTES = 16384;

export function columnSchema(column: Pick<DatatableColumn, 'type' | 'length'>): Record<string, unknown> {
  switch (column.type) {
    case 'String':
      return { type: 'string', maxLength: column.length };
    case 'Text':
      return { type: 'string', maxLength: TEXT_MAX_LENGTH };
    case 'Number':
      return { type: 'integer', minimum: INT_MIN, maximum: INT_MAX };
    case 'Decimal':
      return { type: 'string', pattern: DECIMAL_PATTERN };
    case 'Boolean':
      return { type: 'boolean' };
    case 'Date':
      return { type: 'string', format: 'date' };
    case 'DateTime':
      return { type: 'string', format: 'iso-date-time', pattern: DATETIME_PATTERN };
  }
}

export function datatableSchema(datatable: Pick<Datatable, 'columns'>): Record<string, unknown> {
  const required = datatable.columns.filter((c) => c.mandatory).map((c) => c.name);
  return {
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(datatable.columns.map((c) => [c.name, columnSchema(c)])),
    ...(required.length ? { required } : {})
  };
}

/** The attributes document schema for an entity with these datatables (registered or not). */
export function entitySchema(definitions: readonly Pick<Datatable, 'name' | 'columns'>[]): Record<string, unknown> {
  return {
    $schema: SCHEMA_DIALECT,
    type: 'object',
    additionalProperties: false,
    properties: {
      ...Object.fromEntries(definitions.map((d) => [d.name, datatableSchema(d)])),
      _legacy: { type: 'object', additionalProperties: { type: 'object' } }
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Validation

const addFormats = ((addFormatsModule as unknown as { default?: typeof addFormatsModule }).default ?? addFormatsModule) as unknown as (
  ajv: Ajv2020
) => Ajv2020;
const ajv = addFormats(new Ajv2020({ allErrors: true, strict: true }));

const MAX_CACHED = 500;
const cache = new Map<string, ValidateFunction>();

/** A canonical text for a JSON value (keys sorted), so equal schemas share a validator and compare equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function validatorFor(schema: Record<string, unknown>): ValidateFunction {
  const key = createHash('sha256').update(canonicalJson(schema)).digest('hex');
  let validate = cache.get(key);
  if (!validate) {
    validate = ajv.compile(schema);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value as string);
    cache.set(key, validate);
  }
  return validate;
}

const TYPE_CODE: Record<ColumnType, string> = {
  String: 'invalid',
  Text: 'invalid',
  Number: 'not.a.number',
  Decimal: 'not.a.number',
  Boolean: 'not.a.boolean',
  Date: 'invalid.date',
  DateTime: 'invalid.datetime'
};

/**
 * Fineract parameter errors for a datatable's values: `validation.msg.<datatable>.<column>.<reason>`,
 * as zod custom issues the bus turns into 400s. [A version] Fineract's datatable codes are unverified
 * against the pinned release (D12).
 */
export function entryIssues(datatable: Datatable, entry: Record<string, unknown>): ZodIssue[] {
  const validate = validatorFor(datatableSchema(datatable));
  if (validate(entry)) return [];
  const byColumn = new Map(datatable.columns.map((c) => [c.name, c]));
  const issues: ZodIssue[] = [];
  const seen = new Set<string>();
  for (const error of validate.errors ?? []) {
    const issue = issueOf(datatable, byColumn, error);
    if (issue && !seen.has(issue.path.join('.'))) {
      seen.add(issue.path.join('.'));
      issues.push(issue);
    }
  }
  return issues;
}

function issueOf(datatable: Datatable, byColumn: Map<string, DatatableColumn>, error: ErrorObject): ZodIssue | undefined {
  const column =
    error.keyword === 'required'
      ? (error.params as { missingProperty: string }).missingProperty
      : decodeURIComponent(error.instancePath.split('/')[1] ?? '').replace(/~1/g, '/').replace(/~0/g, '~');
  const def = byColumn.get(column);
  if (!def) return undefined;
  const custom = (reason: string, message: string, extra: Record<string, unknown> = {}): ZodIssue => ({
    code: 'custom',
    path: [column],
    message,
    params: { fineractCode: `validation.msg.${datatable.name}.${column}.${reason}`, ...extra }
  });
  switch (error.keyword) {
    case 'required':
      return custom('cannot.be.blank', `The parameter \`${column}\` is mandatory.`);
    case 'maxLength':
      return custom('exceeds.max.length', `The parameter \`${column}\` exceeds max length of ${def.type === 'String' ? def.length : TEXT_MAX_LENGTH}.`);
    case 'minimum':
    case 'maximum':
      return custom('out.of.range', `The parameter \`${column}\` must be between ${INT_MIN} and ${INT_MAX}.`);
    default:
      return custom(TYPE_CODE[def.type], `The parameter \`${column}\` is not a valid ${def.type} value.`);
  }
}

/** Whether a whole attributes document satisfies an entity schema version (FR-EXT-02). */
export function documentErrors(schema: Record<string, unknown>, document: Record<string, unknown>): string[] {
  const validate = validatorFor(schema);
  if (validate(document)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? e.keyword}`);
}
