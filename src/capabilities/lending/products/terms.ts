/**
 * Loan product terms (05-modules/loan-products.md §5 `LoanProductTerms`, FR-LP-01, FR-LP-06).
 *
 * Commands take Fineract's flat request fields (`interestRatePerPeriod`, `interestType: 1`, ...), so
 * `changes` speaks Fineract; each version stores `LoanProductTerms`, the shape the schedule engine and
 * loans read. This module holds Fineract's enum ids and the mapping both ways.
 *
 * [A version] Enum codes and values are Fineract's as read from current Apache Fineract; check them
 * against the version pinned by D12. [A] The production strategies (loan-products §3) decide which
 * transaction processing strategies the allocation engine must offer; three are offered so far.
 */

import type { EnumEntry } from '../charges/types.js';

const entries = (list: Array<[number, string, string]>): readonly EnumEntry[] => Object.freeze(list.map(([id, code, value]) => ({ id, code, value })));

export const REPAYMENT_FREQUENCY_TYPES = entries([
  [0, 'repaymentFrequency.periodFrequencyType.days', 'Days'],
  [1, 'repaymentFrequency.periodFrequencyType.weeks', 'Weeks'],
  [2, 'repaymentFrequency.periodFrequencyType.months', 'Months']
]);
export const TERM_FREQUENCY_TYPES = entries([
  [0, 'termFrequency.periodFrequencyType.days', 'Days'],
  [1, 'termFrequency.periodFrequencyType.weeks', 'Weeks'],
  [2, 'termFrequency.periodFrequencyType.months', 'Months']
]);
export const INTEREST_RATE_FREQUENCY_TYPES = entries([
  [2, 'interestRateFrequency.periodFrequencyType.months', 'Per month'],
  [3, 'interestRateFrequency.periodFrequencyType.years', 'Per year']
]);
export const AMORTIZATION_TYPES = entries([
  [0, 'amortizationType.equal.principal', 'Equal principal payments'],
  [1, 'amortizationType.equal.installments', 'Equal installments']
]);
export const INTEREST_TYPES = entries([
  [0, 'interestType.declining.balance', 'Declining Balance'],
  [1, 'interestType.flat', 'Flat']
]);
export const INTEREST_CALCULATION_PERIOD_TYPES = entries([
  [0, 'interestCalculationPeriodType.daily', 'Daily'],
  [1, 'interestCalculationPeriodType.same.as.repayment.period', 'Same as repayment period']
]);
export const DAYS_IN_YEAR_TYPES = entries([
  [1, 'DaysInYearType.actual', 'Actual'],
  [360, 'DaysInYearType.days360', '360 Days'],
  [364, 'DaysInYearType.days364', '364 Days'],
  [365, 'DaysInYearType.days365', '365 Days']
]);
export const DAYS_IN_MONTH_TYPES = entries([
  [1, 'DaysInMonthType.actual', 'Actual'],
  [30, 'DaysInMonthType.days30', '30 Days']
]);
export const ACCOUNTING_RULES = entries([
  [1, 'accountingRuleType.none', 'NONE'],
  [2, 'accountingRuleType.cash', 'CASH BASED'],
  [3, 'accountingRuleType.accrual.periodic', 'ACCRUAL PERIODIC'],
  [4, 'accountingRuleType.accrual.upfront', 'ACCRUAL UPFRONT']
]);

/** Ordered by id, as Fineract lists them: veend-tenant takes the first option (loan-products §3). */
export const TRANSACTION_PROCESSING_STRATEGIES: ReadonlyArray<{ id: number; code: string; name: string }> = Object.freeze([
  { id: 1, code: 'mifos-standard-strategy', name: 'Penalties, Fees, Interest, Principal order' },
  { id: 5, code: 'principal-interest-penalties-fees-order-strategy', name: 'Principal Interest Penalties Fees Order' },
  { id: 6, code: 'interest-principal-penalties-fees-order-strategy', name: 'Interest Principal Penalties Fees Order' }
]);

const FREQUENCY = ['DAYS', 'WEEKS', 'MONTHS'] as const;
const RATE_PER = { 2: 'MONTH', 3: 'YEAR' } as const;
const METHOD = ['DECLINING_BALANCE', 'FLAT'] as const;
const AMORTIZATION = ['EQUAL_PRINCIPAL', 'EQUAL_INSTALLMENTS'] as const;
const CALCULATION_PERIOD = ['DAILY', 'SAME_AS_REPAYMENT_PERIOD'] as const;
const RULE = { 1: 'NONE', 2: 'CASH', 3: 'ACCRUAL_PERIODIC', 4: 'ACCRUAL_UPFRONT' } as const;

export type AccountingRule = (typeof RULE)[keyof typeof RULE];

/** The terms each product version stores (decimals as exact strings). */
export interface LoanProductTerms {
  currency: { code: string; digits: number; inMultiplesOf: number };
  installmentInMultiplesOf?: number;
  principal: { min?: string; default: string; max?: string };
  repayments: { min?: number; default: number; max?: number; every: number; frequency: (typeof FREQUENCY)[number] };
  interest: {
    min?: string;
    default: string;
    max?: string;
    per: 'MONTH' | 'YEAR';
    method: (typeof METHOD)[number];
    amortization: (typeof AMORTIZATION)[number];
    calculationPeriod: (typeof CALCULATION_PERIOD)[number];
    daysInYear: 'ACTUAL' | 360 | 364 | 365;
    daysInMonth: 'ACTUAL' | 30;
    allowPartialPeriodInterest: boolean;
  };
  /** Grace counts are periods (instalments), the tolerance an amount, the ageing grace days. */
  grace: { principalPeriods: number; interestPaymentPeriods: number; interestChargedPeriods: number; arrearsTolerance: string; daysInArrearsGrace: number };
  overdueDaysForNpa?: number;
  /** Transaction processing strategy code, e.g. `mifos-standard-strategy`. */
  strategy: string;
  rounding: 'HALF_EVEN';
  accountingRule: AccountingRule;
  canUseForTopup: boolean;
  /** Charge ids attached to new loans. */
  charges: number[];
}

/** Fineract's flat product fields, as commands take them (ids for enums, exact strings for decimals). */
export interface ProductTermFields {
  currencyCode: string;
  digitsAfterDecimal: number;
  inMultiplesOf: number;
  installmentAmountInMultiplesOf?: number;
  principal: string;
  minPrincipal?: string;
  maxPrincipal?: string;
  numberOfRepayments: number;
  minNumberOfRepayments?: number;
  maxNumberOfRepayments?: number;
  repaymentEvery: number;
  repaymentFrequencyType: number;
  interestRatePerPeriod: string;
  minInterestRatePerPeriod?: string;
  maxInterestRatePerPeriod?: string;
  interestRateFrequencyType: number;
  interestType: number;
  amortizationType: number;
  interestCalculationPeriodType: number;
  allowPartialPeriodInterestCalcualtion: boolean;
  daysInYearType: number;
  daysInMonthType: number;
  transactionProcessingStrategyCode: string;
  graceOnPrincipalPayment: number;
  graceOnInterestPayment: number;
  graceOnInterestCharged: number;
  inArrearsTolerance: string;
  graceOnArrearsAgeing: number;
  overdueDaysForNPA?: number;
  accountingRule: number;
  canUseForTopup: boolean;
  charges: number[];
}

/** Defaults for the fields Fineract makes optional (and veend-tenant does not send). */
export const FIELD_DEFAULTS = {
  inMultiplesOf: 0,
  daysInYearType: 1,
  daysInMonthType: 1,
  allowPartialPeriodInterestCalcualtion: false,
  graceOnPrincipalPayment: 0,
  graceOnInterestPayment: 0,
  graceOnInterestCharged: 0,
  inArrearsTolerance: '0',
  graceOnArrearsAgeing: 0,
  canUseForTopup: false,
  charges: [] as number[]
} as const;

const opt = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> => (value === undefined ? {} : ({ [key]: value } as Record<K, V>));

export function toTerms(f: ProductTermFields): LoanProductTerms {
  return {
    currency: { code: f.currencyCode, digits: f.digitsAfterDecimal, inMultiplesOf: f.inMultiplesOf },
    ...opt('installmentInMultiplesOf', f.installmentAmountInMultiplesOf),
    principal: { ...opt('min', f.minPrincipal), default: f.principal, ...opt('max', f.maxPrincipal) },
    repayments: {
      ...opt('min', f.minNumberOfRepayments),
      default: f.numberOfRepayments,
      ...opt('max', f.maxNumberOfRepayments),
      every: f.repaymentEvery,
      frequency: FREQUENCY[f.repaymentFrequencyType]
    },
    interest: {
      ...opt('min', f.minInterestRatePerPeriod),
      default: f.interestRatePerPeriod,
      ...opt('max', f.maxInterestRatePerPeriod),
      per: RATE_PER[f.interestRateFrequencyType as 2 | 3],
      method: METHOD[f.interestType],
      amortization: AMORTIZATION[f.amortizationType],
      calculationPeriod: CALCULATION_PERIOD[f.interestCalculationPeriodType],
      daysInYear: f.daysInYearType === 1 ? 'ACTUAL' : (f.daysInYearType as 360 | 364 | 365),
      daysInMonth: f.daysInMonthType === 1 ? 'ACTUAL' : 30,
      allowPartialPeriodInterest: f.allowPartialPeriodInterestCalcualtion
    },
    grace: {
      principalPeriods: f.graceOnPrincipalPayment,
      interestPaymentPeriods: f.graceOnInterestPayment,
      interestChargedPeriods: f.graceOnInterestCharged,
      arrearsTolerance: f.inArrearsTolerance,
      daysInArrearsGrace: f.graceOnArrearsAgeing
    },
    ...opt('overdueDaysForNpa', f.overdueDaysForNPA),
    strategy: f.transactionProcessingStrategyCode,
    rounding: 'HALF_EVEN',
    accountingRule: RULE[f.accountingRule as 1 | 2 | 3 | 4],
    canUseForTopup: f.canUseForTopup,
    charges: [...f.charges]
  };
}

const indexOf = <T>(list: readonly T[], value: T): number => {
  const i = list.indexOf(value);
  if (i < 0) throw new RangeError(`Unknown term value ${String(value)}`);
  return i;
};
const keyOf = (record: Record<number, string>, value: string): number => {
  const found = Object.entries(record).find(([, v]) => v === value);
  if (!found) throw new RangeError(`Unknown term value ${value}`);
  return Number(found[0]);
};

export function fromTerms(t: LoanProductTerms): ProductTermFields {
  return {
    currencyCode: t.currency.code,
    digitsAfterDecimal: t.currency.digits,
    inMultiplesOf: t.currency.inMultiplesOf,
    ...opt('installmentAmountInMultiplesOf', t.installmentInMultiplesOf),
    principal: t.principal.default,
    ...opt('minPrincipal', t.principal.min),
    ...opt('maxPrincipal', t.principal.max),
    numberOfRepayments: t.repayments.default,
    ...opt('minNumberOfRepayments', t.repayments.min),
    ...opt('maxNumberOfRepayments', t.repayments.max),
    repaymentEvery: t.repayments.every,
    repaymentFrequencyType: indexOf(FREQUENCY, t.repayments.frequency),
    interestRatePerPeriod: t.interest.default,
    ...opt('minInterestRatePerPeriod', t.interest.min),
    ...opt('maxInterestRatePerPeriod', t.interest.max),
    interestRateFrequencyType: keyOf(RATE_PER, t.interest.per),
    interestType: indexOf(METHOD, t.interest.method),
    amortizationType: indexOf(AMORTIZATION, t.interest.amortization),
    interestCalculationPeriodType: indexOf(CALCULATION_PERIOD, t.interest.calculationPeriod),
    allowPartialPeriodInterestCalcualtion: t.interest.allowPartialPeriodInterest,
    daysInYearType: t.interest.daysInYear === 'ACTUAL' ? 1 : t.interest.daysInYear,
    daysInMonthType: t.interest.daysInMonth === 'ACTUAL' ? 1 : 30,
    transactionProcessingStrategyCode: t.strategy,
    graceOnPrincipalPayment: t.grace.principalPeriods,
    graceOnInterestPayment: t.grace.interestPaymentPeriods,
    graceOnInterestCharged: t.grace.interestChargedPeriods,
    inArrearsTolerance: t.grace.arrearsTolerance,
    graceOnArrearsAgeing: t.grace.daysInArrearsGrace,
    ...opt('overdueDaysForNPA', t.overdueDaysForNpa),
    accountingRule: keyOf(RULE, t.accountingRule),
    canUseForTopup: t.canUseForTopup,
    charges: [...t.charges]
  };
}

/**
 * GL account roles (BR-LP-03) and Fineract's parameter for each. The first nine are required by every
 * accounting rule but NONE; the receivables by the accrual rules too. INTEREST_IN_SUSPENSE [Extension]
 * (writeoff-provisioning BR-WO-04c) by the accrual rules on a product with `overdueDaysForNPA`.
 */
export const GL_ROLES: ReadonlyArray<{ role: string; param: string; mappingKey: string; accrualOnly: boolean; npaOnly?: boolean }> = Object.freeze([
  { role: 'FUND_SOURCE', param: 'fundSourceAccountId', mappingKey: 'fundSourceAccount', accrualOnly: false },
  { role: 'LOAN_PORTFOLIO', param: 'loanPortfolioAccountId', mappingKey: 'loanPortfolioAccount', accrualOnly: false },
  { role: 'TRANSFERS_SUSPENSE', param: 'transfersInSuspenseAccountId', mappingKey: 'transfersInSuspenseAccount', accrualOnly: false },
  { role: 'INTEREST_ON_LOANS', param: 'interestOnLoanAccountId', mappingKey: 'interestOnLoanAccount', accrualOnly: false },
  { role: 'INCOME_FROM_FEES', param: 'incomeFromFeeAccountId', mappingKey: 'incomeFromFeeAccount', accrualOnly: false },
  { role: 'INCOME_FROM_PENALTIES', param: 'incomeFromPenaltyAccountId', mappingKey: 'incomeFromPenaltyAccount', accrualOnly: false },
  { role: 'INCOME_FROM_RECOVERY', param: 'incomeFromRecoveryAccountId', mappingKey: 'incomeFromRecoveryAccount', accrualOnly: false },
  { role: 'LOSSES_WRITTEN_OFF', param: 'writeOffAccountId', mappingKey: 'writeOffAccount', accrualOnly: false },
  { role: 'OVERPAYMENT', param: 'overpaymentLiabilityAccountId', mappingKey: 'overpaymentLiabilityAccount', accrualOnly: false },
  { role: 'INTEREST_RECEIVABLE', param: 'receivableInterestAccountId', mappingKey: 'receivableInterestAccount', accrualOnly: true },
  { role: 'FEES_RECEIVABLE', param: 'receivableFeeAccountId', mappingKey: 'receivableFeeAccount', accrualOnly: true },
  { role: 'PENALTIES_RECEIVABLE', param: 'receivablePenaltyAccountId', mappingKey: 'receivablePenaltyAccount', accrualOnly: true },
  { role: 'INTEREST_IN_SUSPENSE', param: 'interestInSuspenseAccountId', mappingKey: 'interestInSuspenseAccount', accrualOnly: true, npaOnly: true }
]);

/** The roles an accounting rule needs mapped (BR-LP-03); `npa`: the product sets `overdueDaysForNPA`. */
export function requiredRoles(rule: AccountingRule, npa = false): string[] {
  if (rule === 'NONE') return [];
  const accrual = rule === 'ACCRUAL_PERIODIC' || rule === 'ACCRUAL_UPFRONT';
  return GL_ROLES.filter((r) => (accrual || !r.accrualOnly) && (npa || !r.npaOnly)).map((r) => r.role);
}

export const accountingRuleOf = (id: number): AccountingRule => RULE[id as 1 | 2 | 3 | 4];
