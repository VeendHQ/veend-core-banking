/** Helpers the lending commands share: ids, texts, exact decimals and change maps. */

import { z } from 'zod';
import { Dec } from '../../platform/money/index.js';

/** An entity id: a positive integer. */
export const entityId = z.number().int().positive();

/** A trimmed text of 1..max characters. */
export const text = (max: number) => z.string().trim().min(1).max(max);

const DECIMAL = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

/**
 * A decimal from a JSON number or an exact string (the API layer reads locale-formatted strings into
 * plain ones), as an exact plain string that fits NUMERIC(19,6): at most 13 integer digits and 6
 * decimals. Never a float.
 */
export const decimal = z.union([z.number().finite(), z.string().trim().regex(DECIMAL)]).transform((value, ctx) => {
  const d = new Dec(value);
  if (d.decimalPlaces() > 6 || d.abs().greaterThanOrEqualTo('1e13')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'The value must have at most 13 digits before and 6 after the decimal point.' });
    return z.NEVER;
  }
  return d.toFixed();
});

/** A decimal of zero or more. */
export const nonNegativeDecimal = decimal.refine((v) => !new Dec(v).isNegative(), { message: 'The value must be zero or greater.' });

/** A NUMERIC value as node-postgres returns it, without trailing zeros: "2.500000" → "2.5". */
export const plainDecimal = (value: string): string => new Dec(value).toFixed();

/** A BIGINT id from the database (node-postgres returns it as a string). */
export const idOf = (value: string | number): number => Number(value);

/** Equal decimals, compared exactly. */
export const sameDecimal = (a: string | undefined | null, b: string | undefined | null): boolean =>
  (a ?? null) === null || (b ?? null) === null ? (a ?? null) === (b ?? null) : new Dec(a!).equals(b!);
