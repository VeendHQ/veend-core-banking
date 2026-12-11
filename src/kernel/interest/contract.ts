/**
 * InterestMath's published surface (06-roadmap.md, kernel row `InterestMath`; ADR-011): one pure module for
 * day-count bases, rate conversion, interest on balances and rounding-remainder carry. No tables, no
 * commands, no I/O. The schedule engine uses it for loan rates; the deposit engines will use it for savings
 * and fixed-deposit interest; every engine's accruals use its carry.
 */

export { exact, fromDouble, MathContext, setScale, ZERO, type Decimal, type DecimalLike } from './decimal.js';
export {
  actualDaysInYear,
  LOAN_DAYS_IN_YEAR,
  loanDaysInYear,
  PERIODS_PER_YEAR,
  periodsInOneYear,
  SAVINGS_DAYS_IN_YEAR,
  type DaysInMonth,
  type InterestCalculationPeriod,
  type LoanDaysInYear,
  type PeriodFrequency,
  type SavingsDaysInYear
} from './day-count.js';
export {
  annualNominalRate,
  dailyRate,
  effectiveAnnualRate,
  nominalAnnualRate,
  rateAsFraction,
  rateForDays,
  ratePerPeriodInYear,
  type RatePer
} from './rates.js';
export {
  averageDailyBalanceInterest,
  compoundingPeriodInterest,
  compoundInterest,
  cumulativeBalance,
  NO_COMPOUNDING_YET,
  postingPeriodInterest,
  simpleInterest,
  type BalanceInterestRule,
  type CompoundingFrequency,
  type CompoundingState,
  type DayBalance,
  type InterestCalculationMethod
} from './balance.js';
export { postWithCarry, proRata, RemainderCarry, type CarryState } from './carry.js';
