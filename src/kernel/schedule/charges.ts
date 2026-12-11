/**
 * Charges in a schedule (BR-SCH-05), as Fineract 1.9.0 applies them to a new loan's schedule.
 *
 * - Due at disbursement: each charge's `LoanCharge.amount()` for a loan not yet saved. A percentage is
 *   `principal × (pct ÷ 100)` at 12 significant digits, then capped (min/max) and **not rounded**; the sum
 *   is period 0's fee, and the rounded sum starts the fee and repayment totals.
 * - Instalment fees: per period, from that period's principal, interest or both × pct ÷ 100 (12 digits),
 *   or the flat amount. The caps are not applied per instalment, as in Fineract's schedule generator.
 * - Specified-due-date charges: in the period whose (start, end] holds the due date (the first period
 *   includes its start). A percentage of the amount uses the scheduled principal; a percentage of the
 *   interest uses the loan's total interest, so those are added after every period is known.
 * - Each charge is added to the running period total with Fineract's `Money.plus`, which rounds the
 *   running sum. [A] Fineract iterates a HashSet, so with several charges on one period its order is not
 *   the request order; the order can only matter when sums land on a rounding tie.
 */

import { exact, type Decimal, type ScheduleArithmetic, ZERO } from './arithmetic.js';
import { isAfter, isBefore } from './dates.js';
import type { ScheduleCharge } from './types.js';

const isPercentage = (c: ScheduleCharge) => c.calculation !== 'FLAT';
const isPercentOfInterest = (c: ScheduleCharge) => c.calculation === 'PERCENT_OF_INTEREST' || c.calculation === 'PERCENT_OF_AMOUNT_AND_INTEREST';

/** Specified-due-date charges on interest, applied once total interest is known. */
export function isAppliedAfterSchedule(c: ScheduleCharge): boolean {
  return c.time === 'SPECIFIED_DUE_DATE' && isPercentOfInterest(c);
}

/** `LoanCharge.percentageOf`: value × (percentage ÷ 100), both steps at 12 digits; 0 unless value > 0. */
function percentageOf(math: ScheduleArithmetic, value: Decimal, percentage: string): Decimal {
  if (!value.greaterThan(0)) return ZERO;
  return math.mcMultiply(value, math.mcDivide(exact(percentage), 100));
}

/** Each charge due at disbursement and its amount, unrounded as Fineract computes it. */
export function disbursementChargeAmounts(
  math: ScheduleArithmetic,
  charges: readonly ScheduleCharge[],
  requestedPrincipal: Decimal
): { chargeId: number; amount: Decimal }[] {
  const amounts: { chargeId: number; amount: Decimal }[] = [];
  for (const c of charges) {
    if (c.time !== 'DISBURSEMENT') continue;
    if (!isPercentage(c)) {
      amounts.push({ chargeId: c.chargeId, amount: exact(c.amount) });
      continue;
    }
    let value = percentageOf(math, requestedPrincipal, c.amount);
    if (c.minCap !== undefined && value.lessThan(exact(c.minCap))) value = exact(c.minCap);
    else if (c.maxCap !== undefined && value.greaterThan(exact(c.maxCap))) value = exact(c.maxCap);
    amounts.push({ chargeId: c.chargeId, amount: value });
  }
  return amounts;
}

export interface PeriodBase {
  readonly start: string;
  readonly end: string;
  readonly principal: Decimal;
  readonly interest: Decimal;
  readonly isFirstPeriod: boolean;
}

export interface LoanBase {
  /** The principal scheduled. */
  readonly principal: Decimal;
  /** Interest so far (during the schedule) or in total (after it). */
  readonly interest: Decimal;
}

function isDueWithin(c: ScheduleCharge, p: PeriodBase): boolean {
  if (!c.dueDate) return false;
  const afterStart = p.isFirstPeriod ? !isBefore(c.dueDate, p.start) : isAfter(c.dueDate, p.start);
  return afterStart && !isAfter(c.dueDate, p.end);
}

/** `cumulativeFeeChargesDueWithin` (penalty = false) or `cumulativePenaltyChargesDueWithin` (true). */
export function chargesDueWithin(
  math: ScheduleArithmetic,
  charges: readonly ScheduleCharge[],
  penalty: boolean,
  period: PeriodBase,
  loan: LoanBase,
  instalmentFeesApply: boolean
): Decimal {
  let cumulative = ZERO;
  for (const c of charges) {
    if (c.penalty !== penalty || c.time === 'DISBURSEMENT') continue;
    if (c.time === 'INSTALMENT_FEE') {
      if (!instalmentFeesApply) continue;
      if (!isPercentage(c)) {
        cumulative = math.plus(cumulative, exact(c.amount));
        continue;
      }
      const base =
        c.calculation === 'PERCENT_OF_AMOUNT_AND_INTEREST'
          ? period.principal.plus(period.interest)
          : c.calculation === 'PERCENT_OF_INTEREST'
            ? period.interest
            : period.principal;
      cumulative = math.plus(cumulative, math.mcDivide(base.times(exact(c.amount)), 100));
      continue;
    }
    if (!isDueWithin(c, period)) continue;
    if (!isPercentage(c)) {
      cumulative = math.plus(cumulative, exact(c.amount));
      continue;
    }
    const base =
      c.calculation === 'PERCENT_OF_AMOUNT_AND_INTEREST'
        ? loan.principal.plus(loan.interest)
        : c.calculation === 'PERCENT_OF_INTEREST'
          ? loan.interest
          : loan.principal;
    cumulative = math.plus(cumulative, math.mcDivide(base.times(exact(c.amount)), 100));
  }
  return cumulative;
}
