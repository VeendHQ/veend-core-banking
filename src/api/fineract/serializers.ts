/**
 * Fineract response representation (ADR-012 §4; api-design §2): `[yyyy, m, d]` dates, `{id, code,
 * value}` enums, amounts as JSON numbers at currency scale, and the `CommandProcessingResult` envelope
 * for writes.
 */

import { Dec, type Money } from '../../platform/money/index.js';

export type FineractDate = [number, number, number];

/**
 * A business date as Fineract returns it: `[2026, 10, 28]`. Accepts `YYYY-MM-DD` (how DATE columns
 * come back, S1) or a Date (its UTC calendar day). Null and undefined give undefined, so the field is
 * left out, as Fineract's serialiser leaves out nulls.
 */
export function fineractDate(value: string | Date | null | undefined): FineractDate | undefined {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError('Invalid Date');
    return [value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate()];
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) throw new TypeError(`Not a YYYY-MM-DD date: ${value}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** A Fineract enum option, for example `{ id: 300, code: 'loanStatusType.active', value: 'Active' }`. */
export interface EnumOption {
  id: number;
  code: string;
  value: string;
}

export function enumOption(id: number, code: string, value: string): EnumOption {
  return { id, code, value };
}

/**
 * A decimal the API emits as a JSON number (ADR-012 §4): an amount, rate or cap. Typed apart from
 * `number` so money-named response fields pass N1 (money/no-number-money) only when they were made by
 * `amount()` or `apiDecimal()`, which refuse any value a double cannot carry exactly.
 */
export type ApiDecimal = number & { readonly __apiDecimal: true };

/** An amount as a JSON number at currency scale; Money refuses unrounded or inexact values. */
export function amount(value: Money | null | undefined): ApiDecimal | undefined {
  return value === null || value === undefined ? undefined : (value.toApiNumber() as ApiDecimal);
}

/**
 * An exact decimal string (a NUMERIC as stored, e.g. a charge definition's amount or percentage) as a
 * JSON number, unrounded. Throws when a double cannot carry it exactly.
 */
export function apiDecimal(value: string): ApiDecimal {
  const exact = new Dec(value);
  const n = Number(exact.toFixed());
  if (!new Dec(String(n)).equals(exact)) throw new RangeError(`${value} cannot be represented exactly as a JSON number`);
  return (Object.is(n, -0) ? 0 : n) as ApiDecimal;
}

// The write envelope lives with the command bus, which builds and stores it (S8).
export {
  COMMAND_RESULT_FIELDS,
  commandProcessingResult,
  type CommandProcessingResult
} from '../../platform/commands/result.js';
