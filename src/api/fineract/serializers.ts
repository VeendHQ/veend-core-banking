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

/**
 * The fields of Fineract's `CommandProcessingResult` ([V] apache/fineract `develop`,
 * CommandProcessingResult.java). Ids are numbers except `transactionId`, which Fineract types as a string;
 * external ids are strings.
 */
export interface CommandProcessingResult {
  commandId?: number;
  officeId?: number;
  groupId?: number;
  clientId?: number;
  loanId?: number;
  savingsId?: number;
  resourceId?: number;
  subResourceId?: number;
  transactionId?: string;
  changes?: Record<string, unknown>;
  resourceIdentifier?: string;
  productId?: number;
  gsimId?: number;
  glimId?: number;
  rollbackTransaction?: boolean;
  resourceExternalId?: string;
  subResourceExternalId?: string;
  loanExternalId?: string;
  subResources?: Array<{ resourceId?: number; resourceExternalId?: string }>;
}

export const COMMAND_RESULT_FIELDS: ReadonlyArray<keyof CommandProcessingResult> = [
  'commandId',
  'officeId',
  'groupId',
  'clientId',
  'loanId',
  'savingsId',
  'resourceId',
  'subResourceId',
  'transactionId',
  'changes',
  'resourceIdentifier',
  'productId',
  'gsimId',
  'glimId',
  'rollbackTransaction',
  'resourceExternalId',
  'subResourceExternalId',
  'loanExternalId',
  'subResources'
];

/**
 * The write response: only the ids that apply are present ("with only the relevant ids set",
 * api-design §2). Unknown keys are dropped, null and undefined are left out, and `changes` is left out
 * when empty (Fineract's getter returns null for an empty map).
 */
export function commandProcessingResult(fields: CommandProcessingResult): CommandProcessingResult {
  const out: Record<string, unknown> = {};
  for (const key of COMMAND_RESULT_FIELDS) {
    const value = fields[key];
    if (value === null || value === undefined) continue;
    if (key === 'changes' && Object.keys(value as object).length === 0) continue;
    out[key] = value;
  }
  return out as CommandProcessingResult;
}
