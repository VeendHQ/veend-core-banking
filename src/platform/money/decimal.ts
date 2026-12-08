/**
 * The one decimal type for Fineract-Mod (N1, ADR-002).
 *
 * `Dec` is an isolated decimal.js constructor, so nothing else in the process can change its settings.
 * - 34 significant digits (IEEE 754 decimal128) for intermediate values; NUMERIC(19,6) needs 19.
 *   [A] InterestMath (P2) must confirm against the golden fixtures that this precision reproduces
 *   Fineract's MathContext results to the kobo.
 * - Never prints exponent notation, so `toString()` is always a plain decimal string.
 * - The default rounding mode only applies to operations that must round (division past 34 digits);
 *   money is rounded explicitly with a mode from the product or tenant configuration.
 */

import { Decimal } from 'decimal.js';

export const Dec = Decimal.clone({
  precision: 34,
  rounding: Decimal.ROUND_HALF_EVEN,
  toExpNeg: -9e15,
  toExpPos: 9e15
});

export type Dec = Decimal;

/** Values accepted where a decimal is expected. JS numbers only when they are safe integers. */
export type DecimalInput = Decimal | string | bigint | number;

export function toDec(value: DecimalInput, what = 'value'): Decimal {
  if (value instanceof Decimal) return new Dec(value);
  if (typeof value === 'bigint') return new Dec(value.toString());
  if (typeof value === 'number') {
    // N1: fractional JS numbers are binary floats; 0.1 is not 0.1. Integers (counts, days) are exact.
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`${what} must be a decimal string, Decimal or safe integer, got the float ${value}`);
    }
    return new Dec(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(trimmed)) {
      throw new TypeError(`${what} "${value}" is not a plain decimal number`);
    }
    return new Dec(trimmed);
  }
  throw new TypeError(`${what} has unsupported type ${typeof value}`);
}

/**
 * Rounding modes, named and numbered as java.math.RoundingMode, which is what Fineract stores
 * (e.g. c_configuration `rounding-mode` = 6 for HALF_EVEN). decimal.js uses the same ordinals.
 */
export const ROUNDING_MODES = {
  UP: Decimal.ROUND_UP,
  DOWN: Decimal.ROUND_DOWN,
  CEILING: Decimal.ROUND_CEIL,
  FLOOR: Decimal.ROUND_FLOOR,
  HALF_UP: Decimal.ROUND_HALF_UP,
  HALF_DOWN: Decimal.ROUND_HALF_DOWN,
  HALF_EVEN: Decimal.ROUND_HALF_EVEN
} as const;

export type RoundingMode = keyof typeof ROUNDING_MODES;

/** The platform default, as in Fineract's MoneyHelper. Products and tenants may override it. */
export const DEFAULT_ROUNDING_MODE: RoundingMode = 'HALF_EVEN';

export function roundingModeFromFineractId(id: number): RoundingMode {
  const entry = Object.entries(ROUNDING_MODES).find(([, ordinal]) => ordinal === id);
  if (!entry) throw new RangeError(`Unknown Fineract rounding mode id ${id}`);
  return entry[0] as RoundingMode;
}

export function fineractIdOfRoundingMode(mode: RoundingMode): number {
  return ROUNDING_MODES[mode];
}
