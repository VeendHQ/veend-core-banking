/**
 * Safe list filters for generated services (Mongo and API-backed).
 *
 * A list request may filter by field values, from the query string (`?name=femi`) or from a JSON
 * `search` parameter (`?search={"name":"femi"}`). Both arrive as objects, and Express's query parser
 * turns `?name[$ne]=x` into `{ name: { $ne: 'x' } }`. Passing either object to `Model.find()` lets a
 * caller run MongoDB query operators (`$ne`, `$gt`, `$regex`, `$where`, ...) and read records the
 * filter was meant to exclude, or load the database.
 *
 * `toSafeFilter` accepts only `field: plain value` pairs. Any operator, nested object or array is
 * refused; the controller answers 400. The controller adds its own operators (date range, paging)
 * after this check.
 */

/** A BSON ObjectId (from mongoose or the mongodb driver), recognised without importing either. */
export interface ObjectIdLike {
  readonly _bsontype: 'ObjectId';
  toHexString(): string;
}

export type FilterValue = string | number | boolean | null | Date | ObjectIdLike;
export type SafeFilter = Record<string, FilterValue>;

export class UnsafeFilterError extends Error {
  constructor(
    message: string,
    readonly field?: string
  ) {
    super(message);
    this.name = 'UnsafeFilterError';
  }
}

/** A field name or dotted path; never starts with `$` and never contains one. */
const FIELD_PATH = /^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/;
const FORBIDDEN_FIELDS = new Set(['__proto__', 'constructor', 'prototype']);

/** True for a field name or dotted path that cannot be read as a query or update operator. */
export function isSafeFieldPath(field: string): boolean {
  return FIELD_PATH.test(field) && !field.split('.').some((part) => FORBIDDEN_FIELDS.has(part));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isObjectId(value: unknown): value is ObjectIdLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { _bsontype?: unknown })._bsontype === 'ObjectId' &&
    typeof (value as { toHexString?: unknown }).toHexString === 'function'
  );
}

/**
 * Scalars, plus Date and ObjectId instances, which in-process callers pass and which cannot hold
 * operators. JSON and query strings cannot produce functions, so request data never passes as an ObjectId.
 */
function isFilterValue(value: unknown): value is FilterValue {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (value instanceof Date && !Number.isNaN(value.getTime())) ||
    isObjectId(value)
  );
}

/**
 * Return a copy of `input` that holds only `field: plain value` pairs, or throw `UnsafeFilterError`.
 * `undefined` and `null` inputs give an empty filter.
 */
export function toSafeFilter(input: unknown): SafeFilter {
  if (input === undefined || input === null) return {};
  if (!isPlainObject(input)) {
    throw new UnsafeFilterError('The filter must be an object of field names and values');
  }

  const out: SafeFilter = {};
  for (const [field, value] of Object.entries(input)) {
    if (!isSafeFieldPath(field)) {
      throw new UnsafeFilterError(`"${field}" is not a field name that can be filtered on`, field);
    }
    if (!isFilterValue(value)) {
      throw new UnsafeFilterError(`The filter value for "${field}" must be a single value (string, number, boolean, null, date or id), not an object or list`, field);
    }
    out[field] = value;
  }
  return out;
}
