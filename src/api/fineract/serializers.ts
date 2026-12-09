/**
 * Fineract response representation (ADR-012 §4; api-design §2): `[yyyy, m, d]` dates, `{id, code,
 * value}` enums, amounts as JSON numbers at currency scale, and the `CommandProcessingResult` envelope
 * for writes.
 */

import type { Money } from '../../platform/money/index.js';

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

/** An amount as a JSON number at currency scale; Money refuses unrounded or inexact values. */
export function amount(value: Money | null | undefined): number | undefined {
  return value === null || value === undefined ? undefined : value.toApiNumber();
}

// The write envelope lives with the command bus, which builds and stores it (S8).
export {
  COMMAND_RESULT_FIELDS,
  commandProcessingResult,
  type CommandProcessingResult
} from '../../platform/commands/result.js';
