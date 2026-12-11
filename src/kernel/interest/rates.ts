/**
 * Rate conversion: from the rate a product quotes to the rate one period, or one day, earns.
 *
 * Loans and savings in Fineract convert rates differently, and both ways are kept here so every engine
 * gets the same figures Fineract does:
 * - Loans (`LoanApplicationTerms`): annual rate ÷ periods in a year ÷ 100, each step under the schedule's
 *   12-digit `MathContext`.
 * - Savings (`SavingsAccount`, `EndOfDayBalance`): annual rate ÷ 100 under DECIMAL64, then × (1 ÷ days in
 *   the year), also under DECIMAL64.
 */

import { exact, MathContext, type Decimal, type DecimalLike } from './decimal.js';

export type RatePer = 'MONTH' | 'YEAR';

/** For the effective-rate conversions: 34 digits (`MathContext.DECIMAL128`), far past any money scale. */
const CONVERSION = new MathContext(34, 'HALF_EVEN');

function nonNegative(name: string, value: DecimalLike): Decimal {
  const d = exact(value);
  if (d.isNaN() || d.isNegative()) throw new RangeError(`${name} must not be negative, got ${String(value)}`);
  return d;
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer, got ${value}`);
  return value;
}

/** The nominal annual rate, in percent, for a rate quoted per month or per year (2% a month is 24). */
export function annualNominalRate(rate: DecimalLike, per: RatePer): Decimal {
  return nonNegative('rate', rate).times(per === 'MONTH' ? 12 : 1);
}

/**
 * Fineract's loan `ratePerPeriodInYear`: the fraction one rate period earns, `annual ÷ periods ÷ 100`, with
 * each division rounded under `mc` (the schedule passes its 12-digit context).
 */
export function ratePerPeriodInYear(annualRatePercent: DecimalLike, periodsInYear: number, mc: MathContext): Decimal {
  positiveInteger('periodsInYear', periodsInYear);
  return mc.divide(mc.divide(nonNegative('annualRatePercent', annualRatePercent), periodsInYear), 100);
}

/** Fineract's savings `getEffectiveInterestRateAsFraction`: `annual ÷ 100` under DECIMAL64. */
export function rateAsFraction(annualRatePercent: DecimalLike, mc: MathContext = MathContext.DECIMAL64): Decimal {
  return mc.divide(nonNegative('annualRatePercent', annualRatePercent), 100);
}

/** The savings daily rate: `fraction × (1 ÷ daysInYear)`, both steps under DECIMAL64 (`EndOfDayBalance`). */
export function dailyRate(rateFraction: DecimalLike, daysInYear: number, mc: MathContext = MathContext.DECIMAL64): Decimal {
  positiveInteger('daysInYear', daysInYear);
  return mc.multiply(nonNegative('rateFraction', rateFraction), mc.divide(1, daysInYear));
}

/** The simple rate for `days` days: the daily rate × days, under DECIMAL64 (`EndOfDayBalance`). */
export function rateForDays(
  rateFraction: DecimalLike,
  days: number,
  daysInYear: number,
  mc: MathContext = MathContext.DECIMAL64
): Decimal {
  if (!Number.isInteger(days) || days < 0) throw new RangeError(`days must be a non-negative integer, got ${days}`);
  return mc.multiply(dailyRate(rateFraction, daysInYear, mc), days);
}

/**
 * The effective annual rate of a nominal annual rate compounded `compoundingsPerYear` times:
 * `(1 + r/n)^n − 1`, as fractions. For disclosures and comparisons; no Fineract figure depends on it.
 */
export function effectiveAnnualRate(nominalFraction: DecimalLike, compoundingsPerYear: number): Decimal {
  const n = positiveInteger('compoundingsPerYear', compoundingsPerYear);
  const perPeriod = CONVERSION.divide(nonNegative('nominalFraction', nominalFraction), n);
  return exact(CONVERSION.add(1, perPeriod).pow(n)).minus(1).toSignificantDigits(CONVERSION.precision);
}

/** The inverse of `effectiveAnnualRate`: `n × ((1 + e)^(1/n) − 1)`, as fractions. */
export function nominalAnnualRate(effectiveFraction: DecimalLike, compoundingsPerYear: number): Decimal {
  const n = positiveInteger('compoundingsPerYear', compoundingsPerYear);
  const root = exact(CONVERSION.add(1, nonNegative('effectiveFraction', effectiveFraction)).pow(exact(1).dividedBy(n)));
  return root.minus(1).times(n).toSignificantDigits(CONVERSION.precision);
}
