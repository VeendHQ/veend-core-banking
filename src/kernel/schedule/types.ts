/**
 * The schedule engine's inputs and outputs (05-modules/loan-schedule-engine.md FR-SCH-01).
 *
 * The engine is pure kernel code: it knows nothing of products, charges or the API. Callers (the lending
 * capability, the calculate API) map their terms onto `ScheduleTerms` and `ScheduleCharge`.
 * Amounts are exact decimal strings; outputs are decimals at the currency's scale.
 */

import type { RoundingMode } from '../../platform/money/index.js';
import type { Calendar } from '../organisation/contract.js';
import type { Decimal, ScheduleCurrency } from './arithmetic.js';
import type { Frequency } from './dates.js';

export type { Frequency } from './dates.js';
export type { ScheduleCurrency } from './arithmetic.js';

export type InterestMethod = 'FLAT' | 'DECLINING_BALANCE';
export type Amortization = 'EQUAL_INSTALLMENTS' | 'EQUAL_PRINCIPAL';
export type InterestCalculationPeriod = 'DAILY' | 'SAME_AS_REPAYMENT_PERIOD';

export interface ScheduleTerms {
  readonly currency: ScheduleCurrency;
  /** Fineract's rounding mode: money and the 12-digit MathContext both use it. */
  readonly rounding: RoundingMode;
  /** The principal as requested; the schedule uses it rounded to the currency. */
  readonly principal: string;
  readonly expectedDisbursementDate: string;
  /** The first due date; derived (disbursement + one period) when absent. */
  readonly repaymentsStartingFromDate?: string;
  readonly numberOfRepayments: number;
  readonly repaymentEvery: number;
  readonly repaymentFrequency: Frequency;
  /** The loan term in repayment-frequency units; FLAT interest is charged over it. */
  readonly loanTermFrequency: number;
  /** The nominal rate per `interestRatePer` (2 for 2%). */
  readonly interestRatePerPeriod: string;
  readonly interestRatePer: 'MONTH' | 'YEAR';
  readonly interestMethod: InterestMethod;
  readonly amortization: Amortization;
  readonly interestCalculationPeriod: InterestCalculationPeriod;
  readonly allowPartialPeriodInterest: boolean;
  readonly daysInYear: 'ACTUAL' | 360 | 364 | 365;
  readonly daysInMonth: 'ACTUAL' | 30;
  /** Grace counts, in instalments. */
  readonly grace: { readonly principalPayment: number; readonly interestPayment: number; readonly interestCharged: number };
  /** The product's `installmentAmountInMultiplesOf`, when set. */
  readonly installmentAmountInMultiplesOf?: number;
}

export type ScheduleChargeTime = 'DISBURSEMENT' | 'SPECIFIED_DUE_DATE' | 'INSTALMENT_FEE';
export type ScheduleChargeCalculation =
  | 'FLAT'
  | 'PERCENT_OF_AMOUNT'
  | 'PERCENT_OF_AMOUNT_AND_INTEREST'
  | 'PERCENT_OF_INTEREST'
  | 'PERCENT_OF_DISBURSEMENT_AMOUNT';

/** A charge as the loan carries it (Fineract `LoanCharge` of a schedule preview). */
export interface ScheduleCharge {
  readonly chargeId: number;
  readonly time: ScheduleChargeTime;
  readonly calculation: ScheduleChargeCalculation;
  /** The flat amount, or the percentage for the percentage calculations. */
  readonly amount: string;
  readonly penalty: boolean;
  readonly minCap?: string;
  readonly maxCap?: string;
  /** Required for SPECIFIED_DUE_DATE. */
  readonly dueDate?: string;
}

export interface ScheduleOptions {
  /** Working days and holidays. Without it every day is a working day and there are no holidays. */
  readonly calendar?: Calendar;
  /** Move due dates off holidays (Fineract's `reschedule-repayments-on-holidays`; default false). */
  readonly applyHolidays?: boolean;
}

export interface RepaymentPeriod {
  readonly period: number;
  readonly fromDate: string;
  readonly dueDate: string;
  readonly daysInPeriod: number;
  readonly principal: Decimal;
  readonly interest: Decimal;
  readonly fee: Decimal;
  readonly penalty: Decimal;
  readonly total: Decimal;
  /** The principal still owed after this period. */
  readonly balanceOutstanding: Decimal;
}

export interface LoanSchedule {
  readonly currency: ScheduleCurrency;
  readonly loanTermInDays: number;
  readonly disbursement: {
    readonly date: string;
    readonly principal: Decimal;
    /**
     * Charges due at disbursement as Fineract shows them in period 0: summed without rounding, so a
     * percentage charge can carry more decimals than the currency (the totals are rounded).
     */
    readonly charges: Decimal;
    /** The same charges one by one, unrounded, for postings that name the charge. */
    readonly chargeAmounts: readonly { readonly chargeId: number; readonly amount: Decimal }[];
  };
  readonly periods: readonly RepaymentPeriod[];
  readonly totalPrincipalDisbursed: Decimal;
  readonly totalPrincipalExpected: Decimal;
  readonly totalInterestCharged: Decimal;
  readonly totalFeeChargesCharged: Decimal;
  readonly totalPenaltyChargesCharged: Decimal;
  readonly totalRepaymentExpected: Decimal;
}
