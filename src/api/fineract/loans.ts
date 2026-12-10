/**
 * `/loans` (Fineract [V] `LoansApiResource`; 05-modules/loan-products.md FR-LP-03, compat L1 and L2).
 * Lending capability. The loan template and the schedule calculation so far; applications and the loan
 * lifecycle arrive later in P2.
 *
 *   GET /loans/template?templateType=individual&clientId=..[&productId=..][&activeOnly=true]
 *       [&staffInSelectedOfficeOnly=true]
 *   POST /loans?command=calculateLoanSchedule   (./loan-schedule.ts; CALCULATE_LOANSCHEDULE)
 *
 * Without `productId`: the client and the product options. With it: the product's resolved defaults
 * (terms and charges, as a new loan would get them), which veend-tenant sends back when it calculates
 * and creates a loan (`termPeriodFrequencyType.id`, `repaymentEvery`, `repaymentFrequencyType.id`,
 * `interestRatePerPeriod`, `amortizationType.id`, `interestType.id`, `interestCalculationPeriodType.id`,
 * `transactionProcessingStrategyId`, `charges[].{chargeId, amount}`).
 *
 * - `activeOnly=true` lists only products open on the business date. Product options include system
 *   (on-lending) products: hiding them is for customer-facing channels, not this API.
 * - Only `templateType=individual` is served; other types (group, jlg, collateral, ...) get 400.
 * - Loan officer options arrive with loans; `staffInSelectedOfficeOnly` is accepted and changes nothing.
 * Reads need READ_LOAN.
 */

import type { Request } from 'express';
import {
  AMORTIZATION_TYPES,
  CHARGE_CALCULATION_TYPES,
  CHARGE_PAYMENT_MODES,
  CHARGE_TIME_TYPES,
  DAYS_IN_MONTH_TYPES,
  DAYS_IN_YEAR_TYPES,
  enumEntry,
  FEE_FREQUENCIES,
  fromTerms,
  INTEREST_CALCULATION_PERIOD_TYPES,
  INTEREST_RATE_FREQUENCY_TYPES,
  INTEREST_TYPES,
  isActiveOn,
  isPercentage,
  readLoanProducts,
  REPAYMENT_FREQUENCY_TYPES,
  TERM_FREQUENCY_TYPES,
  TRANSACTION_PROCESSING_STRATEGIES,
  type Charge,
  type LoanProduct
} from '../../capabilities/lending/contract.js';
import { readClient } from '../../kernel/clients/contract.js';
import type { RouteSpec } from './access.js';
import { currencyLookup, type CurrencyLookup } from './charges.js';
import { notFound, parameterErrorWithValue, validationErrors } from './errors.js';
import { badCommand, queryText, tenantKeyOf } from './inputs.js';
import { calculateLoanSchedule } from './loan-schedule.js';
import { annualRate, productLookups, type ProductLookups } from './loanproducts.js';
import { apiDecimal, fineractDate, type ApiDecimal, type EnumOption } from './serializers.js';

/** A product charge as a new loan would carry it (Fineract's `LoanChargeData` in a template). */
export interface LoanChargeTemplateData {
  chargeId: number;
  name: string;
  currency: ReturnType<CurrencyLookup>;
  amount: ApiDecimal;
  percentage?: ApiDecimal;
  amountOrPercentage: ApiDecimal;
  chargeTimeType: EnumOption;
  chargeCalculationType: EnumOption;
  chargePaymentMode: EnumOption;
  penalty: boolean;
  minCap?: ApiDecimal;
  maxCap?: ApiDecimal;
  feeInterval?: number;
  feeFrequency?: EnumOption;
}

export function loanChargeTemplateData(c: Charge, currency: CurrencyLookup): LoanChargeTemplateData {
  const definition = apiDecimal(c.amount);
  return {
    chargeId: c.id,
    name: c.name,
    currency: currency(c.currencyCode),
    amount: definition,
    ...(isPercentage(c.calculationType) ? { percentage: definition } : {}),
    amountOrPercentage: definition,
    chargeTimeType: enumEntry(CHARGE_TIME_TYPES, c.timeType),
    chargeCalculationType: enumEntry(CHARGE_CALCULATION_TYPES, c.calculationType),
    chargePaymentMode: enumEntry(CHARGE_PAYMENT_MODES, c.paymentMode),
    penalty: c.penalty,
    ...(c.minCap !== undefined ? { minCap: apiDecimal(c.minCap) } : {}),
    ...(c.maxCap !== undefined ? { maxCap: apiDecimal(c.maxCap) } : {}),
    ...(c.feeInterval !== undefined ? { feeInterval: c.feeInterval } : {}),
    ...(c.feeFrequency !== undefined ? { feeFrequency: enumEntry(FEE_FREQUENCIES, c.feeFrequency) } : {})
  };
}

/** The product's defaults for a new loan. */
export function productDefaults(p: LoanProduct, lookups: ProductLookups) {
  const f = fromTerms(p.terms);
  const currency = currencyLookup(lookups.currencies);
  const strategy = TRANSACTION_PROCESSING_STRATEGIES.find((s) => s.code === f.transactionProcessingStrategyCode);
  const base = currency(f.currencyCode);
  return {
    loanProductId: p.id,
    loanProductName: p.name,
    ...(p.description ? { loanProductDescription: p.description } : {}),
    currency: { ...base, decimalPlaces: f.digitsAfterDecimal, inMultiplesOf: f.inMultiplesOf },
    principal: apiDecimal(f.principal),
    termFrequency: f.numberOfRepayments * f.repaymentEvery,
    termPeriodFrequencyType: enumEntry(TERM_FREQUENCY_TYPES, f.repaymentFrequencyType),
    numberOfRepayments: f.numberOfRepayments,
    repaymentEvery: f.repaymentEvery,
    repaymentFrequencyType: enumEntry(REPAYMENT_FREQUENCY_TYPES, f.repaymentFrequencyType),
    interestRatePerPeriod: apiDecimal(f.interestRatePerPeriod),
    interestRateFrequencyType: enumEntry(INTEREST_RATE_FREQUENCY_TYPES, f.interestRateFrequencyType),
    annualInterestRate: annualRate(f.interestRatePerPeriod, p.terms.interest.per),
    amortizationType: enumEntry(AMORTIZATION_TYPES, f.amortizationType),
    interestType: enumEntry(INTEREST_TYPES, f.interestType),
    interestCalculationPeriodType: enumEntry(INTEREST_CALCULATION_PERIOD_TYPES, f.interestCalculationPeriodType),
    allowPartialPeriodInterestCalcualtion: f.allowPartialPeriodInterestCalcualtion,
    ...(strategy ? { transactionProcessingStrategyId: strategy.id, transactionProcessingStrategyName: strategy.name } : {}),
    transactionProcessingStrategyCode: f.transactionProcessingStrategyCode,
    graceOnPrincipalPayment: f.graceOnPrincipalPayment,
    graceOnInterestPayment: f.graceOnInterestPayment,
    graceOnInterestCharged: f.graceOnInterestCharged,
    graceOnArrearsAgeing: f.graceOnArrearsAgeing,
    inArrearsTolerance: apiDecimal(f.inArrearsTolerance),
    daysInMonthType: enumEntry(DAYS_IN_MONTH_TYPES, f.daysInMonthType),
    daysInYearType: enumEntry(DAYS_IN_YEAR_TYPES, f.daysInYearType),
    isLoanProductLinkedToFloatingRate: false,
    isInterestRecalculationEnabled: false,
    multiDisburseLoan: false,
    canUseForTopup: f.canUseForTopup,
    isTopup: false,
    charges: f.charges.flatMap((id) => {
      const c = lookups.charges.get(id);
      return c?.active ? [loanChargeTemplateData(c, currency)] : [];
    })
  };
}

const clientNotFound = (id: string | number) => notFound('error.msg.client.id.invalid', `Client with identifier ${id} does not exist`, id);
const loanProductNotFound = (id: string | number) => notFound('error.msg.loanproduct.id.invalid', `Loan product with identifier ${id} does not exist`, id);

function queryId(req: Request, name: string, missing: (raw: string) => Error): number | undefined {
  const raw = queryText(req, name);
  if (raw === undefined) return undefined;
  if (!/^[1-9]\d{0,15}$/.test(raw)) throw missing(raw);
  return Number(raw);
}

export const LOAN_ROUTES: readonly RouteSpec[] = [
  {
    method: 'post',
    path: '/',
    access: { permission: 'CALCULATE_LOANSCHEDULE' },
    handler: async (req, res) => {
      // Loan applications (no command) arrive with the loan lifecycle; only the calculation is served.
      const command = queryText(req, 'command');
      if (command !== 'calculateLoanSchedule') throw badCommand('loan', command, ['calculateLoanSchedule']);
      res.json(await calculateLoanSchedule(req));
    }
  },
  {
    method: 'get',
    path: '/template',
    access: { permission: 'READ_LOAN' },
    handler: async (req, res) => {
      const templateType = queryText(req, 'templateType') ?? 'individual';
      if (templateType !== 'individual') {
        throw validationErrors([
          parameterErrorWithValue(
            'validation.msg.loan.template.type.not.supported',
            `Loan template type \`${templateType}\` is not supported; only \`individual\` is.`,
            'templateType',
            templateType
          )
        ]);
      }
      const tenantKey = tenantKeyOf(req);
      const clientId = queryId(req, 'clientId', clientNotFound);
      const productId = queryId(req, 'productId', loanProductNotFound);
      const [client, products, lookups] = await Promise.all([
        clientId === undefined ? undefined : readClient(tenantKey, clientId),
        readLoanProducts(tenantKey),
        productLookups(tenantKey)
      ]);
      if (clientId !== undefined && !client) throw clientNotFound(clientId);
      const product = productId === undefined ? undefined : products.find((p) => p.id === productId);
      if (productId !== undefined && !product) throw loanProductNotFound(productId);

      const activeOnly = queryText(req, 'activeOnly') === 'true';
      const options = products.filter((p) => !activeOnly || isActiveOn(p, lookups.businessDate)).map((p) => ({ id: p.id, name: p.name }));
      res.json({
        ...(client
          ? { clientId: client.id, clientAccountNo: client.accountNo, clientName: client.displayName, clientOfficeId: client.officeId }
          : {}),
        ...(product ? productDefaults(product, lookups) : {}),
        timeline: { expectedDisbursementDate: fineractDate(lookups.businessDate) },
        productOptions: options
      });
    }
  }
];
