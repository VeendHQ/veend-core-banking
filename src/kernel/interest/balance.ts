/**
 * Interest on balances: a port of Fineract 1.9.0's savings interest arithmetic (`EndOfDayBalance`,
 * `DailyCompoundingPeriod`, `MonthlyCompoundingPeriod` and the accumulation in `PostingPeriod`).
 *
 * The deposit engines decide the periods (which days form a compounding period and a posting period) and
 * turn transactions into balances; this module does the arithmetic on what they hand it. Its quirks are
 * Fineract's, kept on purpose so migrated savings and fixed deposits earn the same kobo (ADR-009):
 * - Each balance's interest is rounded to 9 decimal places with the tenant's rounding mode; the unrounded
 *   result is what compounds. Only the posting period's total is rounded to the currency.
 * - Daily compounding raises `1 + daily rate` to the number of days in a `double`, as Fineract does.
 * - A balance below the minimum for interest earns nothing. A negative balance earns overdraft interest
 *   only when it is more overdrawn than the overdraft minimum.
 * - The average daily balance is rounded to 9 places before the rate applies.
 */

import type { RoundingMode } from '../../platform/money/index.js';
import { exact, fromDouble, MathContext, setScale, ZERO, type Decimal, type DecimalLike } from './decimal.js';
import { rateForDays } from './rates.js';

const MC = MathContext.DECIMAL64;
const SCALE = 9;

export type InterestCalculationMethod = 'DAILY_BALANCE' | 'AVERAGE_DAILY_BALANCE';

/** How a deposit product earns interest. Rates are fractions (5% is 0.05, from `rateAsFraction`). */
export interface BalanceInterestRule {
  readonly rateFraction: DecimalLike;
  readonly daysInYear: number;
  /** The smallest balance that earns interest. Default 0. */
  readonly minBalance?: DecimalLike;
  /** The rate an overdrawn balance is charged, as a fraction. Default 0. */
  readonly overdraftRateFraction?: DecimalLike;
  /** How far overdrawn a balance must be before it is charged. Default 0. */
  readonly minOverdraft?: DecimalLike;
  /** The tenant's rounding mode (Fineract's `MoneyHelper.getRoundingMode()`). Default HALF_EVEN. */
  readonly rounding?: RoundingMode;
}

/** A balance held unchanged at the end of each of `days` consecutive days. */
export interface DayBalance {
  readonly amount: DecimalLike;
  readonly days: number;
}

interface Resolved {
  readonly rate: Decimal;
  readonly daysInYear: number;
  readonly minBalance: Decimal;
  readonly overdraftRate: Decimal;
  readonly minOverdraft: Decimal;
  readonly rounding: RoundingMode;
}

function resolve(rule: BalanceInterestRule): Resolved {
  return {
    rate: exact(rule.rateFraction),
    daysInYear: rule.daysInYear,
    minBalance: exact(rule.minBalance ?? 0),
    overdraftRate: exact(rule.overdraftRateFraction ?? 0),
    minOverdraft: exact(rule.minOverdraft ?? 0),
    rounding: rule.rounding ?? 'HALF_EVEN'
  };
}

function checkDays(days: number): void {
  if (!Number.isInteger(days) || days < 0) throw new RangeError(`days must be a non-negative integer, got ${days}`);
}

/** The rate a balance earns, or undefined when it earns nothing (below a minimum). */
function applicableRate(balance: Decimal, r: Resolved): Decimal | undefined {
  if (!balance.isNegative()) return balance.greaterThanOrEqualTo(r.minBalance) ? r.rate : undefined;
  return balance.lessThan(r.minOverdraft.negated()) ? r.overdraftRate : undefined;
}

/**
 * `calculateInterestOnBalance`: simple interest on `balance + interestToCompound` for `balance.days` days,
 * rounded to 9 places. Overdrawn balances give a negative amount (interest charged).
 */
export function simpleInterest(balance: DayBalance, rule: BalanceInterestRule, interestToCompound: DecimalLike = ZERO): Decimal {
  checkDays(balance.days);
  const r = resolve(rule);
  const real = exact(balance.amount).plus(exact(interestToCompound));
  const rate = applicableRate(real, r);
  if (rate === undefined) return setScale(0, SCALE, r.rounding);
  return setScale(MC.multiply(real, rateForDays(rate, balance.days, r.daysInYear)), SCALE, r.rounding);
}

/**
 * `calculateInterestOnBalanceAndInterest`: interest compounded daily on `balance + interestToCompound`
 * over `balance.days` days, `PV × (1 + rate/daysInYear)^days − PV`. The power is taken in a double.
 */
export function compoundInterest(balance: DayBalance, rule: BalanceInterestRule, interestToCompound: DecimalLike = ZERO): Decimal {
  checkDays(balance.days);
  const r = resolve(rule);
  const present = exact(balance.amount).plus(exact(interestToCompound));
  const rate = applicableRate(present, r);
  if (rate === undefined) return setScale(present, SCALE, r.rounding).minus(present);
  const onePlusDaily = exact(1).plus(rate.times(MC.divide(1, r.daysInYear)));
  const powered = fromDouble(Math.pow(onePlusDaily.toNumber(), balance.days));
  return setScale(MC.multiply(present, powered), SCALE, r.rounding).minus(present);
}

/** `cumulativeBalance`: `(balance + interestToCompound) × days`, under DECIMAL64, rounded to 9 places. */
export function cumulativeBalance(balance: DayBalance, interestToCompound: DecimalLike, rounding: RoundingMode = 'HALF_EVEN'): Decimal {
  checkDays(balance.days);
  return setScale(MC.multiply(exact(balance.amount).plus(exact(interestToCompound)), balance.days), SCALE, rounding);
}

/**
 * The average daily balance over the balances given (`calculateUsingAverageDailyBalanceMethod`), and the
 * simple interest it earns over all their days. Zero when the balances sum to zero.
 */
export function averageDailyBalanceInterest(
  balances: readonly DayBalance[],
  rule: BalanceInterestRule,
  interestToCompound: DecimalLike = ZERO
): { readonly averageBalance: Decimal; readonly days: number; readonly interest: Decimal } {
  const r = resolve(rule);
  let cumulative = ZERO;
  let days = 0;
  for (const balance of balances) {
    cumulative = cumulative.plus(cumulativeBalance(balance, interestToCompound, r.rounding));
    days += balance.days;
  }
  if (cumulative.isZero() || days === 0) return { averageBalance: ZERO, days, interest: ZERO };
  const averageBalance = setScale(MC.divide(cumulative, days), SCALE, r.rounding);
  const rate = applicableRate(averageBalance, r);
  const interest =
    rate === undefined ? ZERO : setScale(MC.multiply(averageBalance, rateForDays(rate, days, r.daysInYear)), SCALE, r.rounding);
  return { averageBalance, days, interest };
}

export type CompoundingFrequency = 'DAILY' | 'MONTHLY' | 'QUARTERLY' | 'BI_ANNUAL' | 'ANNUAL';

/**
 * The unrounded interest one compounding period earns (`CompoundingPeriod.calculateInterest`).
 * - Daily compounding compounds day by day: each balance's interest is added to what the next one earns
 *   on, whatever the calculation method (Fineract's `DailyCompoundingPeriod` ignores it).
 * - Otherwise the daily-balance method sums simple interest per balance, and the average-daily-balance
 *   method applies simple interest to the period's average. Either way the interest compounded in earlier
 *   periods (`interestToCompound`) earns too.
 */
export function compoundingPeriodInterest(input: {
  readonly balances: readonly DayBalance[];
  readonly method: InterestCalculationMethod;
  readonly compounding: CompoundingFrequency;
  readonly rule: BalanceInterestRule;
  readonly interestToCompound?: DecimalLike;
}): Decimal {
  const { balances, method, compounding, rule } = input;
  const carried = exact(input.interestToCompound ?? ZERO);
  if (compounding === 'DAILY') {
    const rounding = rule.rounding ?? 'HALF_EVEN';
    let toCompound = carried;
    let earned = ZERO;
    for (const balance of balances) {
      const interest = compoundInterest(balance, rule, toCompound);
      toCompound = setScale(MC.add(toCompound, interest), SCALE, rounding);
      earned = earned.plus(interest);
    }
    return earned;
  }
  if (method === 'AVERAGE_DAILY_BALANCE') return averageDailyBalanceInterest(balances, rule, carried).interest;
  return balances.reduce((sum, balance) => sum.plus(simpleInterest(balance, rule, carried)), ZERO);
}

/** Interest earned but not yet compounded, and interest already compounded (`CompoundInterestValues`). */
export interface CompoundingState {
  readonly compounded: Decimal;
  readonly uncompounded: Decimal;
}

export const NO_COMPOUNDING_YET: CompoundingState = { compounded: ZERO, uncompounded: ZERO };

/**
 * One posting period (`PostingPeriod.calculateInterest`): each compounding period earns on the interest
 * compounded so far; at the end of a compounding period its interest joins the compounded amount. Returns
 * the period's unrounded interest (round it to the currency to post it) and the state for the next period.
 */
export function postingPeriodInterest(input: {
  readonly compoundingPeriods: readonly { readonly balances: readonly DayBalance[]; readonly compoundsAtEnd: boolean }[];
  readonly method: InterestCalculationMethod;
  readonly compounding: CompoundingFrequency;
  readonly rule: BalanceInterestRule;
  readonly state?: CompoundingState;
}): { readonly interest: Decimal; readonly state: CompoundingState } {
  let { compounded, uncompounded } = input.state ?? NO_COMPOUNDING_YET;
  let interest = ZERO;
  for (const period of input.compoundingPeriods) {
    const earned = compoundingPeriodInterest({
      balances: period.balances,
      method: input.method,
      compounding: input.compounding,
      rule: input.rule,
      interestToCompound: compounded
    });
    uncompounded = uncompounded.plus(earned);
    if (period.compoundsAtEnd) {
      compounded = compounded.plus(uncompounded);
      uncompounded = ZERO;
    }
    interest = interest.plus(earned);
  }
  return { interest, state: { compounded, uncompounded } };
}
