/**
 * The schedule generator (FR-SCH-01..07): a port of Fineract 1.9.0's cumulative generators
 * (`AbstractCumulativeLoanScheduleGenerator`, `CumulativeFlatInterestLoanScheduleGenerator`,
 * `CumulativeDecliningBalanceInterestLoanScheduleGenerator`) and `LoanApplicationTerms`, for a new
 * individual loan: one disbursement, no interest recalculation, no down payment, no term variations.
 *
 * Fineract's quirks are kept on purpose, because veend-tenant's figures and the migrated loans come from
 * it (ADR-009, ADR-012):
 * - FLAT interest is charged over `loanTermFrequency` periods and averaged over the instalments that pay
 *   interest. The last instalment absorbs rounding; a negative last-period interest adjustment is doubled
 *   (`adjustInterestIfLastRepaymentPeriod` adds the adjusted amount to itself).
 * - The EMI is computed once, in doubles, at the rate for one whole repayment period (30-day months for
 *   DAILY interest), and rounded to `installmentAmountInMultiplesOf` when the product sets it. With DAILY
 *   interest at a high rate, a 31-day month's interest can exceed it, making that period's principal
 *   negative; Fineract only avoids this with "recover interest first when greater than EMI", not offered.
 * - With `daysInYear` ACTUAL, daily interest uses 365 days, leap years included (Fineract 1.9's cumulative
 *   generators; the 366-day handling is in its interest-recalculation engine, not used here).
 * - Interest deferred by interest-payment grace is carried to the first period after it (declining
 *   balance; flat with equal principal) or averaged out (flat with equal instalments). Interest-free
 *   periods charge none. Interest still deferred at the end goes on the last instalment.
 * - The first period's interest runs from one period before the first due date, not from the
 *   disbursement date (`calculateInterestStartDateForPeriod`); it matters for DAILY and partial periods.
 * - If rounding repays the principal early, the schedule ends early; it never collects more principal.
 */

import { REPAYMENT_RESCHEDULE_TYPES } from '../organisation/contract.js';
import { exact, fromDouble, pmtDouble, roundToMultipleDouble, ScheduleArithmetic, ZERO, type Decimal } from './arithmetic.js';
import { chargesDueWithin, disbursementCharges, isAppliedAfterSchedule } from './charges.js';
import { assertDate, daysBetween, isAfter, isBefore, monthsBetween, plus, plusMonths, weeksBetween, adjustToSeedDay } from './dates.js';
import { DueDates } from './due-dates.js';
import type { LoanSchedule, RepaymentPeriod, ScheduleCharge, ScheduleOptions, ScheduleTerms } from './types.js';

export type ScheduleErrorCode = 'INVALID_TERMS' | 'DUE_DATE_BEFORE_PERIOD_START' | 'DOES_NOT_CONVERGE';

export class ScheduleError extends Error {
  readonly name = 'ScheduleError';
  constructor(
    readonly code: ScheduleErrorCode,
    message: string
  ) {
    super(message);
  }
}

const PERIODS_PER_YEAR = { DAYS: 365, WEEKS: 52, MONTHS: 12 } as const;

interface PrincipalInterest {
  principal: Decimal;
  interest: Decimal;
  /** Interest deferred by interest-payment grace, still to collect. */
  carried: Decimal;
}

function checkTerms(t: ScheduleTerms): void {
  const fail = (why: string): never => {
    throw new ScheduleError('INVALID_TERMS', why);
  };
  const count = (v: number, min: number, what: string) => {
    if (!Number.isSafeInteger(v) || v < min) fail(`${what} must be an integer of at least ${min}`);
  };
  count(t.numberOfRepayments, 1, 'numberOfRepayments');
  count(t.repaymentEvery, 1, 'repaymentEvery');
  count(t.loanTermFrequency, 1, 'loanTermFrequency');
  count(t.grace.principalPayment, 0, 'grace.principalPayment');
  count(t.grace.interestPayment, 0, 'grace.interestPayment');
  count(t.grace.interestCharged, 0, 'grace.interestCharged');
  count(t.currency.digits, 0, 'currency.digits');
  count(t.currency.inMultiplesOf, 0, 'currency.inMultiplesOf');
  if (t.currency.digits > 6) fail('currency.digits must be at most 6');
  if (!exact(t.principal).greaterThan(0)) fail('principal must be greater than 0');
  if (exact(t.interestRatePerPeriod).isNegative()) fail('interestRatePerPeriod must not be negative');
  assertDate(t.expectedDisbursementDate);
  if (t.repaymentsStartingFromDate) {
    assertDate(t.repaymentsStartingFromDate);
    if (isBefore(t.repaymentsStartingFromDate, t.expectedDisbursementDate)) fail('repaymentsStartingFromDate is before the disbursement date');
  }
  if (t.grace.principalPayment >= t.numberOfRepayments) fail('Principal grace must leave at least one instalment that repays principal');
  if (t.interestMethod === 'FLAT' && t.amortization === 'EQUAL_INSTALLMENTS' && t.grace.interestPayment + t.grace.interestCharged >= t.numberOfRepayments) {
    fail('Interest grace must leave at least one instalment that pays interest');
  }
}

/** `LoanApplicationTerms` for one schedule: the terms plus the state Fineract keeps on it while generating. */
class Terms {
  readonly math: ScheduleArithmetic;
  readonly principal: Decimal;
  readonly annualRate: Decimal;
  readonly n: number;
  readonly principalGrace: ReadonlySet<number>;
  readonly interestGrace: ReadonlySet<number>;
  readonly multiples: number | undefined;
  totalInterestDue: Decimal = ZERO;
  fixedEmi: Decimal | undefined;
  fixedPrincipal: Decimal | undefined;

  constructor(
    readonly t: ScheduleTerms,
    readonly dates: DueDates,
    readonly loanEndDate: string
  ) {
    this.math = new ScheduleArithmetic(t.currency, t.rounding);
    this.principal = this.math.of(exact(t.principal));
    this.annualRate = exact(t.interestRatePerPeriod).times(t.interestRatePer === 'MONTH' ? 12 : 1);
    this.n = t.numberOfRepayments;
    const range = (count: number) => new Set(Array.from({ length: count }, (_, i) => i + 1));
    this.principalGrace = range(t.grace.principalPayment);
    this.interestGrace = range(t.grace.interestPayment);
    this.multiples = t.installmentAmountInMultiplesOf && t.installmentAmountInMultiplesOf > 0 ? t.installmentAmountInMultiplesOf : undefined;
  }

  isInterestFree(period: number): boolean {
    return period > 0 && period <= this.t.grace.interestCharged;
  }

  /** `calculatePeriodsInOneYear`. */
  periodsInOneYear(): number {
    const { repaymentFrequency, daysInYear, interestCalculationPeriod } = this.t;
    let ppy: number = repaymentFrequency === 'DAYS' && daysInYear !== 'ACTUAL' ? daysInYear : PERIODS_PER_YEAR[repaymentFrequency];
    if (interestCalculationPeriod === 'DAILY') ppy = daysInYear !== 'ACTUAL' ? daysInYear : PERIODS_PER_YEAR.DAYS;
    return ppy;
  }

  /** `calculatePeriodsBetweenDates`: whole periods plus the fraction of the next, the fraction in doubles. */
  periodsBetweenDates(start: string, end: string): Decimal {
    switch (this.t.repaymentFrequency) {
      case 'DAYS':
        return fromDouble(daysBetween(start, end));
      case 'WEEKS': {
        const weeks = weeksBetween(start, end);
        const left = daysBetween(plus(start, 'WEEKS', weeks), end);
        return exact(weeks).plus(fromDouble(left / 7));
      }
      case 'MONTHS': {
        const months = monthsBetween(start, end);
        const from = adjustToSeedDay(plusMonths(start, months), this.dates.firstDueDate, 'MONTHS');
        const to = adjustToSeedDay(plusMonths(start, months + 1), this.dates.firstDueDate, 'MONTHS');
        return exact(months).plus(fromDouble(daysBetween(from, end) / daysBetween(from, to)));
      }
    }
  }

  /** `calculatePeriodsInLoanTerm` (FLAT). */
  private periodsInLoanTerm(): Decimal {
    if (this.t.interestCalculationPeriod === 'DAILY') return exact(daysBetween(this.t.expectedDisbursementDate, this.loanEndDate));
    if (this.t.allowPartialPeriodInterest) return this.periodsBetweenDates(this.t.expectedDisbursementDate, this.loanEndDate);
    return exact(this.t.loanTermFrequency);
  }

  /** `calculateTotalFlatInterestDueWithoutGrace`. */
  totalFlatInterestWithoutGrace(): Decimal {
    const { math } = this;
    const rate = math.mcDivide(math.mcDivide(this.annualRate, this.periodsInOneYear()), 100).times(this.periodsInLoanTerm());
    return math.multiplyRetainScale(this.principal, rate);
  }

  /** `flatInterestPerInstallment`. */
  flatInterestPerInstallment(total: Decimal): Decimal {
    return this.math.dividedBy(total, this.n);
  }

  /** `calculateTotalInterestCharged` (FLAT; zero for declining balance). */
  totalInterestCharged(): Decimal {
    if (this.t.interestMethod !== 'FLAT') return ZERO;
    const total = this.totalFlatInterestWithoutGrace();
    const perInstallment = this.flatInterestPerInstallment(total);
    return this.math.minus(total, this.math.multiplyRetainScale(perInstallment, this.t.grace.interestCharged));
  }

  remainingInterestPeriods(elapsed: number): number {
    const inGrace = [...this.interestGrace].filter((g) => g > elapsed).length;
    return this.n - elapsed - inGrace - this.t.grace.interestCharged;
  }

  remainingPrincipalPeriods(elapsed: number): number {
    return this.n - elapsed - [...this.principalGrace].filter((g) => g > elapsed).length;
  }

  /** `periodicInterestRate`. */
  periodicRate(start: string, end: string, forPmt: boolean, daysInMonth: 'ACTUAL' | 30): Decimal {
    const { math, t } = this;
    const ppy = this.periodsInOneYear();
    const periodsInTerm = forPmt
      ? exact(t.repaymentEvery)
      : t.interestCalculationPeriod === 'DAILY' || t.allowPartialPeriodInterest
        ? this.periodsBetweenDates(start, end)
        : exact(t.repaymentEvery);
    const perPeriodInYear = math.mcDivide(math.mcDivide(this.annualRate, ppy), 100);
    if (t.interestCalculationPeriod === 'SAME_AS_REPAYMENT_PERIOD') return perPeriodInYear.times(periodsInTerm);
    let days = exact(daysBetween(start, end));
    if (t.repaymentFrequency === 'MONTHS' && daysInMonth === 30) days = math.mcMultiply(periodsInTerm, 30);
    return math.mcMultiply(perPeriodInYear, days);
  }

  /** `pmtForInstallment`: the fixed EMI, computed once. */
  emi(balance: Decimal, periodNumber: number): Decimal {
    const { math } = this;
    if (this.fixedEmi === undefined) {
      const start = `${this.t.expectedDisbursementDate.slice(0, 8)}01`;
      const end = plus(start, this.t.repaymentFrequency, this.t.repaymentEvery);
      const rate = this.periodicRate(start, end, true, 30);
      let paymentDouble = pmtDouble(rate.toNumber(), this.remainingPrincipalPeriods(periodNumber - 1), balance.toNumber());
      if (this.multiples !== undefined) paymentDouble = roundToMultipleDouble(paymentDouble, this.multiples);
      this.fixedEmi = fromDouble(paymentDouble);
    }
    return math.of(fromDouble(this.fixedEmi.toNumber()));
  }

  adjustPrincipalIfLastPeriod(principalForPeriod: Decimal, cumulative: Decimal, period: number): Decimal {
    const { math } = this;
    const remaining = math.minus(this.principal, cumulative);
    if (remaining.isNegative()) return math.minus(principalForPeriod, remaining.abs());
    if (period === this.n) {
      const difference = math.minus(cumulative, this.principal);
      if (difference.isNegative()) return math.plus(principalForPeriod, difference.abs());
      if (difference.greaterThan(0)) return math.minus(principalForPeriod, difference);
    }
    return principalForPeriod;
  }

  adjustInterestIfLastPeriod(interestForPeriod: Decimal, cumulative: Decimal, totalDue: Decimal, period: number): Decimal {
    const { math } = this;
    let adjusted = interestForPeriod;
    const remaining = math.minus(totalDue, cumulative);
    if (remaining.isNegative()) adjusted = math.minus(interestForPeriod, remaining.abs());
    else if (period === this.n) {
      const difference = math.minus(cumulative, totalDue);
      if (difference.isNegative()) adjusted = math.plus(interestForPeriod, difference.abs());
      else if (difference.greaterThan(0)) adjusted = math.minus(interestForPeriod, difference);
    }
    if (adjusted.isNegative()) adjusted = math.plus(adjusted, adjusted);
    return adjusted;
  }
}

/** FLAT: `calculateTotalInterestForPeriod` + `calculateTotalPrincipalPerPeriodWithoutGrace` + last-period adjustments. */
function flatPeriod(terms: Terms, period: number, cumulativePrincipal: Decimal, cumulativeInterest: Decimal, carried: Decimal): PrincipalInterest {
  const { math, t } = terms;
  const total = terms.totalFlatInterestWithoutGrace();
  const perInstallment = terms.flatInterestPerInstallment(total);
  let interestForPeriod = ZERO;
  let carriedAfter = carried;

  if (t.amortization === 'EQUAL_INSTALLMENTS') {
    if (!terms.interestGrace.has(period) && !terms.isInterestFree(period)) {
      const free = math.multipliedBy(perInstallment, t.grace.interestCharged);
      interestForPeriod = math.dividedBy(math.minus(total, free), terms.remainingInterestPeriods(0));
      if (terms.interestGrace.size > 0) {
        const elapsed = Math.max(0, ...[...terms.interestGrace].filter((g) => g < period));
        if (elapsed > 0) interestForPeriod = math.dividedBy(terms.totalInterestDue, terms.remainingInterestPeriods(elapsed));
      }
    }
  } else {
    interestForPeriod = perInstallment;
    if (terms.interestGrace.has(period)) {
      carriedAfter = math.plus(carried, interestForPeriod);
      interestForPeriod = ZERO;
    } else if (terms.isInterestFree(period)) {
      interestForPeriod = ZERO;
    } else if (period === t.grace.interestPayment + 1) {
      interestForPeriod = math.plus(carried, interestForPeriod);
      carriedAfter = ZERO;
    }
  }

  let principalForPeriod = math.dividedBy(terms.principal, terms.remainingPrincipalPeriods(0));
  if (terms.principalGrace.has(period)) principalForPeriod = ZERO;
  if (terms.multiples !== undefined) {
    const rounded = math.roundToMultiplesOf(principalForPeriod, terms.multiples);
    principalForPeriod = math.minus(math.plus(rounded, math.roundToMultiplesOf(interestForPeriod, terms.multiples)), interestForPeriod);
  }

  const principalToDate = math.plus(cumulativePrincipal, principalForPeriod);
  const interestToDate = math.plus(cumulativeInterest, interestForPeriod);
  return {
    principal: terms.adjustPrincipalIfLastPeriod(principalForPeriod, principalToDate, period),
    interest: terms.adjustInterestIfLastPeriod(interestForPeriod, interestToDate, terms.totalInterestDue, period),
    carried: carriedAfter
  };
}

/** DECLINING_BALANCE: interest on the outstanding balance, principal from the EMI or the fixed principal. */
function decliningPeriod(
  terms: Terms,
  period: number,
  cumulativePrincipal: Decimal,
  carried: Decimal,
  balance: Decimal,
  start: string,
  end: string
): PrincipalInterest {
  const { math, t } = terms;
  const before = math.multiplyRetainScale(balance, terms.periodicRate(start, end, false, t.daysInMonth));
  let after = before;
  if (terms.interestGrace.has(period) || terms.isInterestFree(period)) after = ZERO;

  let interestForInstallment = after;
  let carriedAfter = carried;
  if (after.greaterThan(0)) {
    interestForInstallment = math.plus(carried, after);
    carriedAfter = ZERO;
  } else if (terms.isInterestFree(period)) {
    interestForInstallment = ZERO;
  } else {
    carriedAfter = math.plus(carried, before);
  }

  // The interest of this period alone, without what grace carried into it.
  const ownInterest = interestForInstallment.greaterThan(0) ? math.minus(interestForInstallment, carried) : math.minus(carriedAfter, carried);

  let principalForPeriod: Decimal;
  if (t.amortization === 'EQUAL_INSTALLMENTS') {
    principalForPeriod = math.minus(terms.emi(balance, period), ownInterest);
  } else {
    principalForPeriod = math.of(terms.fixedPrincipal ?? ZERO);
  }
  if (terms.principalGrace.has(period)) principalForPeriod = ZERO;

  const principalToDate = math.plus(cumulativePrincipal, principalForPeriod);
  return {
    principal: terms.adjustPrincipalIfLastPeriod(principalForPeriod, principalToDate, period),
    interest: interestForInstallment,
    carried: carriedAfter
  };
}

/**
 * Generate the repayment schedule for a new loan. Pure and deterministic: the same inputs always give
 * the same schedule (BR-SCH-07).
 */
export function generateSchedule(t: ScheduleTerms, charges: readonly ScheduleCharge[] = [], options: ScheduleOptions = {}): LoanSchedule {
  checkTerms(t);
  for (const c of charges) {
    if (c.time === 'SPECIFIED_DUE_DATE') {
      if (!c.dueDate) throw new ScheduleError('INVALID_TERMS', `Charge ${c.chargeId} is due on a specified date but has none`);
      assertDate(c.dueDate);
    }
  }

  const workingDays = options.calendar?.workingDays;
  const extendDaily = !!workingDays?.extendTermForDailyRepayments && t.repaymentFrequency === 'DAYS' && t.repaymentEvery === 1;
  const dates = new DueDates(
    t.repaymentFrequency,
    t.repaymentEvery,
    t.expectedDisbursementDate,
    t.repaymentsStartingFromDate,
    options.calendar,
    options.applyHolidays ?? false,
    extendDaily ? REPAYMENT_RESCHEDULE_TYPES.MOVE_TO_NEXT_WORKING_DAY : undefined
  );
  const terms = new Terms(t, dates, dates.lastDueDate(t.numberOfRepayments));
  const { math } = terms;

  const duringSchedule = charges.filter((c) => !isAppliedAfterSchedule(c));
  const afterSchedule = charges.filter(isAppliedAfterSchedule);
  const atDisbursement = disbursementCharges(math, charges, exact(t.principal));

  let totalFees = math.of(atDisbursement);
  let totalPenalties = ZERO;
  let totalRepaymentExpected = math.of(atDisbursement);
  let outstanding = terms.principal;

  if (t.interestMethod === 'FLAT') terms.totalInterestDue = terms.totalInterestCharged();

  const firstDueDate = dates.next(t.expectedDisbursementDate, true);
  const idealDisbursementDate = dates.idealDisbursementDate();
  if (t.amortization === 'EQUAL_INSTALLMENTS') {
    if (t.interestMethod === 'DECLINING_BALANCE') terms.fixedEmi = terms.emi(outstanding, Math.max(1, t.grace.principalPayment + 1));
  } else {
    terms.fixedPrincipal = math.dividedBy(outstanding, terms.remainingPrincipalPeriods(0));
  }

  const periods: Array<{ -readonly [K in keyof RepaymentPeriod]: RepaymentPeriod[K] }> = [];
  let periodStart = t.expectedDisbursementDate;
  let actualDate = t.expectedDisbursementDate;
  let isFirst = true;
  let cumulativePrincipal = ZERO;
  let cumulativeInterest = ZERO;
  let carried = ZERO;
  let loanTermInDays = 0;
  const maxPeriods = t.numberOfRepayments * 3 + 10;

  while (!outstanding.isZero()) {
    const period = periods.length + 1;
    if (period > maxPeriods) throw new ScheduleError('DOES_NOT_CONVERGE', `The schedule did not repay the principal within ${maxPeriods} periods`);

    const adjusted = dates.adjust(dates.next(actualDate, isFirst));
    actualDate = adjusted.actualDate;
    isFirst = false;
    const dueDate = dates.adjust(adjusted.scheduleDate).scheduleDate;
    const interestStart =
      (isBefore(periodStart, idealDisbursementDate) || isBefore(periodStart, firstDueDate)) && periodStart === t.expectedDisbursementDate
        ? idealDisbursementDate
        : periodStart;
    loanTermInDays += daysBetween(periodStart, dueDate);
    if (isAfter(periodStart, dueDate)) {
      throw new ScheduleError('DUE_DATE_BEFORE_PERIOD_START', `Due date ${dueDate} is before the period start ${periodStart}`);
    }
    if (extendDaily) actualDate = dueDate;

    const parts =
      t.interestMethod === 'FLAT'
        ? flatPeriod(terms, period, cumulativePrincipal, cumulativeInterest, carried)
        : decliningPeriod(terms, period, cumulativePrincipal, carried, outstanding, interestStart, dueDate);
    carried = parts.carried;
    let principalDue = parts.principal;
    const interestDue = parts.interest;

    outstanding = math.minus(outstanding, principalDue);
    if (outstanding.isNegative()) {
      principalDue = math.plus(principalDue, outstanding);
      outstanding = ZERO;
    }

    const base = { start: periodStart, end: dueDate, principal: principalDue, interest: interestDue, isFirstPeriod: period === 1 };
    const loan = { principal: terms.principal, interest: cumulativeInterest };
    const fee = chargesDueWithin(math, duringSchedule, false, base, loan, true);
    const penalty = chargesDueWithin(math, duringSchedule, true, base, loan, true);
    totalFees = math.plus(totalFees, fee);
    totalPenalties = math.plus(totalPenalties, penalty);
    const total = math.plus(math.plus(math.plus(principalDue, interestDue), fee), penalty);

    periods.push({
      period,
      fromDate: periodStart,
      dueDate,
      daysInPeriod: daysBetween(periodStart, dueDate),
      principal: principalDue,
      interest: interestDue,
      fee,
      penalty,
      total,
      balanceOutstanding: outstanding
    });
    cumulativePrincipal = math.plus(cumulativePrincipal, principalDue);
    totalRepaymentExpected = math.plus(totalRepaymentExpected, total);
    cumulativeInterest = math.plus(cumulativeInterest, interestDue);
    periodStart = dueDate;
  }

  const last = periods[periods.length - 1];
  if (carried.greaterThan(0)) {
    last.interest = math.plus(last.interest, carried);
    last.total = math.plus(last.total, carried);
    totalRepaymentExpected = math.plus(totalRepaymentExpected, carried);
    cumulativeInterest = math.plus(cumulativeInterest, carried);
  }

  if (afterSchedule.length > 0) {
    const loan = { principal: terms.principal, interest: cumulativeInterest };
    for (const p of periods) {
      const base = { start: p.fromDate, end: p.dueDate, principal: p.principal, interest: p.interest, isFirstPeriod: false };
      const fee = chargesDueWithin(math, afterSchedule, false, base, loan, true);
      const penalty = chargesDueWithin(math, afterSchedule, true, base, loan, true);
      totalFees = math.plus(totalFees, fee);
      totalPenalties = math.plus(totalPenalties, penalty);
      totalRepaymentExpected = math.plus(totalRepaymentExpected, math.plus(fee, penalty));
      p.fee = math.plus(p.fee, fee);
      p.penalty = math.plus(p.penalty, penalty);
      p.total = math.plus(math.plus(p.total, fee), penalty);
    }
  }

  return {
    currency: t.currency,
    loanTermInDays,
    disbursement: { date: t.expectedDisbursementDate, principal: terms.principal, charges: atDisbursement },
    periods,
    totalPrincipalDisbursed: terms.principal,
    totalPrincipalExpected: cumulativePrincipal,
    totalInterestCharged: cumulativeInterest,
    totalFeeChargesCharged: totalFees,
    totalPenaltyChargesCharged: totalPenalties,
    totalRepaymentExpected
  };
}
