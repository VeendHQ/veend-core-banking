/**
 * Currency precision (data-architecture §2). Mirrors Fineract's MonetaryCurrency:
 * `digitsAfterDecimal` and `inMultiplesOf` (0 = no multiple rounding).
 *
 * The Organisation module (P1, `/currencies`) will load each tenant's currencies from its schema.
 * Until then this module holds the ISO defaults the platform needs.
 */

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

const known = new Map<string, Currency>(
  [defineCurrency('NGN', 2), defineCurrency('USD', 2), defineCurrency('EUR', 2), defineCurrency('GBP', 2)].map((c) => [
    c.code,
    c
  ])
);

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
