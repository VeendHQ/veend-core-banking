/**
 * `POST /loans?command=calculateLoanSchedule` (compat L2; 05-modules/loan-schedule-engine.md FR-SCH-08):
 * a new loan's repayment schedule, computed and not stored. Fineract [V] 1.9.0
 * `LoanScheduleCalculationPlatformServiceImpl.calculateLoanSchedule`, answered with its
 * `LoanScheduleData` shape (`periods[]` starting with the disbursement row, then the totals).
 *
 * Checks, in Fineract's order:
 * 1. the product exists (404 `error.msg.loanproduct.id.invalid`);
 * 2. the loan application fields (`LoanApplicationCommandFromApiJsonHelper.validateForCreate`): every
 *    problem in one 400;
 * 3. the schedule's own rules (`CalculateLoanScheduleQueryFromApiJsonHelper.validate`): the term and
 *    repayment frequency types match, `loanTermFrequency` = `numberOfRepayments` × `repaymentEvery`, and the
 *    first repayment is not before disbursement;
 * 4. the product's minimum and maximum principal, number of repayments and rate;
 * 5. each charge exists (404 `error.msg.charge.id.invalid`) and can be part of a schedule.
 *
 * Served, beyond Fineract: veend-tenant sends `transactionProcessingStrategyId` (Fineract before 1.9);
 * Fineract 1.9 takes `transactionProcessingStrategyCode`. Either is accepted; one is required.
 * Not served yet (400 `error.msg.parameter.unsupported`, where Fineract would take them): group and JLG
 * loans, meeting calendars, `interestChargedFromDate`, fixed EMI, tranches, equal amortization, floating
 * rates, top-ups, collateral, datatables, and charge overrides of the time or calculation type.
 * Holiday rescheduling is off, as Fineract's `reschedule-repayments-on-holidays` is by default; the
 * tenant's working days apply. Needs CALCULATE_LOANSCHEDULE (the spec's code; Fineract 1.9 checks only
 * that the caller is authenticated).
 */

import type { Request } from 'express';
import {
  isScheduleCharge,
  readLoanProduct,
  scheduleChargeFor,
  scheduleTermsFor,
  TIME_TYPE,
  TRANSACTION_PROCESSING_STRATEGIES,
  type Charge,
  type LoanProduct,
  type LoanScheduleRequest
} from '../../capabilities/lending/contract.js';
import { readWorkingDayCalendar } from '../../kernel/organisation/contract.js';
import {
  DateError,
  generateSchedule,
  ScheduleDateError,
  ScheduleError,
  type LoanSchedule,
  type ScheduleCharge,
  type ScheduleOptions,
  type ScheduleTerms
} from '../../kernel/schedule/contract.js';
import { currencyLookup } from './charges.js';
import { domainRuleViolation, invalidJson, notFound, parameterError, parameterErrorWithValue, validationErrors, type ApiParameterError } from './errors.js';
import { tenantKeyOf } from './inputs.js';
import { productLookups } from './loanproducts.js';
import type { CurrencyData } from './organisation.js';
import { apiDecimal, fineractDate, type ApiDecimal, type FineractDate } from './serializers.js';
import { FineractRequest } from './validation.js';

const RESOURCE = 'loan';

/** The fields served (a subset of Fineract's; see the module comment). `dateFormat` and `locale` are implied. */
const SUPPORTED = [
  'productId',
  'clientId',
  'loanType',
  'principal',
  'loanTermFrequency',
  'loanTermFrequencyType',
  'numberOfRepayments',
  'repaymentEvery',
  'repaymentFrequencyType',
  'interestRatePerPeriod',
  'interestRateFrequencyType',
  'amortizationType',
  'interestType',
  'interestCalculationPeriodType',
  'allowPartialPeriodInterestCalcualtion',
  'expectedDisbursementDate',
  'repaymentsStartingFromDate',
  'submittedOnDate',
  'submittedOnNote',
  'graceOnPrincipalPayment',
  'graceOnInterestPayment',
  'graceOnInterestCharged',
  'graceOnArrearsAgeing',
  'inArrearsTolerance',
  'transactionProcessingStrategyCode',
  'transactionProcessingStrategyId',
  'daysInYearType',
  'charges',
  'externalId',
  'accountNo',
  'fundId',
  'loanOfficerId',
  'loanPurposeId'
] as const;

const CHARGE_FIELDS = new Set(['chargeId', 'amount', 'dueDate']);
const FREQUENCIES = ['DAYS', 'WEEKS', 'MONTHS'] as const;
const DAYS_IN_YEAR: Record<number, LoanScheduleRequest['daysInYear']> = { 1: 'ACTUAL', 360: 360, 364: 364, 365: 365 };

const loanProductNotFound = (id: unknown) => notFound('error.msg.loanproduct.id.invalid', `Loan product with identifier ${String(id)} does not exist`, id);
const chargeNotFound = (id: number) => notFound('error.msg.charge.id.invalid', `Charge with identifier ${id} does not exist`, id);

interface RequestedCharge {
  chargeId: number;
  amount?: string;
  dueDate?: string;
}

/** `charges[]`: each `{ chargeId, amount, dueDate }`, Fineract naming each problem `charges[i][field]` from 1. */
function readCharges(body: Record<string, unknown>, request: FineractRequest): RequestedCharge[] {
  const raw = body.charges;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    request.add(parameterError(`validation.msg.${RESOURCE}.charges.is.not.an.array`, 'The parameter `charges` must be an array.', 'charges')); // [A]
    return [];
  }
  const out: RequestedCharge[] = [];
  raw.forEach((item: unknown, index) => {
    const i = index + 1;
    const errors: ApiParameterError[] = [];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      request.add(parameterError(`validation.msg.${RESOURCE}.charges.is.not.an.object`, `The parameter \`charges[${i}]\` must be an object.`, `charges[${i}]`)); // [A]
      return;
    }
    const element = item as Record<string, unknown>;
    for (const key of Object.keys(element)) {
      if (!CHARGE_FIELDS.has(key)) errors.push(parameterError('error.msg.parameter.unsupported', `The parameter ${key} is not supported.`, key, key));
    }
    const chargeId = element.chargeId;
    if (chargeId === undefined || chargeId === null) {
      errors.push(parameterError(`validation.msg.${RESOURCE}.charges.chargeId.cannot.be.blank`, `The parameter \`charges[${i}][chargeId]\` is mandatory.`, `charges[${i}][chargeId]`, null));
    } else if (!(typeof chargeId === 'number' && Number.isSafeInteger(chargeId) && chargeId > 0) && !(typeof chargeId === 'string' && /^[1-9]\d{0,15}$/.test(chargeId))) {
      errors.push(
        parameterError(`validation.msg.${RESOURCE}.charges.chargeId.not.greater.than.zero`, `The parameter \`charges[${i}][chargeId]\` must be greater than 0.`, `charges[${i}][chargeId]`, chargeId, 0)
      );
    }
    // Dates and decimals in a charge use the top-level `dateFormat` and `locale`.
    const sub = new FineractRequest({ ...element, dateFormat: body.dateFormat, locale: body.locale });
    const amount = sub.decimal('amount');
    if (element.amount === undefined || element.amount === null) {
      errors.push(parameterError(`validation.msg.${RESOURCE}.charges.amount.cannot.be.blank`, `The parameter \`charges[${i}][amount]\` is mandatory.`, `charges[${i}][amount]`, null));
    } else if (amount !== undefined && !(Number(amount) > 0)) {
      errors.push(
        parameterError(`validation.msg.${RESOURCE}.charges.amount.not.greater.than.zero`, `The parameter \`charges[${i}][amount]\` must be greater than 0.`, `charges[${i}][amount]`, element.amount, 0)
      );
    }
    const dueDate = sub.date('dueDate');
    errors.push(...sub.takeErrors());
    request.add(...errors);
    if (errors.length === 0) out.push({ chargeId: Number(chargeId), ...(amount !== undefined ? { amount } : {}), ...(dueDate ? { dueDate } : {}) });
  });
  return out;
}

interface ValidatedLoan {
  loan: LoanScheduleRequest;
  charges: RequestedCharge[];
  /** The application fields the schedule does not use. */
  clientId: number;
  submittedOnDate: string;
  strategyCode: string;
  externalId?: string;
  accountNo?: string;
  submittedOnNote?: string;
}

/** Steps 2 to 4 of the module comment. A loan application (`POST /loans`) also takes `datatables`. */
function validate(body: Record<string, unknown>, product: LoanProduct, application = false): ValidatedLoan {
  // 2. The loan application fields.
  const r = new FineractRequest(body).supportedParameters(...SUPPORTED, ...(application ? ['datatables'] : []));
  const rule = (name: string, value: unknown = body[name]) => r.parameter(RESOURCE, name, value);

  const loanType = body.loanType;
  rule('loanType').notBlank();
  if (typeof loanType === 'string' && loanType.trim() !== '' && loanType !== 'individual') {
    r.add(
      parameterErrorWithValue(
        `validation.msg.${RESOURCE}.loanType.not.supported`,
        `Loan type \`${loanType}\` is not supported; only \`individual\` is.`,
        'loanType',
        loanType
      )
    ); // [A] Fineract serves group, jlg and glim loans too.
  }
  const clientId = r.integer('clientId');
  if (loanType === 'individual') rule('clientId', clientId).notNull().integerGreaterThanZero();

  const principal = r.decimal('principal');
  rule('principal', principal).notNull().positiveAmount();
  const loanTermFrequency = r.integer('loanTermFrequency');
  rule('loanTermFrequency', loanTermFrequency).notNull().integerGreaterThanZero();
  const loanTermFrequencyType = r.integer('loanTermFrequencyType');
  rule('loanTermFrequencyType', loanTermFrequencyType).notNull().inMinMaxRange(0, 2);
  const numberOfRepayments = r.integer('numberOfRepayments');
  rule('numberOfRepayments', numberOfRepayments).notNull().integerGreaterThanZero();
  const repaymentEvery = r.integer('repaymentEvery');
  rule('repaymentEvery', repaymentEvery).notNull().integerGreaterThanZero();
  const repaymentFrequencyType = r.integer('repaymentFrequencyType');
  rule('repaymentFrequencyType', repaymentFrequencyType).notNull().inMinMaxRange(0, 2);
  const interestType = r.integer('interestType');
  rule('interestType', interestType).notNull().inMinMaxRange(0, 1);
  const interestCalculationPeriodType = r.integer('interestCalculationPeriodType');
  rule('interestCalculationPeriodType', interestCalculationPeriodType).notNull().inMinMaxRange(0, 1);
  const interestRatePerPeriod = r.decimal('interestRatePerPeriod');
  rule('interestRatePerPeriod', interestRatePerPeriod).notNull().zeroOrPositiveAmount();
  const amortizationType = r.integer('amortizationType');
  rule('amortizationType', amortizationType).notNull().inMinMaxRange(0, 1);
  const expectedDisbursementDate = r.date('expectedDisbursementDate');
  if (!('expectedDisbursementDate' in body) || body.expectedDisbursementDate === null || body.expectedDisbursementDate === '') {
    rule('expectedDisbursementDate', null).notNull();
  }
  const graceOnPrincipalPayment = r.integer('graceOnPrincipalPayment');
  rule('graceOnPrincipalPayment', graceOnPrincipalPayment).zeroOrPositiveAmount();
  const graceOnInterestPayment = r.integer('graceOnInterestPayment');
  rule('graceOnInterestPayment', graceOnInterestPayment).zeroOrPositiveAmount();
  const graceOnInterestCharged = r.integer('graceOnInterestCharged');
  rule('graceOnInterestCharged', graceOnInterestCharged).zeroOrPositiveAmount();
  rule('graceOnArrearsAgeing', r.integer('graceOnArrearsAgeing')).zeroOrPositiveAmount();
  const repaymentsStartingFromDate = r.date('repaymentsStartingFromDate');
  const inArrearsTolerance = r.decimal('inArrearsTolerance');
  rule('inArrearsTolerance', inArrearsTolerance).zeroOrPositiveAmount();
  const submittedOnDate = r.date('submittedOnDate');
  if (!('submittedOnDate' in body) || body.submittedOnDate === null || body.submittedOnDate === '') rule('submittedOnDate', null).notNull();
  rule('submittedOnNote').notExceedingLengthOf(500);
  rule('externalId').notExceedingLengthOf(100);
  rule('accountNo').notExceedingLengthOf(20);
  for (const name of ['fundId', 'loanOfficerId', 'loanPurposeId']) rule(name, r.integer(name)).integerGreaterThanZero();
  const allowPartial = r.boolean('allowPartialPeriodInterestCalcualtion');
  const daysInYearType = r.integer('daysInYearType');
  if ('daysInYearType' in body) rule('daysInYearType', daysInYearType).notNull().isOneOfTheseValues(1, 360, 364, 365);

  // The strategy does not change the schedule, but a loan application needs one ([A version] see above).
  const code = body.transactionProcessingStrategyCode;
  const id = body.transactionProcessingStrategyId;
  if ((code === undefined || code === null || code === '') && (id === undefined || id === null || id === '')) {
    rule('transactionProcessingStrategyCode', null).notNull();
  } else if (code !== undefined && code !== null && code !== '') {
    rule('transactionProcessingStrategyCode').isOneOfTheseValues(...TRANSACTION_PROCESSING_STRATEGIES.map((s) => s.code));
  } else {
    rule('transactionProcessingStrategyId', Number(id)).isOneOfTheseValues(...TRANSACTION_PROCESSING_STRATEGIES.map((s) => s.id));
  }
  const charges = readCharges(body, r);
  r.throwIfErrors();

  // 3. The schedule's own rules.
  const structure: ApiParameterError[] = [];
  if (loanTermFrequencyType !== repaymentFrequencyType) {
    structure.push(
      parameterError(
        `validation.msg.${RESOURCE}.loanTermFrequencyType.not.the.same.as.repaymentFrequencyType`,
        'The parameters loanTermFrequencyType and repaymentFrequencyType must be the same.',
        'loanTermFrequencyType',
        loanTermFrequencyType,
        repaymentFrequencyType
      )
    );
  } else {
    const suggested = (repaymentEvery as number) * (numberOfRepayments as number);
    if ((loanTermFrequency as number) !== suggested) {
      const less = (loanTermFrequency as number) < suggested;
      structure.push(
        parameterError(
          `validation.msg.${RESOURCE}.loanTermFrequency.${less ? 'less' : 'greater'}.than.repayment.structure.suggests`,
          `The parameter loanTermFrequency is ${less ? 'less' : 'greater'} than the suggest${less ? '' : 'ed'} loan term as indicated by numberOfRepayments and repaymentEvery.`,
          'loanTermFrequency',
          loanTermFrequency,
          numberOfRepayments,
          repaymentEvery
        )
      );
    }
  }
  if (repaymentsStartingFromDate && expectedDisbursementDate && expectedDisbursementDate > repaymentsStartingFromDate) {
    structure.push(
      parameterError(
        `validation.msg.${RESOURCE}.expectedDisbursementDate.cannot.be.after.first.repayment.date`,
        'The parameter expectedDisbursementDate has a date which falls after the date for repaymentsStartingFromDate.',
        'expectedDisbursementDate',
        expectedDisbursementDate,
        repaymentsStartingFromDate
      )
    );
  }
  if (structure.length > 0) throw validationErrors(structure);

  // 4. The product's limits.
  const t = product.terms;
  const limits = new FineractRequest(body);
  const limit = (name: string, value: unknown) => limits.parameter(RESOURCE, name, value);
  const positive = (v: string | undefined) => (v !== undefined && Number(v) > 0 ? v : undefined);
  const [minP, maxP] = [positive(t.principal.min), positive(t.principal.max)];
  if (minP && maxP) limit('principal', principal).inMinAndMaxAmountRange(minP, maxP);
  else if (minP) limit('principal', principal).notLessThanMin(minP);
  else if (maxP) limit('principal', principal).notGreaterThanMax(maxP);
  const [minN, maxN] = [t.repayments.min, t.repayments.max];
  if (maxN && maxN > 0) {
    if (minN && minN > 0) limit('numberOfRepayments', numberOfRepayments).inMinMaxRange(minN, maxN);
    else limit('numberOfRepayments', numberOfRepayments).notGreaterThanMax(maxN);
  } else if (minN && minN > 0) limit('numberOfRepayments', numberOfRepayments).notLessThanMin(minN);
  const [minR, maxR] = [t.interest.min, t.interest.max];
  if (maxR !== undefined) {
    if (minR !== undefined) limit('interestRatePerPeriod', interestRatePerPeriod).inMinAndMaxAmountRange(minR, maxR);
    else limit('interestRatePerPeriod', interestRatePerPeriod).notGreaterThanMax(maxR);
  } else if (minR !== undefined) limit('interestRatePerPeriod', interestRatePerPeriod).notLessThanMin(minR);
  limits.throwIfErrors();

  const strategyCode =
    typeof code === 'string' && code !== '' ? code : (TRANSACTION_PROCESSING_STRATEGIES.find((s) => s.id === Number(id))?.code as string);
  const optionalText = (name: string) => (typeof body[name] === 'string' && (body[name] as string).trim() !== '' ? (body[name] as string).trim() : undefined);
  return {
    clientId: clientId as number,
    submittedOnDate: submittedOnDate as string,
    strategyCode,
    ...(optionalText('externalId') ? { externalId: optionalText('externalId') } : {}),
    ...(optionalText('accountNo') ? { accountNo: optionalText('accountNo') } : {}),
    ...(optionalText('submittedOnNote') ? { submittedOnNote: optionalText('submittedOnNote') } : {}),
    loan: {
      principal: principal as string,
      expectedDisbursementDate: expectedDisbursementDate as string,
      ...(repaymentsStartingFromDate ? { repaymentsStartingFromDate } : {}),
      loanTermFrequency: loanTermFrequency as number,
      numberOfRepayments: numberOfRepayments as number,
      repaymentEvery: repaymentEvery as number,
      repaymentFrequency: FREQUENCIES[repaymentFrequencyType as number],
      interestRatePerPeriod: interestRatePerPeriod as string,
      interestMethod: interestType === 1 ? 'FLAT' : 'DECLINING_BALANCE',
      amortization: amortizationType === 1 ? 'EQUAL_INSTALLMENTS' : 'EQUAL_PRINCIPAL',
      interestCalculationPeriod: interestCalculationPeriodType === 1 ? 'SAME_AS_REPAYMENT_PERIOD' : 'DAILY',
      ...(allowPartial !== undefined ? { allowPartialPeriodInterest: allowPartial } : {}),
      ...(daysInYearType !== undefined ? { daysInYear: DAYS_IN_YEAR[daysInYearType] } : {}),
      ...(graceOnPrincipalPayment !== undefined ? { graceOnPrincipalPayment } : {}),
      ...(graceOnInterestPayment !== undefined ? { graceOnInterestPayment } : {}),
      ...(graceOnInterestCharged !== undefined ? { graceOnInterestCharged } : {})
    },
    charges
  };
}

/** Step 5: the requested charges as the schedule carries them. */
function scheduleCharges(requested: readonly RequestedCharge[], definitions: ReadonlyMap<number, Charge>, product: LoanProduct): ScheduleCharge[] {
  return requested.map((c) => {
    const charge = definitions.get(c.chargeId);
    if (!charge) throw chargeNotFound(c.chargeId);
    if (charge.timeType === TIME_TYPE.OVERDUE_INSTALLMENT || !isScheduleCharge(charge)) {
      // [A] Fineract's LoanChargeCannotBeAddedException("loanCharge", "overdue.charge", ...).
      throw domainRuleViolation('error.msg.loanCharge.overdue.charge', 'Installment charge cannot be added to the loan.', charge.name);
    }
    if (charge.currencyCode !== product.terms.currency.code) {
      // [A] Stricter than Fineract, which would add amounts of two currencies.
      throw domainRuleViolation(
        'error.msg.loanCharge.currency.mismatch',
        `Charge ${charge.id} is in ${charge.currencyCode}; the loan is in ${product.terms.currency.code}.`,
        charge.id
      );
    }
    if (charge.timeType === TIME_TYPE.SPECIFIED_DUE_DATE && !c.dueDate) {
      // [A] Fineract's LoanChargeWithoutMandatoryFieldException("loanCharge", "dueDate", ...).
      throw domainRuleViolation('error.msg.loanCharge.dueDate.cannot.be.blank', 'Loan charge is missing due date.', charge.id, charge.name);
    }
    return scheduleChargeFor(charge, c.amount, c.dueDate);
  });
}

// ---------------------------------------------------------------------------------------------
// The response ([V] Fineract LoanScheduleData and LoanSchedulePeriodData)

type Decimalish = { toFixed(): string };
const num = (d: Decimalish): ApiDecimal => apiDecimal(d.toFixed());

export interface DisbursementPeriodData {
  dueDate: FineractDate;
  principalDisbursed: ApiDecimal;
  principalLoanBalanceOutstanding: ApiDecimal;
  feeChargesDue: ApiDecimal;
  feeChargesOutstanding: ApiDecimal;
  totalOriginalDueForPeriod: ApiDecimal;
  totalDueForPeriod: ApiDecimal;
  totalOutstandingForPeriod: ApiDecimal;
  totalOverdue?: ApiDecimal;
  totalActualCostOfLoanForPeriod: ApiDecimal;
  totalCredits: ApiDecimal;
  downPaymentPeriod: false;
}

export interface RepaymentPeriodData {
  period: number;
  fromDate: FineractDate;
  dueDate: FineractDate;
  daysInPeriod: number;
  principalOriginalDue: ApiDecimal;
  principalDue: ApiDecimal;
  principalOutstanding: ApiDecimal;
  principalLoanBalanceOutstanding: ApiDecimal;
  interestOriginalDue: ApiDecimal;
  interestDue: ApiDecimal;
  interestOutstanding: ApiDecimal;
  feeChargesDue: ApiDecimal;
  penaltyChargesDue: ApiDecimal;
  totalOriginalDueForPeriod: ApiDecimal;
  totalDueForPeriod: ApiDecimal;
  totalPaidForPeriod: ApiDecimal;
  totalOutstandingForPeriod: ApiDecimal;
  totalOverdue?: ApiDecimal;
  totalActualCostOfLoanForPeriod: ApiDecimal;
  totalInstallmentAmountForPeriod: ApiDecimal;
  totalCredits: ApiDecimal;
  downPaymentPeriod: false;
}

export interface LoanScheduleData {
  currency: CurrencyData;
  loanTermInDays: number;
  totalPrincipalDisbursed: ApiDecimal;
  totalPrincipalExpected: ApiDecimal;
  totalPrincipalPaid: ApiDecimal;
  totalInterestCharged: ApiDecimal;
  totalFeeChargesCharged: ApiDecimal;
  totalPenaltyChargesCharged: ApiDecimal;
  totalRepaymentExpected: ApiDecimal;
  totalOutstanding: ApiDecimal;
  totalCredits: ApiDecimal;
  periods: Array<DisbursementPeriodData | RepaymentPeriodData>;
}

/** The schedule in Fineract's shape. `businessDate` decides `totalOverdue` (due before the business date). */
export function loanScheduleData(s: LoanSchedule, currency: CurrencyData, businessDate: string): LoanScheduleData {
  const zero = apiDecimal('0');
  const overdue = (due: string, outstanding: ApiDecimal) => (due < businessDate ? { totalOverdue: outstanding } : {});
  const fees0 = num(s.disbursement.charges);
  const disbursement: DisbursementPeriodData = {
    dueDate: fineractDate(s.disbursement.date) as FineractDate,
    principalDisbursed: num(s.disbursement.principal),
    principalLoanBalanceOutstanding: num(s.disbursement.principal),
    feeChargesDue: fees0,
    feeChargesOutstanding: fees0,
    totalOriginalDueForPeriod: fees0,
    totalDueForPeriod: fees0,
    totalOutstandingForPeriod: fees0,
    ...overdue(s.disbursement.date, fees0),
    totalActualCostOfLoanForPeriod: fees0,
    totalCredits: zero,
    downPaymentPeriod: false
  };
  const repayments = s.periods.map((p): RepaymentPeriodData => {
    const principalDue = num(p.principal);
    const interestDue = num(p.interest);
    const totalDue = num(p.total);
    return {
      period: p.period,
      fromDate: fineractDate(p.fromDate) as FineractDate,
      dueDate: fineractDate(p.dueDate) as FineractDate,
      daysInPeriod: p.daysInPeriod,
      principalOriginalDue: principalDue,
      principalDue,
      principalOutstanding: principalDue,
      principalLoanBalanceOutstanding: num(p.balanceOutstanding),
      interestOriginalDue: interestDue,
      interestDue,
      interestOutstanding: interestDue,
      feeChargesDue: num(p.fee),
      penaltyChargesDue: num(p.penalty),
      totalOriginalDueForPeriod: totalDue,
      totalDueForPeriod: totalDue,
      totalPaidForPeriod: zero,
      totalOutstandingForPeriod: totalDue,
      ...overdue(p.dueDate, totalDue),
      totalActualCostOfLoanForPeriod: num(p.interest.plus(p.fee)),
      totalInstallmentAmountForPeriod: num(p.principal.plus(p.interest)),
      totalCredits: zero,
      downPaymentPeriod: false
    };
  });
  return {
    currency: { ...currency, decimalPlaces: s.currency.digits, inMultiplesOf: s.currency.inMultiplesOf },
    loanTermInDays: s.loanTermInDays,
    totalPrincipalDisbursed: num(s.totalPrincipalDisbursed),
    totalPrincipalExpected: num(s.totalPrincipalExpected),
    totalPrincipalPaid: zero,
    totalInterestCharged: num(s.totalInterestCharged),
    totalFeeChargesCharged: num(s.totalFeeChargesCharged),
    totalPenaltyChargesCharged: num(s.totalPenaltyChargesCharged),
    totalRepaymentExpected: num(s.totalRepaymentExpected),
    totalOutstanding: zero,
    totalCredits: zero,
    periods: [disbursement, ...repayments]
  };
}

/** A loan application read and checked as `calculateLoanSchedule` checks it, ready to schedule or submit. */
export interface LoanApplication extends ValidatedLoan {
  product: LoanProduct;
  scheduleCharges: ScheduleCharge[];
  scheduleTerms: ScheduleTerms;
  options: ScheduleOptions;
  currency: CurrencyData;
  businessDate: string;
}

/** Steps 1 to 5 of the module comment; `application` serves `POST /loans` (creation), which also takes datatables. */
export async function readLoanApplication(req: Request, application = false): Promise<LoanApplication> {
  const raw: unknown = req.body;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length === 0) throw invalidJson();
  const body = raw as Record<string, unknown>;
  const tenantKey = tenantKeyOf(req);

  // 1. The product.
  const productId = body.productId;
  let product: LoanProduct | undefined;
  if (productId !== undefined && productId !== null && productId !== '') {
    const id = Number(productId);
    if (!Number.isSafeInteger(id) || id <= 0) throw loanProductNotFound(productId);
    product = await readLoanProduct(tenantKey, id);
    if (!product) throw loanProductNotFound(productId);
  } else {
    throw validationErrors([parameterError(`validation.msg.${RESOURCE}.productId.cannot.be.blank`, 'The parameter `productId` is mandatory.', 'productId', null)]);
  }

  const validated = validate(body, product, application);
  const [lookups, calendar] = await Promise.all([productLookups(tenantKey), readWorkingDayCalendar(tenantKey)]);
  return {
    ...validated,
    product,
    scheduleCharges: scheduleCharges(validated.charges, lookups.charges, product),
    scheduleTerms: scheduleTermsFor(product, validated.loan),
    options: { calendar, applyHolidays: false },
    currency: currencyLookup(lookups.currencies)(product.terms.currency.code),
    businessDate: lookups.businessDate
  };
}

/** The schedule of an application, or Fineract's 403 when the engine cannot build one. */
export function scheduleOf(application: Pick<LoanApplication, 'scheduleTerms' | 'scheduleCharges' | 'options'>): LoanSchedule {
  try {
    return generateSchedule(application.scheduleTerms, application.scheduleCharges, application.options);
  } catch (err) {
    if (err instanceof ScheduleError || err instanceof ScheduleDateError || err instanceof DateError) {
      // [A] Fineract has no single code for a schedule it cannot build (ScheduleDateException and others).
      throw domainRuleViolation('error.msg.loan.schedule.cannot.be.generated', err.message);
    }
    throw err;
  }
}

/** Handle `POST /loans?command=calculateLoanSchedule`. */
export async function calculateLoanSchedule(req: Request): Promise<LoanScheduleData> {
  const application = await readLoanApplication(req);
  return loanScheduleData(scheduleOf(application), application.currency, application.businessDate);
}
