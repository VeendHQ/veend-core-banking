/**
 * Loan products (05-modules/loan-products.md FR-LP-01, FR-LP-04..07, BR-LP-01..06; Fineract
 * `/loanproducts`, compat P2–P3). Lending capability.
 *
 *   CREATE_LOANPRODUCT  Fineract's flat product fields (./terms.ts `ProductTermFields`) plus name,
 *                       shortName, description, externalId, startDate, closeDate, the GL ids and
 *                       mappings, and isSystem [Extension]               → { resourceId }
 *   UPDATE_LOANPRODUCT  { loanProductId, ...the same fields, each optional } → { resourceId, changes }
 *
 * - Versions (FR-LP-04, BR-LP-05): a change to the terms (anything but the product's name, short name,
 *   description, external id, dates, GL mappings and isSystem) adds a version; loans approved later
 *   use the new version, earlier loans keep theirs.
 * - BR-LP-01: min ≤ default ≤ max for principal, repayments and rate (each bound optional).
 * - BR-LP-02: short names are unique ignoring case. A Fineract-compat Basic caller (veend-tenant,
 *   which takes the first 3 letters of the name) gets a free variant instead of a refusal
 *   (`SAL` → `SAL1`, `ABCD` → `ABC1`, ...), named in `changes.shortName` [Extension]; other callers get 403.
 * - BR-LP-03: an accounting rule other than NONE needs every required role mapped (400 naming the
 *   parameter). [A] P3: the ledger's migration checks every stored GL id against the chart of
 *   accounts (active detail account of the right type); until then ids are stored as given, and the
 *   tenant default template (FR-LP-07) arrives with the chart.
 * - BR-LP-06: the currency must be enabled, and the product's digits may not exceed the currency's.
 * - Attached charges must exist, be active and be in the product's currency; fee and penalty income
 *   mappings must name fee and penalty charges; payment-type mappings must name payment types.
 * - BR-LP-04 (no rule change while loans are open) joins with loans (P3).
 * [A version] Fineract's codes for the range and mapping rules are not verified against D12.
 */

import { z, ZodError, type ZodIssue } from 'zod';
import { defineCommand, type CommandContext } from '../../../platform/commands/define.js';
import { CommandValidationError, DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../../platform/commands/errors.js';
import { Dec } from '../../../platform/money/index.js';
import { uniqueViolation, type TxHandle } from '../../../platform/tx/index.js';
import { findCurrency, findPaymentType } from '../../../kernel/organisation/contract.js';
import { findGlAccounts, GL_ACCOUNT_TYPES, GL_ACCOUNT_USAGES, glAccountNotFound, typeName, type GlAccountTypeName } from '../../../kernel/accounting/contract.js';
import { chargesByIds } from '../charges/store.js';
import { bucketNotFound, defaultBucketId, findBucket } from '../delinquency/store.js';
import { decimal, entityId, idOf, nonNegativeDecimal, sameDecimal, text } from '../shared.js';
import { findProduct, productNotFound, type GlMapping, type LoanProduct } from './store.js';
import {
  ACCOUNTING_RULES,
  accountingRuleOf,
  AMORTIZATION_TYPES,
  DAYS_IN_MONTH_TYPES,
  DAYS_IN_YEAR_TYPES,
  FIELD_DEFAULTS,
  fromTerms,
  GL_ROLES,
  INTEREST_CALCULATION_PERIOD_TYPES,
  INTEREST_RATE_FREQUENCY_TYPES,
  INTEREST_TYPES,
  REPAYMENT_FREQUENCY_TYPES,
  requiredRoles,
  toTerms,
  TRANSACTION_PROCESSING_STRATEGIES,
  type ProductTermFields
} from './terms.js';

const RESOURCE = 'loanproduct';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const custom = (path: string, code: string, message: string): ZodIssue => ({ code: z.ZodIssueCode.custom, path: [path], message, params: { fineractCode: code } });

/** An integer from a JSON number or a digit string (veend-tenant sends `digitsAfterDecimal: '2'`). */
const int = (min: number, max: number) => z.union([z.number(), z.string().regex(/^\d{1,9}$/).transform(Number)]).pipe(z.number().int().min(min).max(max));

const oneOf = (param: string, ids: readonly number[]) =>
  int(Math.min(...ids), Math.max(...ids)).superRefine((v, ctx) => {
    if (!ids.includes(v)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `The parameter \`${param}\` must be one of [ ${ids.join(', ')} ] .`,
        params: { fineractCode: `validation.msg.${RESOURCE}.${param}.is.not.one.of.expected.enumerations` }
      });
    }
  });
const ids = (list: ReadonlyArray<{ id: number }>) => list.map((e) => e.id);
const positiveDecimal = decimal.refine((v) => new Dec(v).isPositive(), { message: 'The value must be greater than zero.' });
const isoDate = z.string().regex(ISO_DATE);

const fields = {
  name: text(100),
  shortName: text(4),
  description: z.string().trim().max(500).nullable(),
  externalId: text(100).nullable(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  digitsAfterDecimal: int(0, 6),
  inMultiplesOf: int(0, 1_000_000),
  installmentAmountInMultiplesOf: int(1, 1_000_000).nullable(),
  principal: positiveDecimal,
  minPrincipal: positiveDecimal.nullable(),
  maxPrincipal: positiveDecimal.nullable(),
  numberOfRepayments: int(1, 10_000),
  minNumberOfRepayments: int(1, 10_000).nullable(),
  maxNumberOfRepayments: int(1, 10_000).nullable(),
  repaymentEvery: int(1, 1_000),
  repaymentFrequencyType: oneOf('repaymentFrequencyType', ids(REPAYMENT_FREQUENCY_TYPES)),
  interestRatePerPeriod: nonNegativeDecimal,
  minInterestRatePerPeriod: nonNegativeDecimal.nullable(),
  maxInterestRatePerPeriod: nonNegativeDecimal.nullable(),
  interestRateFrequencyType: oneOf('interestRateFrequencyType', ids(INTEREST_RATE_FREQUENCY_TYPES)),
  interestType: oneOf('interestType', ids(INTEREST_TYPES)),
  amortizationType: oneOf('amortizationType', ids(AMORTIZATION_TYPES)),
  interestCalculationPeriodType: oneOf('interestCalculationPeriodType', ids(INTEREST_CALCULATION_PERIOD_TYPES)),
  allowPartialPeriodInterestCalcualtion: z.boolean(),
  daysInYearType: oneOf('daysInYearType', ids(DAYS_IN_YEAR_TYPES)),
  daysInMonthType: oneOf('daysInMonthType', ids(DAYS_IN_MONTH_TYPES)),
  transactionProcessingStrategyCode: z.string().superRefine((v, ctx) => {
    const codes = TRANSACTION_PROCESSING_STRATEGIES.map((s) => s.code);
    if (!codes.includes(v)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `The parameter \`transactionProcessingStrategyCode\` must be one of [ ${codes.join(', ')} ] .`,
        params: { fineractCode: `validation.msg.${RESOURCE}.transactionProcessingStrategyCode.is.not.one.of.expected.enumerations` }
      });
    }
  }),
  graceOnPrincipalPayment: int(0, 10_000),
  graceOnInterestPayment: int(0, 10_000),
  graceOnInterestCharged: int(0, 10_000),
  inArrearsTolerance: nonNegativeDecimal,
  graceOnArrearsAgeing: int(0, 10_000),
  overdueDaysForNPA: int(0, 10_000).nullable(),
  accountingRule: oneOf('accountingRule', ids(ACCOUNTING_RULES)),
  canUseForTopup: z.boolean(),
  charges: z.array(entityId).max(50),
  startDate: isoDate.nullable(),
  closeDate: isoDate.nullable(),
  isSystem: z.boolean(),
  delinquencyBucketId: entityId.nullable(),
  paymentChannelToFundSourceMappings: z.array(z.object({ paymentTypeId: entityId, fundSourceAccountId: entityId }).strict()).max(50),
  feeToIncomeAccountMappings: z.array(z.object({ chargeId: entityId, incomeAccountId: entityId }).strict()).max(50),
  penaltyToIncomeAccountMappings: z.array(z.object({ chargeId: entityId, incomeAccountId: entityId }).strict()).max(50)
};
const glFields = Object.fromEntries(GL_ROLES.map((r) => [r.param, entityId.nullable().optional()])) as Record<string, z.ZodOptional<z.ZodNullable<typeof entityId>>>;

const optionalFields = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()])) as {
  [K in keyof typeof fields]: z.ZodOptional<(typeof fields)[K]>;
};

const createSchema = z
  .object({
    ...optionalFields,
    ...glFields,
    name: fields.name,
    shortName: fields.shortName,
    currencyCode: fields.currencyCode,
    digitsAfterDecimal: fields.digitsAfterDecimal,
    principal: fields.principal,
    numberOfRepayments: fields.numberOfRepayments,
    repaymentEvery: fields.repaymentEvery,
    repaymentFrequencyType: fields.repaymentFrequencyType,
    interestRatePerPeriod: fields.interestRatePerPeriod,
    interestRateFrequencyType: fields.interestRateFrequencyType,
    interestType: fields.interestType,
    amortizationType: fields.amortizationType,
    interestCalculationPeriodType: fields.interestCalculationPeriodType,
    transactionProcessingStrategyCode: fields.transactionProcessingStrategyCode,
    accountingRule: fields.accountingRule
  })
  .strict();

const updateSchema = z.object({ loanProductId: entityId, ...optionalFields, ...glFields }).strict();

type CreateInput = z.output<typeof createSchema>;
type UpdateInput = z.output<typeof updateSchema>;
type Input = Partial<CreateInput> & Record<string, unknown>;

/** The product's settings besides its terms. */
interface Identity {
  name: string;
  shortName: string;
  description?: string;
  externalId?: string;
  startDate?: string;
  closeDate?: string;
  isSystem: boolean;
  /** The delinquency bucket the product's loans are classified by (FR-COB-07); none means no classification. */
  delinquencyBucketId?: number;
}

const TERM_KEYS = [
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
  'charges'
] as const satisfies ReadonlyArray<keyof ProductTermFields>;
const DECIMAL_TERMS = new Set<string>(['principal', 'minPrincipal', 'maxPrincipal', 'interestRatePerPeriod', 'minInterestRatePerPeriod', 'maxInterestRatePerPeriod', 'inArrearsTolerance']);
const OPTIONAL_TERMS = new Set<string>([
  'installmentAmountInMultiplesOf',
  'minPrincipal',
  'maxPrincipal',
  'minNumberOfRepayments',
  'maxNumberOfRepayments',
  'minInterestRatePerPeriod',
  'maxInterestRatePerPeriod',
  'overdueDaysForNPA'
]);

/** Apply the input's term fields to `base` (null clears an optional field). */
function mergeTerms(base: ProductTermFields, input: Input): ProductTermFields {
  const next = { ...base, charges: [...base.charges] } as unknown as Record<string, unknown>;
  for (const key of TERM_KEYS) {
    const value = input[key];
    if (value === undefined) continue;
    if (value === null) {
      if (OPTIONAL_TERMS.has(key)) delete next[key];
      continue;
    }
    next[key] = key === 'charges' ? [...new Set(value as number[])].sort((a, b) => a - b) : value;
  }
  return next as unknown as ProductTermFields;
}

function sameTerm(key: string, a: unknown, b: unknown): boolean {
  if (DECIMAL_TERMS.has(key)) return sameDecimal(a as string | undefined, b as string | undefined);
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  return (a ?? null) === (b ?? null);
}

/** Fineract's `changes` value for a term: decimals as numbers. */
const changeValue = (key: string, value: unknown): unknown => (value === undefined ? null : DECIMAL_TERMS.has(key) ? Number(value) : value);

function rangeIssues(f: ProductTermFields): ZodIssue[] {
  const issues: ZodIssue[] = [];
  const check = (param: string, minParam: string, maxParam: string, value: string | number, min?: string | number, max?: string | number) => {
    const lt = (a: string | number, b: string | number) => new Dec(a).lessThan(b);
    if (min !== undefined && max !== undefined && lt(max, min)) {
      issues.push(custom(minParam, `validation.msg.${RESOURCE}.${minParam}.is.greater.than.max`, `The parameter \`${minParam}\` must not be greater than \`${maxParam}\`.`));
    } else if ((min !== undefined && lt(value, min)) || (max !== undefined && lt(max, value))) {
      issues.push(
        custom(param, `validation.msg.${RESOURCE}.${param}.is.not.within.min.max.range`, `The parameter \`${param}\` must be between \`${minParam}\` and \`${maxParam}\`.`)
      );
    }
  };
  check('principal', 'minPrincipal', 'maxPrincipal', f.principal, f.minPrincipal, f.maxPrincipal);
  check('numberOfRepayments', 'minNumberOfRepayments', 'maxNumberOfRepayments', f.numberOfRepayments, f.minNumberOfRepayments, f.maxNumberOfRepayments);
  check('interestRatePerPeriod', 'minInterestRatePerPeriod', 'maxInterestRatePerPeriod', f.interestRatePerPeriod, f.minInterestRatePerPeriod, f.maxInterestRatePerPeriod);
  return issues;
}

function identityIssues(i: Identity): ZodIssue[] {
  if (i.startDate && i.closeDate && i.closeDate < i.startDate) {
    return [custom('closeDate', `validation.msg.${RESOURCE}.closeDate.is.less.than.startDate`, 'The parameter `closeDate` must not be before `startDate`.')];
  }
  return [];
}

// ------------------------------------------------------------------------------------------- GL mappings

/** The default mapping per role the input names (null removes it), over `current`. */
function mergeMappings(current: GlMapping[], input: Input, rule: ReturnType<typeof accountingRuleOf>): GlMapping[] {
  if (rule === 'NONE') return [];
  let next = current.filter((m) => m.paymentTypeId === undefined && m.chargeId === undefined);
  let byPayment = current.filter((m) => m.paymentTypeId !== undefined);
  let byCharge = current.filter((m) => m.chargeId !== undefined);
  for (const r of GL_ROLES) {
    const value = input[r.param] as number | null | undefined;
    if (value === undefined) continue;
    next = next.filter((m) => m.role !== r.role);
    if (value !== null) next.push({ role: r.role, glAccountId: value });
  }
  if (input.paymentChannelToFundSourceMappings !== undefined) {
    byPayment = input.paymentChannelToFundSourceMappings.map((m) => ({ role: 'FUND_SOURCE', glAccountId: m.fundSourceAccountId, paymentTypeId: m.paymentTypeId }));
  }
  if (input.feeToIncomeAccountMappings !== undefined || input.penaltyToIncomeAccountMappings !== undefined) {
    const fees = input.feeToIncomeAccountMappings?.map((m) => ({ role: 'INCOME_FROM_FEES', glAccountId: m.incomeAccountId, chargeId: m.chargeId }));
    const penalties = input.penaltyToIncomeAccountMappings?.map((m) => ({ role: 'INCOME_FROM_PENALTIES', glAccountId: m.incomeAccountId, chargeId: m.chargeId }));
    byCharge = [...(fees ?? byCharge.filter((m) => m.role === 'INCOME_FROM_FEES')), ...(penalties ?? byCharge.filter((m) => m.role === 'INCOME_FROM_PENALTIES'))];
  }
  const roleOrder = (role: string) => GL_ROLES.findIndex((r) => r.role === role);
  return [...next.sort((a, b) => roleOrder(a.role) - roleOrder(b.role)), ...byPayment, ...byCharge];
}

function mappingIssues(mappings: GlMapping[], rule: ReturnType<typeof accountingRuleOf>, npa: boolean): ZodIssue[] {
  const mapped = new Set(mappings.filter((m) => m.paymentTypeId === undefined && m.chargeId === undefined).map((m) => m.role));
  return requiredRoles(rule, npa)
    .filter((role) => !mapped.has(role))
    .map((role) => {
      const param = GL_ROLES.find((r) => r.role === role)!.param;
      const why = GL_ROLES.find((r) => r.role === role)!.npaOnly ? `accounting rule ${rule} with overdueDaysForNPA` : `accounting rule ${rule}`;
      return custom(param, `validation.msg.${RESOURCE}.${param}.cannot.be.blank`, `The parameter \`${param}\` is mandatory for ${why}.`);
    });
}

const mappingKey = (m: GlMapping) => `${m.role}|${m.paymentTypeId ?? ''}|${m.chargeId ?? ''}|${m.glAccountId}`;
/** The same mappings, in any order. */
const sameMappings = (a: GlMapping[], b: GlMapping[]) => a.length === b.length && JSON.stringify(a.map(mappingKey).sort()) === JSON.stringify(b.map(mappingKey).sort());

// ------------------------------------------------------------------------------------------- checks

async function checkProduct(tx: TxHandle, f: ProductTermFields, identity: Identity, mappings: GlMapping[]): Promise<void> {
  const issues = [...rangeIssues(f), ...identityIssues(identity), ...mappingIssues(mappings, accountingRuleOf(f.accountingRule), f.overdueDaysForNPA !== undefined && f.overdueDaysForNPA !== null)];
  if (issues.length) throw new CommandValidationError(RESOURCE, new ZodError(issues));

  const currency = await findCurrency(tx, f.currencyCode);
  if (!currency?.enabled) {
    throw new EntityNotFoundError('error.msg.currency.currencyCode.invalid', `Currency with identifier ${f.currencyCode} does not exist`, f.currencyCode);
  }
  if (f.digitsAfterDecimal > currency.decimalPlaces) {
    throw new DomainRuleError(
      'error.msg.loanproduct.digitsAfterDecimal.exceeds.currency',
      `${f.currencyCode} has ${currency.decimalPlaces} decimal places; a product cannot use more`,
      f.digitsAfterDecimal
    );
  }

  const mappedCharges = mappings.filter((m) => m.chargeId !== undefined).map((m) => m.chargeId!);
  const charges = new Map((await chargesByIds(tx, [...new Set([...f.charges, ...mappedCharges])])).map((c) => [c.id, c]));
  for (const id of f.charges) {
    const c = charges.get(id);
    if (!c) throw new EntityNotFoundError('error.msg.charge.id.invalid', `Charge with identifier ${id} does not exist`, id);
    if (!c.active) throw new DomainRuleError('error.msg.charge.is.not.active', `Charge with identifier ${id} is not active`, id);
    if (c.currencyCode !== f.currencyCode) {
      throw new DomainRuleError(
        'error.msg.loanproduct.charge.currency.mismatch',
        `Charge with identifier ${id} is in ${c.currencyCode}, the product in ${f.currencyCode}`,
        id
      );
    }
  }
  for (const m of mappings) {
    if (m.chargeId !== undefined) {
      const c = charges.get(m.chargeId);
      if (!c) throw new EntityNotFoundError('error.msg.charge.id.invalid', `Charge with identifier ${m.chargeId} does not exist`, m.chargeId);
      if (c.penalty !== (m.role === 'INCOME_FROM_PENALTIES')) {
        throw new DomainRuleError(
          'error.msg.loanproduct.charge.mapping.type.mismatch',
          `Charge with identifier ${m.chargeId} is ${c.penalty ? 'a penalty' : 'a fee'}: map it under ${c.penalty ? 'penaltyToIncomeAccountMappings' : 'feeToIncomeAccountMappings'}`,
          m.chargeId
        );
      }
    }
    if (m.paymentTypeId !== undefined && !(await findPaymentType(tx, m.paymentTypeId))) {
      throw new EntityNotFoundError('error.msg.paymenttype.id.invalid', `Payment type with identifier ${m.paymentTypeId} does not exist`, m.paymentTypeId);
    }
  }
  await checkGlAccounts(tx, mappings);
}

/**
 * BR-LP-03: each mapped account exists and is of the type its role needs (Fineract
 * ProductToGLAccountMappingHelper: 404 `error.msg.glaccount.id.invalid`, then 403
 * `error.msg.<param>.invalid.account.type`). Stricter than Fineract, it must also be an enabled detail
 * account, because only those take entries (accounting BR-ACC-02) [A codes].
 */
async function checkGlAccounts(tx: TxHandle, mappings: GlMapping[]): Promise<void> {
  const accounts = await findGlAccounts(tx, mappings.map((m) => m.glAccountId));
  for (const m of mappings) {
    const account = accounts.get(m.glAccountId);
    if (!account) throw glAccountNotFound(m.glAccountId);
    const param = m.chargeId !== undefined ? 'incomeAccountId' : (GL_ROLES.find((r) => r.role === m.role)?.param ?? m.role);
    const expected = expectedTypes(m);
    if (!expected.some((t) => GL_ACCOUNT_TYPES[t] === account.type)) {
      throw new DomainRuleError(
        `error.msg.${param}.invalid.account.type`,
        `Passed in GLAccount ${param} with Id ${account.id}maps to the account ${account.name} of type ${typeName(account.type)}, the expected account type was one among${expected.join(', ')}`,
        param,
        account.id,
        account.name,
        typeName(account.type),
        expected.join(', ')
      );
    }
    if (account.usage !== GL_ACCOUNT_USAGES.DETAIL) {
      throw new DomainRuleError(`error.msg.${param}.invalid.account.usage`, `GL account ${account.id} (${account.name}) is a header account; map a detail account`, param, account.id);
    }
    if (account.disabled) {
      throw new DomainRuleError(`error.msg.${param}.account.disabled`, `GL account ${account.id} (${account.name}) is disabled`, param, account.id);
    }
  }
}

/** The account types a mapping's role takes, as Fineract 1.9 checks them. */
function expectedTypes(m: GlMapping): GlAccountTypeName[] {
  if (m.chargeId !== undefined) return m.role === 'INCOME_FROM_PENALTIES' ? ['INCOME'] : ['INCOME', 'LIABILITY'];
  if (m.paymentTypeId !== undefined) return ['ASSET'];
  switch (m.role) {
    case 'FUND_SOURCE':
      return ['ASSET', 'LIABILITY'];
    case 'OVERPAYMENT':
    case 'INTEREST_IN_SUSPENSE':
      return ['LIABILITY'];
    case 'LOSSES_WRITTEN_OFF':
      return ['EXPENSE'];
    case 'INTEREST_ON_LOANS':
    case 'INCOME_FROM_FEES':
    case 'INCOME_FROM_PENALTIES':
    case 'INCOME_FROM_RECOVERY':
      return ['INCOME'];
    default:
      // LOAN_PORTFOLIO, TRANSFERS_SUSPENSE and the receivables.
      return ['ASSET'];
  }
}

const duplicate = (code: string, what: string, param: string, value: string) =>
  new DataIntegrityViolationError(code, `Loan product with ${what} \`${value}\` already exists`, param, value);

async function taken(tx: TxHandle, column: 'name' | 'short_name' | 'external_id', value: string, exceptId?: number): Promise<boolean> {
  const where = column === 'short_name' ? 'upper(short_name) = upper($1)' : `${column} = $1`;
  const [row] = await tx.query(`SELECT 1 FROM loan_product WHERE ${where} AND ($2::bigint IS NULL OR id <> $2)`, [value, exceptId ?? null]);
  return Boolean(row);
}

/** A free short name: the one asked for, or (for compat callers) a variant ending in digits. */
async function freeShortName(tx: TxHandle, wanted: string, compat: boolean, exceptId?: number): Promise<string> {
  if (!(await taken(tx, 'short_name', wanted, exceptId))) return wanted;
  if (compat) {
    for (let n = 1; n < 1000; n++) {
      const suffix = String(n);
      const candidate = wanted.slice(0, Math.max(1, 4 - suffix.length)) + suffix;
      if (candidate.length <= 4 && !(await taken(tx, 'short_name', candidate, exceptId))) return candidate;
    }
  }
  throw duplicate('error.msg.product.loan.duplicate.short.name', 'short name', 'shortName', wanted);
}

async function checkIdentityFree(tx: TxHandle, identity: Identity, changed: Partial<Identity>, exceptId?: number): Promise<void> {
  if (changed.name !== undefined && (await taken(tx, 'name', identity.name, exceptId))) {
    throw duplicate('error.msg.product.loan.duplicate.name', 'name', 'name', identity.name);
  }
  if (changed.externalId !== undefined && identity.externalId && (await taken(tx, 'external_id', identity.externalId, exceptId))) {
    throw duplicate('error.msg.product.loan.duplicate.externalId', 'external id', 'externalId', identity.externalId);
  }
}

function integrity(err: unknown, identity: Identity): unknown {
  switch (uniqueViolation(err)) {
    case 'loan_product_name_unique':
      return duplicate('error.msg.product.loan.duplicate.name', 'name', 'name', identity.name);
    case 'loan_product_short_name_unique':
      return duplicate('error.msg.product.loan.duplicate.short.name', 'short name', 'shortName', identity.shortName);
    case 'loan_product_external_id_key':
      return duplicate('error.msg.product.loan.duplicate.externalId', 'external id', 'externalId', identity.externalId ?? '');
    default:
      return err;
  }
}

// ------------------------------------------------------------------------------------------- writes

async function writeVersion(ctx: CommandContext<unknown>, productId: number, version: number, f: ProductTermFields): Promise<void> {
  await ctx.tx.execute('INSERT INTO loan_product_version (product_id, version, terms, created_by, command_id) VALUES ($1, $2, $3::jsonb, $4, $5)', [
    productId,
    version,
    JSON.stringify(toTerms(f)),
    `${ctx.principal.actorType}:${ctx.principal.actorId}`,
    ctx.commandId
  ]);
}

async function writeCharges(tx: TxHandle, productId: number, chargeIds: readonly number[]): Promise<void> {
  await tx.execute('DELETE FROM loan_product_charge WHERE product_id = $1', [productId]);
  if (chargeIds.length) {
    await tx.execute('INSERT INTO loan_product_charge (product_id, charge_id) SELECT $1, unnest($2::bigint[])', [productId, [...chargeIds]]);
  }
}

async function writeMappings(tx: TxHandle, productId: number, mappings: GlMapping[]): Promise<void> {
  await tx.execute('DELETE FROM loan_product_gl_mapping WHERE product_id = $1', [productId]);
  for (const m of mappings) {
    await tx.execute('INSERT INTO loan_product_gl_mapping (product_id, role, gl_account_id, payment_type_id, charge_id) VALUES ($1, $2, $3, $4, $5)', [
      productId,
      m.role,
      m.glAccountId,
      m.paymentTypeId ?? null,
      m.chargeId ?? null
    ]);
  }
}

const auditView = (identity: Identity, f: ProductTermFields, mappings: GlMapping[], version: number) => ({ ...identity, version, terms: toTerms(f), glMappings: mappings });

function productEvent(ctx: CommandContext<unknown>, type: string, id: number, version: number): void {
  ctx.emit({ type, aggregate: { type: 'loan_product', id }, data: { loanProductId: id, version } });
}

export const createLoanProduct = defineCommand({
  type: 'CREATE_LOANPRODUCT',
  permission: 'CREATE_LOANPRODUCT',
  resource: RESOURCE,
  capability: 'lending',
  idempotency: 'optional',
  schema: createSchema,
  async handle(ctx) {
    const { tx, payload, audit, principal } = ctx;
    const input = payload as CreateInput & Input;
    const base: ProductTermFields = {
      ...FIELD_DEFAULTS,
      charges: [],
      currencyCode: input.currencyCode,
      digitsAfterDecimal: input.digitsAfterDecimal,
      inMultiplesOf: FIELD_DEFAULTS.inMultiplesOf,
      principal: input.principal,
      numberOfRepayments: input.numberOfRepayments,
      repaymentEvery: input.repaymentEvery,
      repaymentFrequencyType: input.repaymentFrequencyType,
      interestRatePerPeriod: input.interestRatePerPeriod,
      interestRateFrequencyType: input.interestRateFrequencyType,
      interestType: input.interestType,
      amortizationType: input.amortizationType,
      interestCalculationPeriodType: input.interestCalculationPeriodType,
      transactionProcessingStrategyCode: input.transactionProcessingStrategyCode,
      accountingRule: input.accountingRule
    };
    const f = mergeTerms(base, input);
    const identity: Identity = {
      name: input.name,
      shortName: input.shortName,
      ...(input.description ? { description: input.description } : {}),
      ...(input.externalId ? { externalId: input.externalId } : {}),
      ...(input.startDate ? { startDate: input.startDate } : {}),
      ...(input.closeDate ? { closeDate: input.closeDate } : {}),
      isSystem: input.isSystem ?? false
    };
    // Products that name no bucket get the tenant's default (the CBN MFB bands), so loans are classified.
    const bucketId = input.delinquencyBucketId === undefined ? await defaultBucketId(tx) : (input.delinquencyBucketId ?? undefined);
    if (bucketId !== undefined) {
      if (!(await findBucket(tx, bucketId))) throw bucketNotFound(bucketId);
      identity.delinquencyBucketId = bucketId;
    }
    const mappings = mergeMappings([], input, accountingRuleOf(f.accountingRule));
    await checkProduct(tx, f, identity, mappings);
    await checkIdentityFree(tx, identity, identity);
    identity.shortName = await freeShortName(tx, identity.shortName, principal.via === 'BASIC');

    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO loan_product (name, short_name, description, external_id, is_system, start_date, close_date, current_version, delinquency_bucket_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8) RETURNING id`,
        [
          identity.name,
          identity.shortName,
          identity.description ?? null,
          identity.externalId ?? null,
          identity.isSystem,
          identity.startDate ?? null,
          identity.closeDate ?? null,
          identity.delinquencyBucketId ?? null
        ]
      );
      id = idOf(row.id);
    } catch (err) {
      throw integrity(err, identity);
    }
    await writeVersion(ctx, id, 1, f);
    await writeCharges(tx, id, f.charges);
    await writeMappings(tx, id, mappings);
    audit({ entity: 'loan_product', entityId: id, after: auditView(identity, f, mappings, 1) });
    productEvent(ctx, 'loan_product.created', id, 1);
    const result: Record<string, unknown> = { resourceId: id };
    if (identity.shortName !== input.shortName) result.changes = { shortName: identity.shortName };
    return { result, entity: 'loan_product', entityId: id };
  }
});

const identityOf = (p: LoanProduct): Identity => ({
  name: p.name,
  shortName: p.shortName,
  ...(p.description ? { description: p.description } : {}),
  ...(p.externalId ? { externalId: p.externalId } : {}),
  ...(p.startDate ? { startDate: p.startDate } : {}),
  ...(p.closeDate ? { closeDate: p.closeDate } : {}),
  isSystem: p.isSystem,
  ...(p.delinquencyBucketId !== undefined ? { delinquencyBucketId: p.delinquencyBucketId } : {})
});

const IDENTITY_KEYS = ['name', 'shortName', 'description', 'externalId', 'startDate', 'closeDate', 'isSystem', 'delinquencyBucketId'] as const;

export const updateLoanProduct = defineCommand({
  type: 'UPDATE_LOANPRODUCT',
  permission: 'UPDATE_LOANPRODUCT',
  resource: RESOURCE,
  capability: 'lending',
  idempotency: 'optional',
  schema: updateSchema,
  async handle(ctx) {
    const { tx, payload, audit, principal } = ctx;
    const input = payload as UpdateInput & Input;
    const current = await findProduct(tx, input.loanProductId, { lock: true });
    if (!current) throw productNotFound(input.loanProductId);

    const beforeFields = fromTerms(current.terms);
    const f = mergeTerms(beforeFields, input);
    const changes: Record<string, unknown> = {};
    for (const key of TERM_KEYS) {
      if (!sameTerm(key, beforeFields[key], f[key])) changes[key] = changeValue(key, f[key]);
    }
    const termsChanged = Object.keys(changes).length > 0;

    const before = identityOf(current);
    const identity: Identity = { ...before };
    const changedIdentity: Partial<Identity> = {};
    for (const key of IDENTITY_KEYS) {
      const value = input[key];
      if (value === undefined) continue;
      const next = value === null || value === '' ? undefined : value;
      if ((next ?? null) === (before[key] ?? null)) continue;
      if (next === undefined) delete identity[key];
      else (identity as unknown as Record<string, unknown>)[key] = next;
      (changedIdentity as Record<string, unknown>)[key] = next;
      changes[key] = next ?? null;
    }

    const mappings = mergeMappings(current.glMappings, input, accountingRuleOf(f.accountingRule));
    const mappingsChanged = !sameMappings(mappings, current.glMappings);

    if (!termsChanged && !Object.keys(changedIdentity).length && !mappingsChanged) {
      return { result: { resourceId: current.id, changes: {} }, entity: 'loan_product', entityId: current.id };
    }
    await checkProduct(tx, f, identity, mappings);
    await checkIdentityFree(tx, identity, changedIdentity, current.id);
    if (changedIdentity.delinquencyBucketId !== undefined && !(await findBucket(tx, changedIdentity.delinquencyBucketId))) {
      throw bucketNotFound(changedIdentity.delinquencyBucketId);
    }
    if (changedIdentity.shortName !== undefined) {
      identity.shortName = await freeShortName(tx, identity.shortName, principal.via === 'BASIC', current.id);
      changes.shortName = identity.shortName;
    }

    const version = termsChanged ? current.version + 1 : current.version;
    try {
      await tx.execute(
        `UPDATE loan_product SET name = $2, short_name = $3, description = $4, external_id = $5, is_system = $6, start_date = $7,
                                 close_date = $8, current_version = $9, delinquency_bucket_id = $10, updated_at = now()
          WHERE id = $1`,
        [
          current.id,
          identity.name,
          identity.shortName,
          identity.description ?? null,
          identity.externalId ?? null,
          identity.isSystem,
          identity.startDate ?? null,
          identity.closeDate ?? null,
          version,
          identity.delinquencyBucketId ?? null
        ]
      );
    } catch (err) {
      throw integrity(err, identity);
    }
    if (termsChanged) {
      await writeVersion(ctx, current.id, version, f);
      if ('charges' in changes) await writeCharges(tx, current.id, f.charges);
    }
    if (mappingsChanged) {
      await writeMappings(tx, current.id, mappings);
      changes.glMappings = true;
    }
    audit({
      entity: 'loan_product',
      entityId: current.id,
      before: auditView(before, beforeFields, current.glMappings, current.version),
      after: auditView(identity, f, mappings, version)
    });
    productEvent(ctx, 'loan_product.updated', current.id, version);
    return { result: { resourceId: current.id, changes }, entity: 'loan_product', entityId: current.id };
  }
});

export const LOAN_PRODUCT_COMMANDS = [createLoanProduct, updateLoanProduct];
