/**
 * Currency precision (data-architecture §2). Mirrors Fineract's MonetaryCurrency:
 * `digitsAfterDecimal` and `inMultiplesOf` (0 = no multiple rounding).
 *
 * The known currencies and their ISO minor units come from ./iso-currencies.ts. Each tenant's
 * `currency` table is seeded from the same list (Organisation, P1); a tenant chooses which currencies
 * are enabled, never their scale, so `Money` needs no tenant lookup.
 */

import { ISO_CURRENCIES } from './iso-currencies.js';

export interface Currency {
  readonly code: string;
  readonly digitsAfterDecimal: number;
  readonly inMultiplesOf: number;
}

const CODE = /^[A-Z]{3}$/;

export function defineCurrency(code: string, digitsAfterDecimal: number, inMultiplesOf = 0): Currency {
  if (!CODE.test(code)) throw new RangeError(`Currency code "${code}" must be three upper-case letters`);
  if (!Number.isInteger(digitsAfterDecimal) || digitsAfterDecimal < 0 || digitsAfterDecimal > 6) {
    // Storage is NUMERIC(19,6), so no currency can carry more than 6 decimals.
    throw new RangeError(`${code}: digitsAfterDecimal must be an integer from 0 to 6`);
  }
  if (!Number.isInteger(inMultiplesOf) || inMultiplesOf < 0) {
    throw new RangeError(`${code}: inMultiplesOf must be a non-negative integer`);
  }
  return Object.freeze({ code, digitsAfterDecimal, inMultiplesOf });
}

const known = new Map<string, Currency>(ISO_CURRENCIES.map((c) => [c.code, defineCurrency(c.code, c.digitsAfterDecimal)]));

export function currencyOf(code: string): Currency {
  const currency = known.get(code);
  if (!currency) throw new RangeError(`Unknown currency ${code}`);
  return currency;
}

/** Codes `currencyOf` knows, sorted. */
export function knownCurrencyCodes(): string[] {
  return [...known.keys()].sort();
}

export function sameCurrency(a: Currency, b: Currency): boolean {
  return a.code === b.code && a.digitsAfterDecimal === b.digitsAfterDecimal && a.inMultiplesOf === b.inMultiplesOf;
}
