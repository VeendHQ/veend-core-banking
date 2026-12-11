/**
 * The schedule engine's published surface (05-modules/loan-schedule-engine.md, ADR-011). A pure library:
 * no tables, no commands. The lending capability and the calculate API map their terms onto
 * `ScheduleTerms` and call `generateSchedule`.
 */

export { generateSchedule, ScheduleError, type ScheduleErrorCode } from './generator.js';
export { ScheduleDateError } from './due-dates.js';
export { DateError, daysBetween } from './dates.js';
export type {
  Amortization,
  Frequency,
  InterestCalculationPeriod,
  InterestMethod,
  LoanSchedule,
  RepaymentPeriod,
  ScheduleCharge,
  ScheduleChargeCalculation,
  ScheduleChargeTime,
  ScheduleCurrency,
  ScheduleOptions,
  ScheduleTerms
} from './types.js';
