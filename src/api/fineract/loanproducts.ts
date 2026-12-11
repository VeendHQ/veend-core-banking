/**
 * `/loanproducts` (Fineract [V] `LoanProductsApiResource`; 05-modules/loan-products.md §8, compat P1–P3).
 * Lending capability.
 *
 *   GET  /loanproducts                        LoanProductData[]
 *   GET  /loanproducts/template               defaults and options for a new product (FR-LP-02)
 *   GET  /loanproducts/{id}[?template=true]   LoanProductData (+ the template's options)
 *   GET  /loanproducts/{id}/versions          [Extension] the product's term versions, oldest first (FR-LP-04)
 *   POST /loanproducts                        CREATE_LOANPRODUCT → { resourceId }
 *   PUT  /loanproducts/{id}                   UPDATE_LOANPRODUCT → { resourceId, changes }
 *
 * Reads need READ_LOANPRODUCT. The rules are in src/capabilities/lending/products/commands.ts.
 *
 * Echo tolerance (compat P3): veend-tenant reads `GET /loanproducts/{id}?template=true`, changes a few
 * fields and sends the whole object back with PUT. So a write body is normalised first:
 *  - enum objects (`{ id, code, value }`) become their id; `currency` gives `currencyCode`,
 *    `digitsAfterDecimal` and `inMultiplesOf`; `[y, m, d]` dates become ISO dates; `charges` and the
 *    mapping lists in their read shape become ids; `transactionProcessingStrategyId` becomes its code;
 *  - fields only the read shape has (`status`, `annualInterestRate`, `accountingMappings`, `*Options`,
 *    ...) are dropped;
 *  - Fineract features Fineract-Mod does not offer (borrower cycles, interest recalculation, tranches,
 *    ...) are dropped at their default (false, null, empty), and refused with 400 otherwise.
 * Anything else unknown is refused with 400, as Fineract does.
 *
 * [A version] Field names are current Apache Fineract's; check them against D12. GL account names and
 * the `accountingMappingOptions` arrive with the chart of accounts (P3): mappings show `{ id }` only.
 */

import type { Request } from 'express';
import {
  ACCOUNTING_RULES,
  AMORTIZATION_TYPES,
  DAYS_IN_MONTH_TYPES,
  DAYS_IN_YEAR_TYPES,
  enumEntry,
  fromTerms,
  GL_ROLES,
  INTEREST_CALCULATION_PERIOD_TYPES,
  INTEREST_RATE_FREQUENCY_TYPES,
  INTEREST_TYPES,
  isActiveOn,
  readCharges,
  readLoanProduct,
  readLoanProducts,
  readProductVersions,
  REPAYMENT_FREQUENCY_TYPES,
  TRANSACTION_PROCESSING_STRATEGIES,
  type Charge,
  type LoanProduct,
  type LoanProductTerms,
  readDelinquencyBuckets,
  type DelinquencyBucket
} from '../../capabilities/lending/contract.js';
import { readCurrencies, readPaymentTypes, type OrganisationCurrency, type PaymentType } from '../../kernel/organisation/contract.js';
import { readBusinessDate } from '../../platform/business-date/store.js';
import { Dec } from '../../platform/money/index.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { chargeData, currencyLookup, type ChargeData, type CurrencyLookup } from './charges.js';
import { commandRoute } from './commands.js';
import { delinquencyBucketData, type DelinquencyBucketData } from './delinquency.js';
import { notFound, parameterErrorWithValue, validationErrors } from './errors.js';
import { commandInput, idParam, tenantKeyOf } from './inputs.js';
import { currencyData, type CurrencyData } from './organisation.js';
import { apiDecimal, fineractDate, type ApiDecimal, type EnumOption, type FineractDate } from './serializers.js';

// ------------------------------------------------------------------------------------------- read shape

export interface LoanProductData {
  id: number;
  name: string;
  shortName: string;
  description?: string;
  externalId?: string;
  /** [Extension] hidden from customer-facing listings. */
  isSystem: boolean;
  /** [Extension] the current term version. */
  version: number;
  startDate?: FineractDate;
  closeDate?: FineractDate;
  status: 'loanProduct.active' | 'loanProduct.inActive';
  includeInBorrowerCycle: false;
  useBorrowerCycle: false;
  currency: CurrencyData;
  installmentAmountInMultiplesOf?: number;
  principal: ApiDecimal;
  minPrincipal?: ApiDecimal;
  maxPrincipal?: ApiDecimal;
  numberOfRepayments: number;
  minNumberOfRepayments?: number;
  maxNumberOfRepayments?: number;
  repaymentEvery: number;
  repaymentFrequencyType: EnumOption;
  interestRatePerPeriod: ApiDecimal;
  minInterestRatePerPeriod?: ApiDecimal;
  maxInterestRatePerPeriod?: ApiDecimal;
  interestRateFrequencyType: EnumOption;
  annualInterestRate: ApiDecimal;
  isLinkedToFloatingInterestRates: false;
  allowVariableInstallments: false;
  amortizationType: EnumOption;
  interestType: EnumOption;
  interestCalculationPeriodType: EnumOption;
  allowPartialPeriodInterestCalcualtion: boolean;
  inArrearsTolerance: ApiDecimal;
  transactionProcessingStrategyCode: string;
  transactionProcessingStrategyName: string;
  graceOnPrincipalPayment: number;
  graceOnInterestPayment: number;
  graceOnInterestCharged: number;
  graceOnArrearsAgeing: number;
  overdueDaysForNPA?: number;
  daysInMonthType: EnumOption;
  daysInYearType: EnumOption;
  isInterestRecalculationEnabled: false;
  canDefineInstallmentAmount: false;
  multiDisburseLoan: false;
  holdGuaranteeFunds: false;
  accountMovesOutOfNPAOnlyOnArrearsCompletion: false;
  isEqualAmortization: false;
  canUseForTopup: boolean;
  charges: ChargeData[];
  accountingRule: EnumOption;
  /** Fineract's `DelinquencyBucketData`; absent when the product has none. */
  delinquencyBucket?: DelinquencyBucketData;
  accountingMappings?: Record<string, { id: number }>;
  paymentChannelToFundSourceMappings?: Array<{ paymentType: { id: number; name?: string }; fundSourceAccount: { id: number } }>;
  feeToIncomeAccountMappings?: Array<{ charge: { id: number; name?: string; active?: boolean; penalty: false }; incomeAccount: { id: number } }>;
  penaltyToIncomeAccountMappings?: Array<{ charge: { id: number; name?: string; active?: boolean; penalty: true }; incomeAccount: { id: number } }>;
}

/** What a product's representation needs besides the product. */
export interface ProductLookups {
  currencies: readonly OrganisationCurrency[];
  charges: ReadonlyMap<number, Charge>;
  paymentTypes: ReadonlyMap<number, PaymentType>;
  buckets: ReadonlyMap<number, DelinquencyBucket>;
  businessDate: string;
}

/** Per month ×12, per year as is (Fineract's `annualInterestRate`). */
export const annualRate = (rate: string, per: LoanProductTerms['interest']['per']): ApiDecimal => apiDecimal(per === 'MONTH' ? new Dec(rate).times(12).toFixed() : rate);

/** The product's currency as Fineract shows it: the product's digits and multiple, the tenant's name. */
function productCurrency(t: LoanProductTerms, currencies: readonly OrganisationCurrency[]): CurrencyData {
  const base = currencyLookup(currencies)(t.currency.code);
  return { ...base, decimalPlaces: t.currency.digits, inMultiplesOf: t.currency.inMultiplesOf };
}

const strategyOf = (code: string) => TRANSACTION_PROCESSING_STRATEGIES.find((s) => s.code === code);
const num = (v: string | undefined) => (v === undefined ? undefined : apiDecimal(v));
const optional = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> => (value === undefined ? {} : ({ [key]: value } as Record<K, V>));

export function loanProductData(p: LoanProduct, lookups: ProductLookups): LoanProductData {
  const t = p.terms;
  const f = fromTerms(t);
  const currency: CurrencyLookup = currencyLookup(lookups.currencies);
  const defaults = p.glMappings.filter((m) => m.paymentTypeId === undefined && m.chargeId === undefined);
  const byPayment = p.glMappings.filter((m) => m.paymentTypeId !== undefined);
  const byCharge = p.glMappings.filter((m) => m.chargeId !== undefined);
  const chargeRef = (id: number) => {
    const c = lookups.charges.get(id);
    return { id, ...(c ? { name: c.name, active: c.active } : {}) };
  };
  const mapped = f.accountingRule !== 1;
  return {
    id: p.id,
    name: p.name,
    shortName: p.shortName,
    ...optional('description', p.description),
    ...optional('externalId', p.externalId),
    isSystem: p.isSystem,
    version: p.version,
    ...optional('startDate', fineractDate(p.startDate)),
    ...optional('closeDate', fineractDate(p.closeDate)),
    status: isActiveOn(p, lookups.businessDate) ? 'loanProduct.active' : 'loanProduct.inActive',
    includeInBorrowerCycle: false,
    useBorrowerCycle: false,
    currency: productCurrency(t, lookups.currencies),
    ...optional('installmentAmountInMultiplesOf', f.installmentAmountInMultiplesOf),
    principal: apiDecimal(f.principal),
    ...optional('minPrincipal', num(f.minPrincipal)),
    ...optional('maxPrincipal', num(f.maxPrincipal)),
    numberOfRepayments: f.numberOfRepayments,
    ...optional('minNumberOfRepayments', f.minNumberOfRepayments),
    ...optional('maxNumberOfRepayments', f.maxNumberOfRepayments),
    repaymentEvery: f.repaymentEvery,
    repaymentFrequencyType: enumEntry(REPAYMENT_FREQUENCY_TYPES, f.repaymentFrequencyType),
    interestRatePerPeriod: apiDecimal(f.interestRatePerPeriod),
    ...optional('minInterestRatePerPeriod', num(f.minInterestRatePerPeriod)),
    ...optional('maxInterestRatePerPeriod', num(f.maxInterestRatePerPeriod)),
    interestRateFrequencyType: enumEntry(INTEREST_RATE_FREQUENCY_TYPES, f.interestRateFrequencyType),
    annualInterestRate: annualRate(f.interestRatePerPeriod, t.interest.per),
    isLinkedToFloatingInterestRates: false,
    allowVariableInstallments: false,
    amortizationType: enumEntry(AMORTIZATION_TYPES, f.amortizationType),
    interestType: enumEntry(INTEREST_TYPES, f.interestType),
    interestCalculationPeriodType: enumEntry(INTEREST_CALCULATION_PERIOD_TYPES, f.interestCalculationPeriodType),
    allowPartialPeriodInterestCalcualtion: f.allowPartialPeriodInterestCalcualtion,
    inArrearsTolerance: apiDecimal(f.inArrearsTolerance),
    transactionProcessingStrategyCode: f.transactionProcessingStrategyCode,
    transactionProcessingStrategyName: strategyOf(f.transactionProcessingStrategyCode)?.name ?? f.transactionProcessingStrategyCode,
    graceOnPrincipalPayment: f.graceOnPrincipalPayment,
    graceOnInterestPayment: f.graceOnInterestPayment,
    graceOnInterestCharged: f.graceOnInterestCharged,
    graceOnArrearsAgeing: f.graceOnArrearsAgeing,
    ...optional('overdueDaysForNPA', f.overdueDaysForNPA),
    daysInMonthType: enumEntry(DAYS_IN_MONTH_TYPES, f.daysInMonthType),
    daysInYearType: enumEntry(DAYS_IN_YEAR_TYPES, f.daysInYearType),
    isInterestRecalculationEnabled: false,
    canDefineInstallmentAmount: false,
    multiDisburseLoan: false,
    holdGuaranteeFunds: false,
    accountMovesOutOfNPAOnlyOnArrearsCompletion: false,
    isEqualAmortization: false,
    canUseForTopup: f.canUseForTopup,
    charges: f.charges.flatMap((id) => {
      const c = lookups.charges.get(id);
      return c ? [chargeData(c, currency)] : [];
    }),
    accountingRule: enumEntry(ACCOUNTING_RULES, f.accountingRule),
    ...(p.delinquencyBucketId !== undefined && lookups.buckets.has(p.delinquencyBucketId)
      ? { delinquencyBucket: delinquencyBucketData(lookups.buckets.get(p.delinquencyBucketId)!) }
      : {}),
    ...(mapped
      ? {
          accountingMappings: Object.fromEntries(
            defaults.flatMap((m) => {
              const role = GL_ROLES.find((r) => r.role === m.role);
              return role ? [[role.mappingKey, { id: m.glAccountId }]] : [];
            })
          ),
          paymentChannelToFundSourceMappings: byPayment.map((m) => ({
            paymentType: { id: m.paymentTypeId!, ...optional('name', lookups.paymentTypes.get(m.paymentTypeId!)?.name) },
            fundSourceAccount: { id: m.glAccountId }
          })),
          feeToIncomeAccountMappings: byCharge
            .filter((m) => m.role === 'INCOME_FROM_FEES')
            .map((m) => ({ charge: { ...chargeRef(m.chargeId!), penalty: false as const }, incomeAccount: { id: m.glAccountId } })),
          penaltyToIncomeAccountMappings: byCharge
            .filter((m) => m.role === 'INCOME_FROM_PENALTIES')
            .map((m) => ({ charge: { ...chargeRef(m.chargeId!), penalty: true as const }, incomeAccount: { id: m.glAccountId } }))
        }
      : {})
  };
}

export async function productLookups(tenantKey: string): Promise<ProductLookups> {
  const [currencies, charges, paymentTypes, buckets, businessDate] = await Promise.all([
    readCurrencies(tenantKey),
    readCharges(tenantKey),
    readPaymentTypes(tenantKey),
    readDelinquencyBuckets(tenantKey),
    withTenantTx(tenantKey, readBusinessDate)
  ]);
  return {
    currencies,
    charges: new Map(charges.map((c) => [c.id, c])),
    paymentTypes: new Map(paymentTypes.map((p) => [p.id, p])),
    buckets: new Map(buckets.map((b) => [b.id, b])),
    businessDate
  };
}

/** The template's option lists (FR-LP-02); strategies in id order, so veend-tenant's `[0]` is the standard one. */
function templateOptions(lookups: ProductLookups) {
  const charges = [...lookups.charges.values()].filter((c) => c.active);
  const currency = currencyLookup(lookups.currencies);
  return {
    currencyOptions: lookups.currencies.filter((c) => c.enabled).map(currencyData),
    repaymentFrequencyTypeOptions: REPAYMENT_FREQUENCY_TYPES,
    interestRateFrequencyTypeOptions: INTEREST_RATE_FREQUENCY_TYPES,
    amortizationTypeOptions: AMORTIZATION_TYPES,
    interestTypeOptions: INTEREST_TYPES,
    interestCalculationPeriodTypeOptions: INTEREST_CALCULATION_PERIOD_TYPES,
    transactionProcessingStrategyOptions: TRANSACTION_PROCESSING_STRATEGIES,
    chargeOptions: charges.filter((c) => !c.penalty).map((c) => chargeData(c, currency)),
    penaltyOptions: charges.filter((c) => c.penalty).map((c) => chargeData(c, currency)),
    accountingRuleOptions: ACCOUNTING_RULES,
    paymentTypeOptions: [...lookups.paymentTypes.values()].filter((p) => p.isActive).map((p) => ({ id: p.id, name: p.name, ...optional('description', p.description) })),
    daysInMonthTypeOptions: DAYS_IN_MONTH_TYPES,
    daysInYearTypeOptions: DAYS_IN_YEAR_TYPES,
    delinquencyBucketOptions: [...lookups.buckets.values()].map(delinquencyBucketData)
  };
}

/** The defaults a new product starts from (FR-LP-02): Fineract's, in the tenant's base currency. */
function templateDefaults(lookups: ProductLookups, baseCurrency: string | undefined) {
  const base = lookups.currencies.find((c) => c.code === baseCurrency && c.enabled) ?? lookups.currencies.find((c) => c.enabled);
  return {
    ...(base ? { currency: currencyData(base) } : {}),
    includeInBorrowerCycle: false,
    useBorrowerCycle: false,
    repaymentFrequencyType: enumEntry(REPAYMENT_FREQUENCY_TYPES, 2),
    interestRateFrequencyType: enumEntry(INTEREST_RATE_FREQUENCY_TYPES, 2),
    amortizationType: enumEntry(AMORTIZATION_TYPES, 1),
    interestType: enumEntry(INTEREST_TYPES, 0),
    interestCalculationPeriodType: enumEntry(INTEREST_CALCULATION_PERIOD_TYPES, 1),
    daysInMonthType: enumEntry(DAYS_IN_MONTH_TYPES, 1),
    daysInYearType: enumEntry(DAYS_IN_YEAR_TYPES, 1),
    accountingRule: enumEntry(ACCOUNTING_RULES, 1),
    transactionProcessingStrategyCode: TRANSACTION_PROCESSING_STRATEGIES[0].code,
    isInterestRecalculationEnabled: false,
    multiDisburseLoan: false,
    canUseForTopup: false
  };
}

// ------------------------------------------------------------------------------------------- write input

/** The command's own parameters (besides the GL account ids). */
const PRODUCT_FIELDS = [
  'name',
  'shortName',
  'description',
  'externalId',
  'isSystem',
  'startDate',
  'closeDate',
  'currencyCode',
  'digitsAfterDecimal',
  'inMultiplesOf',
  'installmentAmountInMultiplesOf',
  'principal',
  'minPrincipal',
  'maxPrincipal',
  'numberOfRepayments',
  'minNumberOfRepayments',
  'maxNumberOfRepayments',
  'repaymentEvery',
  'repaymentFrequencyType',
  'interestRatePerPeriod',
  'minInterestRatePerPeriod',
  'maxInterestRatePerPeriod',
  'interestRateFrequencyType',
  'interestType',
  'amortizationType',
  'interestCalculationPeriodType',
  'allowPartialPeriodInterestCalcualtion',
  'daysInYearType',
  'daysInMonthType',
  'transactionProcessingStrategyCode',
  'graceOnPrincipalPayment',
  'graceOnInterestPayment',
  'graceOnInterestCharged',
  'inArrearsTolerance',
  'graceOnArrearsAgeing',
  'overdueDaysForNPA',
  'accountingRule',
  'canUseForTopup',
  'delinquencyBucketId',
  'charges',
  'paymentChannelToFundSourceMappings',
  'feeToIncomeAccountMappings',
  'penaltyToIncomeAccountMappings',
  ...GL_ROLES.map((r) => r.param)
];
const PRODUCT_DECIMALS = ['principal', 'minPrincipal', 'maxPrincipal', 'interestRatePerPeriod', 'minInterestRatePerPeriod', 'maxInterestRatePerPeriod', 'inArrearsTolerance'];
const PRODUCT_DATES = ['startDate', 'closeDate'];
const ENUM_FIELDS = [
  'repaymentFrequencyType',
  'interestRateFrequencyType',
  'interestType',
  'amortizationType',
  'interestCalculationPeriodType',
  'daysInYearType',
  'daysInMonthType',
  'accountingRule'
];

/** Fields only the read shape has: dropped from a write body. */
const READ_ONLY = new Set([
  'id',
  'version',
  'status',
  'currency',
  'annualInterestRate',
  'transactionProcessingStrategyName',
  'accountingMappings',
  'isFloatingInterestRateCalculationAllowed',
  'outstandingLoanBalance',
  'delinquencyBucket'
]);

/** Fineract features Fineract-Mod does not offer: fine at their default, 400 otherwise. */
const OFF_FEATURES = [
  'includeInBorrowerCycle',
  'useBorrowerCycle',
  'isLinkedToFloatingInterestRates',
  'allowVariableInstallments',
  'isInterestRecalculationEnabled',
  'canDefineInstallmentAmount',
  'multiDisburseLoan',
  'disallowExpectedDisbursements',
  'allowApprovedDisbursedAmountsOverApplied',
  'holdGuaranteeFunds',
  'accountMovesOutOfNPAOnlyOnArrearsCompletion',
  'isEqualAmortization',
  'isRatesEnabled',
  'enableDownPayment',
  'enableInstallmentLevelDelinquency',
  'fundId',
  'minimumGap',
  'maximumGap',
  'maxTrancheCount',
  'outstandingLoanBalance',
  'principalThresholdForLastInstallment',
  'fixedPrincipalPercentagePerInstallment',
  'minimumDaysBetweenDisbursalAndFirstRepayment',
  'principalVariationsForBorrowerCycle',
  'interestRateVariationsForBorrowerCycle',
  'numberOfRepaymentVariationsForBorrowerCycle',
  'rates'
];
const atDefault = (v: unknown) => v === false || v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const idIn = (v: unknown): unknown => record(v)?.id ?? v;
const isDateTriple = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n));
const isoOf = ([y, m, d]: [number, number, number]) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** A write body with the read shape's echoes turned into command fields (see the module comment). */
export function normaliseProductBody(raw: unknown): { body: Record<string, unknown>; isoDates: string[] } {
  const src = record(raw) ?? {};
  const body: Record<string, unknown> = {};
  const isoDates: string[] = [];
  for (const [key, value] of Object.entries(src)) {
    if (READ_ONLY.has(key) || key.endsWith('Options')) continue;
    if (OFF_FEATURES.includes(key) && atDefault(value)) continue;
    if (ENUM_FIELDS.includes(key)) body[key] = idIn(value);
    else if (PRODUCT_DATES.includes(key) && isDateTriple(value)) {
      body[key] = isoOf(value);
      isoDates.push(key);
    } else if (key === 'charges' && Array.isArray(value)) {
      body[key] = value.map((c) => record(c)?.chargeId ?? idIn(c));
    } else if (key === 'paymentChannelToFundSourceMappings' && Array.isArray(value)) {
      body[key] = value.map((m) => {
        const r = record(m);
        return r && ('paymentType' in r || 'fundSourceAccount' in r) ? { paymentTypeId: idIn(r.paymentType), fundSourceAccountId: idIn(r.fundSourceAccount) } : m;
      });
    } else if ((key === 'feeToIncomeAccountMappings' || key === 'penaltyToIncomeAccountMappings') && Array.isArray(value)) {
      body[key] = value.map((m) => {
        const r = record(m);
        return r && ('charge' in r || 'incomeAccount' in r) ? { chargeId: idIn(r.charge), incomeAccountId: idIn(r.incomeAccount) } : m;
      });
    } else body[key] = value;
  }

  const currency = record(src.currency);
  if (currency) {
    if (body.currencyCode === undefined && currency.code !== undefined) body.currencyCode = currency.code;
    if (body.digitsAfterDecimal === undefined && currency.decimalPlaces !== undefined) body.digitsAfterDecimal = currency.decimalPlaces;
    if (body.inMultiplesOf === undefined && currency.inMultiplesOf !== undefined) body.inMultiplesOf = currency.inMultiplesOf;
  }

  if ('transactionProcessingStrategyId' in body) {
    const id = body.transactionProcessingStrategyId;
    delete body.transactionProcessingStrategyId;
    const strategy = TRANSACTION_PROCESSING_STRATEGIES.find((s) => s.id === Number(id));
    if (!strategy) {
      const ids = TRANSACTION_PROCESSING_STRATEGIES.map((s) => s.id);
      throw validationErrors([
        parameterErrorWithValue(
          'validation.msg.loanproduct.transactionProcessingStrategyId.is.not.one.of.expected.enumerations',
          `The parameter \`transactionProcessingStrategyId\` must be one of [ ${ids.join(', ')} ] .`,
          'transactionProcessingStrategyId',
          id === null || id === undefined ? null : String(id),
          ids
        )
      ]);
    }
    if (body.transactionProcessingStrategyCode === undefined) body.transactionProcessingStrategyCode = strategy.code;
  }
  return { body, isoDates };
}

function productInput(req: Request, extra?: Record<string, unknown>): Record<string, unknown> {
  const { body, isoDates } = normaliseProductBody(req.body);
  return commandInput(req, {
    body,
    supported: PRODUCT_FIELDS,
    decimals: PRODUCT_DECIMALS,
    dates: PRODUCT_DATES.filter((d) => !isoDates.includes(d)),
    ...(extra ? { extra } : {})
  });
}

// ------------------------------------------------------------------------------------------- routes

const loanProductNotFound = (id: string | number) => notFound('error.msg.loanproduct.id.invalid', `Loan product with identifier ${id} does not exist`, id);
const productIdOf = (req: Request) => idParam(req, 'productId', loanProductNotFound);

export const LOAN_PRODUCT_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_LOANPRODUCT' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const [products, lookups] = await Promise.all([readLoanProducts(tenantKey), productLookups(tenantKey)]);
      res.json(products.map((p) => loanProductData(p, lookups)));
    }
  },
  {
    method: 'get',
    path: '/template',
    access: { permission: 'READ_LOANPRODUCT' },
    handler: async (req, res) => {
      const lookups = await productLookups(tenantKeyOf(req));
      res.json({ ...templateDefaults(lookups, req.tenant?.baseCurrency), ...templateOptions(lookups) });
    }
  },
  {
    method: 'get',
    path: '/:productId',
    access: { permission: 'READ_LOANPRODUCT' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const id = productIdOf(req);
      const [product, lookups] = await Promise.all([readLoanProduct(tenantKey, id), productLookups(tenantKey)]);
      if (!product) throw loanProductNotFound(id);
      const data = loanProductData(product, lookups);
      res.json(req.query.template === 'true' ? { ...data, ...templateOptions(lookups) } : data);
    }
  },
  {
    method: 'get',
    path: '/:productId/versions',
    access: { permission: 'READ_LOANPRODUCT' },
    handler: async (req, res) => {
      const id = productIdOf(req);
      const versions = await readProductVersions(tenantKeyOf(req), id);
      if (!versions) throw loanProductNotFound(id);
      res.json(
        versions.map((v) => ({
          version: v.version,
          createdAt: v.createdAt.toISOString(),
          createdBy: v.createdBy,
          terms: v.terms
        }))
      );
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_LOANPRODUCT', input: (req) => productInput(req) }),
  commandRoute({ method: 'put', path: '/:productId', command: 'UPDATE_LOANPRODUCT', input: (req) => productInput(req, { loanProductId: productIdOf(req) }) })
];

