/**
 * Charge definitions: Fineract's ids for time types, calculation types, payment modes and fee frequencies
 * (05-modules/charges.md FR-CHG-01..03), so compat payloads map directly.
 *
 * [A version] The `value` strings are Fineract's as read from current Apache Fineract; veend-tenant reads
 * `chargeCalculationType.value` and `feeFrequency.value`, so they are checked against the version pinned
 * by D12.
 */

export interface EnumEntry {
  id: number;
  code: string;
  value: string;
}

const entries = (list: Array<[number, string, string]>): readonly EnumEntry[] => Object.freeze(list.map(([id, code, value]) => ({ id, code, value })));

export const CHARGE_TIME_TYPES = entries([
  [1, 'chargeTimeType.disbursement', 'Disbursement'],
  [2, 'chargeTimeType.specifiedDueDate', 'Specified due date'],
  [8, 'chargeTimeType.instalmentFee', 'Installment Fee'],
  [9, 'chargeTimeType.overdueInstallment', 'Overdue Fees']
]);

export const CHARGE_CALCULATION_TYPES = entries([
  [1, 'chargeCalculationType.flat', 'Flat'],
  [2, 'chargeCalculationType.percent.of.amount', '% Amount'],
  [3, 'chargeCalculationType.percent.of.amount.and.interest', '% Loan Amount + Interest'],
  [4, 'chargeCalculationType.percent.of.interest', '% Interest'],
  [5, 'chargeCalculationType.percent.of.disbursement.amount', '% Disbursement Amount']
]);

export const CHARGE_APPLIES_TO = entries([[1, 'chargeAppliesTo.loan', 'Loan']]);

/** Account-transfer payment (1) is not offered (charges §3). */
export const CHARGE_PAYMENT_MODES = entries([[0, 'chargepaymentmode.regular', 'Regular']]);

export const FEE_FREQUENCIES = entries([
  [0, 'periodFrequencyType.days', 'Days'],
  [1, 'periodFrequencyType.weeks', 'Weeks'],
  [2, 'periodFrequencyType.months', 'Months'],
  [3, 'periodFrequencyType.years', 'Years']
]);

export const TIME_TYPE = { DISBURSEMENT: 1, SPECIFIED_DUE_DATE: 2, INSTALMENT_FEE: 8, OVERDUE_INSTALLMENT: 9 } as const;
export type ChargeTimeType = (typeof TIME_TYPE)[keyof typeof TIME_TYPE];

export const CALCULATION_TYPE = {
  FLAT: 1,
  PERCENT_OF_AMOUNT: 2,
  PERCENT_OF_AMOUNT_AND_INTEREST: 3,
  PERCENT_OF_INTEREST: 4,
  PERCENT_OF_DISBURSEMENT_AMOUNT: 5
} as const;
export type ChargeCalculationType = (typeof CALCULATION_TYPE)[keyof typeof CALCULATION_TYPE];

/**
 * Calculation types each time type accepts. % of disbursement amount is a disbursement concept; the
 * others apply to any time type. [A version] Fineract's exact matrix for the pinned version (D12).
 */
export const CALCULATION_TYPES_FOR_TIME_TYPE: Readonly<Record<ChargeTimeType, readonly ChargeCalculationType[]>> = {
  1: [1, 2, 3, 4, 5],
  2: [1, 2, 3, 4],
  8: [1, 2, 3, 4],
  9: [1, 2, 3, 4]
};

export function enumEntry(list: readonly EnumEntry[], id: number): EnumEntry {
  const found = list.find((e) => e.id === id);
  if (!found) throw new RangeError(`No entry ${id}`);
  return found;
}

export const isPercentage = (calculationType: number): boolean => calculationType !== CALCULATION_TYPE.FLAT;

/** A charge definition as stored. Decimals are exact strings (NUMERIC). */
export interface Charge {
  id: number;
  name: string;
  currencyCode: string;
  /** The flat amount, or the percentage for percentage types. */
  amount: string;
  timeType: ChargeTimeType;
  calculationType: ChargeCalculationType;
  paymentMode: number;
  penalty: boolean;
  active: boolean;
  minCap?: string;
  maxCap?: string;
  feeInterval?: number;
  feeFrequency?: number;
}
