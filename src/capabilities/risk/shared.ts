/** Helpers the credit-risk commands share: ids and exact decimals (as lending's, which risk cannot import). */

import { z } from 'zod';
import { EntityNotFoundError } from '../../platform/commands/errors.js';
import { Dec } from '../../platform/money/index.js';

/** An entity id: a positive integer. */
export const entityId = z.number().int().positive();

const DECIMAL = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

/** A decimal from a JSON number or an exact string, as an exact plain string that fits NUMERIC(19,6). */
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

/** Fineract's error for an unknown loan product. */
export function loanProductNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.loanproduct.id.invalid', `Loan product with identifier ${id} does not exist`, id);
}
