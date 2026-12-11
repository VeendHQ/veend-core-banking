/**
 * Day-count bases: how many days, or repayment periods, make up a year of interest.
 *
 * Fineract stores them as product settings: loans offer ACTUAL, 360, 364 and 365 days in a year;
 * savings offer 360 and 365 (`SavingsInterestCalculationDaysInYearType`). Days in a month are ACTUAL or 30.
 */

export type LoanDaysInYear = 'ACTUAL' | 360 | 364 | 365;
export type SavingsDaysInYear = 360 | 365;
export type DaysInMonth = 'ACTUAL' | 30;
export type PeriodFrequency = 'DAYS' | 'WEEKS' | 'MONTHS';
export type InterestCalculationPeriod = 'DAILY' | 'SAME_AS_REPAYMENT_PERIOD';

export const LOAN_DAYS_IN_YEAR: readonly LoanDaysInYear[] = ['ACTUAL', 360, 364, 365];
export const SAVINGS_DAYS_IN_YEAR: readonly SavingsDaysInYear[] = [360, 365];

/** Periods of each frequency in a year, when no day-count basis overrides them. */
export const PERIODS_PER_YEAR: Readonly<Record<PeriodFrequency, number>> = { DAYS: 365, WEEKS: 52, MONTHS: 12 };

/**
 * The divisor a loan's daily interest uses. ACTUAL counts as 365, leap years included: that is what
 * Fineract 1.9's cumulative schedule generators do (the 366-day handling sits in its interest-recalculation
 * engine, which we do not offer).
 */
export function loanDaysInYear(basis: LoanDaysInYear): number {
  return basis === 'ACTUAL' ? PERIODS_PER_YEAR.DAYS : basis;
}

/** The calendar length of a year: 366 in leap years. For engines that count leap days. */
export function actualDaysInYear(year: number): number {
  if (!Number.isInteger(year)) throw new RangeError(`${year} is not a year`);
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 366 : 365;
}

/**
 * Fineract's `calculatePeriodsInOneYear`: the number of rate periods in a year.
 * - Daily interest divides the annual rate by the days in the year.
 * - Otherwise it divides by the repayment periods in a year, with a fixed day count overriding 365 for
 *   daily repayments.
 */
export function periodsInOneYear(input: {
  readonly repaymentFrequency: PeriodFrequency;
  readonly daysInYear: LoanDaysInYear;
  readonly interestCalculationPeriod: InterestCalculationPeriod;
}): number {
  const { repaymentFrequency, daysInYear, interestCalculationPeriod } = input;
  if (interestCalculationPeriod === 'DAILY') return loanDaysInYear(daysInYear);
  return repaymentFrequency === 'DAYS' ? loanDaysInYear(daysInYear) : PERIODS_PER_YEAR[repaymentFrequency];
}
