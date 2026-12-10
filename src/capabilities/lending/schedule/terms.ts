/**
 * CalculateScheduleQuery's mapping (05-modules/loan-schedule-engine.md §7): a loan product and the
 * terms a loan asks for, as the kernel schedule engine's `ScheduleTerms` and `ScheduleCharge`.
 *
 * Which side each term comes from follows Fineract 1.9.0's `LoanScheduleAssembler`:
 * - from the loan request: principal, dates, the repayment structure, the rate per period, the interest
 *   method, amortization and calculation period, and the graces (absent means 0, not the product's);
 * - from the request when given, else the product: `allowPartialPeriodInterestCalcualtion` and the days in
 *   the year;
 * - from the product only: the currency, the rate's period (month or year), the days in the month,
 *   `installmentAmountInMultiplesOf` and the rounding mode.
 */

import type {
  Amortization,
  Frequency,
  InterestCalculationPeriod,
  InterestMethod,
  ScheduleCharge,
  ScheduleChargeCalculation,
  ScheduleChargeTime,
  ScheduleTerms
} from '../../../kernel/schedule/contract.js';
import { CALCULATION_TYPE, TIME_TYPE, type Charge } from '../charges/types.js';
import type { LoanProduct } from '../products/store.js';
import type { LoanProductTerms } from '../products/terms.js';

/** The terms a loan asks for (Fineract's loan application fields, already validated). */
export interface LoanScheduleRequest {
  principal: string;
  expectedDisbursementDate: string;
  repaymentsStartingFromDate?: string;
  loanTermFrequency: number;
  numberOfRepayments: number;
  repaymentEvery: number;
  repaymentFrequency: Frequency;
  interestRatePerPeriod: string;
  interestMethod: InterestMethod;
  amortization: Amortization;
  interestCalculationPeriod: InterestCalculationPeriod;
  allowPartialPeriodInterest?: boolean;
  daysInYear?: LoanProductTerms['interest']['daysInYear'];
  graceOnPrincipalPayment?: number;
  graceOnInterestPayment?: number;
  graceOnInterestCharged?: number;
}

export function scheduleTermsFor(product: LoanProduct, loan: LoanScheduleRequest): ScheduleTerms {
  const t = product.terms;
  return {
    currency: { code: t.currency.code, digits: t.currency.digits, inMultiplesOf: t.currency.inMultiplesOf },
    rounding: t.rounding,
    principal: loan.principal,
    expectedDisbursementDate: loan.expectedDisbursementDate,
    ...(loan.repaymentsStartingFromDate ? { repaymentsStartingFromDate: loan.repaymentsStartingFromDate } : {}),
    numberOfRepayments: loan.numberOfRepayments,
    repaymentEvery: loan.repaymentEvery,
    repaymentFrequency: loan.repaymentFrequency,
    loanTermFrequency: loan.loanTermFrequency,
    interestRatePerPeriod: loan.interestRatePerPeriod,
    interestRatePer: t.interest.per,
    interestMethod: loan.interestMethod,
    amortization: loan.amortization,
    interestCalculationPeriod: loan.interestCalculationPeriod,
    allowPartialPeriodInterest: loan.allowPartialPeriodInterest ?? t.interest.allowPartialPeriodInterest,
    daysInYear: loan.daysInYear ?? t.interest.daysInYear,
    daysInMonth: t.interest.daysInMonth,
    grace: {
      principalPayment: loan.graceOnPrincipalPayment ?? 0,
      interestPayment: loan.graceOnInterestPayment ?? 0,
      interestCharged: loan.graceOnInterestCharged ?? 0
    },
    ...(t.installmentInMultiplesOf ? { installmentAmountInMultiplesOf: t.installmentInMultiplesOf } : {})
  };
}

const TIMES: Partial<Record<number, ScheduleChargeTime>> = {
  [TIME_TYPE.DISBURSEMENT]: 'DISBURSEMENT',
  [TIME_TYPE.SPECIFIED_DUE_DATE]: 'SPECIFIED_DUE_DATE',
  [TIME_TYPE.INSTALMENT_FEE]: 'INSTALMENT_FEE'
};

const CALCULATIONS: Record<number, ScheduleChargeCalculation> = {
  [CALCULATION_TYPE.FLAT]: 'FLAT',
  [CALCULATION_TYPE.PERCENT_OF_AMOUNT]: 'PERCENT_OF_AMOUNT',
  [CALCULATION_TYPE.PERCENT_OF_AMOUNT_AND_INTEREST]: 'PERCENT_OF_AMOUNT_AND_INTEREST',
  [CALCULATION_TYPE.PERCENT_OF_INTEREST]: 'PERCENT_OF_INTEREST',
  [CALCULATION_TYPE.PERCENT_OF_DISBURSEMENT_AMOUNT]: 'PERCENT_OF_DISBURSEMENT_AMOUNT'
};

/** True for charges a schedule can carry; overdue-instalment charges are added by COB, not at creation. */
export function isScheduleCharge(charge: Charge): boolean {
  return TIMES[charge.timeType] !== undefined;
}

/**
 * A charge definition as the loan carries it: the loan's `amount` (flat amount or percentage) replaces the
 * definition's, as Fineract's `LoanCharge` does; the caps stay the definition's.
 */
export function scheduleChargeFor(charge: Charge, amount?: string, dueDate?: string): ScheduleCharge {
  const time = TIMES[charge.timeType];
  if (!time) throw new RangeError(`Charge ${charge.id} (time type ${charge.timeType}) cannot be part of a schedule`);
  return {
    chargeId: charge.id,
    time,
    calculation: CALCULATIONS[charge.calculationType],
    amount: amount ?? charge.amount,
    penalty: charge.penalty,
    ...(charge.minCap !== undefined ? { minCap: charge.minCap } : {}),
    ...(charge.maxCap !== undefined ? { maxCap: charge.maxCap } : {}),
    ...(time === 'SPECIFIED_DUE_DATE' && dueDate ? { dueDate } : {})
  };
}
