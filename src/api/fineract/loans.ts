/**
 * `/loans` (Fineract [V] `LoansApiResource`; 05-modules/loan-products.md FR-LP-03 and loan-lifecycle.md,
 * compat L1 to L9). Lending capability.
 *
 *   GET  /loans/template?templateType=individual&clientId=..[&productId=..][&activeOnly=true]
 *        [&staffInSelectedOfficeOnly=true]
 *   POST /loans?command=calculateLoanSchedule   (./loan-schedule.ts; CALCULATE_LOANSCHEDULE)
 *   POST /loans                                 a loan application (CREATE_LOAN), L3
 *   POST /loans/{id}?command=approve | undoapproval | reject | withdrawnByApplicant | disburse | undodisbursal
 *        (L4 to L7; the verb's case is ignored, as in Fineract, so veend-tenant's `undoApproval` works)
 *   GET  /loans/{id}[?associations=all|repaymentSchedule|transactions]   (./loan-data.ts; L8, L9)
 *   GET  /loans/external-id/{externalId}[?associations=..]
 *   GET  /loans?[clientId=..][&externalId=..][&offset=..][&limit=..]  a page, newest first
 *   POST /loans/{id}/transactions?command=repayment                  a repayment (REPAYMENT_LOAN), T1
 *   POST /loans/{id}/transactions?command=waiveinterest              (WAIVEINTERESTPORTION_LOAN)
 *   POST /loans/{id}/transactions?command=creditBalanceRefund        refund an overpayment (CREDITBALANCEREFUND_LOAN)
 *   POST /loans/{id}/transactions?command=writeoff | undowriteoff    (WRITEOFF_LOAN, UNDOWRITEOFF_LOAN)
 *   POST /loans/{id}/transactions?command=recoverypayment             (RECOVERYPAYMENT_LOAN)
 *   POST /loans/{id}/transactions/{txId}[?command=undo]             undo (transactionAmount 0) or adjust
 *        a repayment (ADJUST_LOAN), T2; also /transactions/external-id/{externalId}
 *   GET  /loans/{id}/transactions/{txId}                            one transaction with its allocation
 *
 * The template without `productId`: the client and the product options. With it: the product's resolved
 * defaults (terms and charges, as a new loan would get them), which veend-tenant sends back when it
 * calculates and creates a loan (`termPeriodFrequencyType.id`, `repaymentEvery`, `repaymentFrequencyType.id`,
 * `interestRatePerPeriod`, `amortizationType.id`, `interestType.id`, `interestCalculationPeriodType.id`,
 * `transactionProcessingStrategyId`, `charges[].{chargeId, amount}`).
 *
 * - `activeOnly=true` lists only products open on the business date. Product options include system
 *   (on-lending) products: hiding them is for customer-facing channels, not this API.
 * - Only `templateType=individual` is served; other types (group, jlg, collateral, ...) get 400.
 * - Loan officer options arrive with loans officers; `staffInSelectedOfficeOnly` is accepted and changes nothing.
 * - An application is read and checked exactly as `calculateLoanSchedule` reads it (one 400 with every
 *   problem), plus `datatables` (`loandata`: loanReason, channel); the command then checks the client,
 *   the product's version and status, and the dates. `?strict=true` from OAuth2 callers refuses unknown
 *   datatable columns (BR-EXT-01).
 * - Transactions: repayment, waiveinterest, creditBalanceRefund, writeoff, undowriteoff and recoverypayment are served on
 *   /transactions; recovery payments follow (loan-transactions.md). Fineract's payment detail fields
 *   (accountNumber, checkNumber, routingCode, receiptNumber, bankNumber) are accepted and logged.
 * - Not served yet: `PUT /loans/{id}` (modify an application), `editDisbursements` (multi-tranche),
 *   top-ups, `undolastdisbursal`, `disburseToSavings` and loan officer assignment.
 * Reads need READ_LOAN; each command checks its own permission.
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
  readLoan,
  readLoanDelinquencyTags,
  readLoanIdByExternalId,
  readLoanProducts,
  readLoanTransactionIdByExternalId,
  readLoans,
  REPAYMENT_FREQUENCY_TYPES,
  TERM_FREQUENCY_TYPES,
  TRANSACTION_PROCESSING_STRATEGIES,
  type Charge,
  type LoanProduct,
  type LoanView
} from '../../capabilities/lending/contract.js';
import { readClient } from '../../kernel/clients/contract.js';
import { commandBus } from '../../platform/commands/bus.js';
import { hasPermission } from '../../platform/iam/permissions.js';
import type { RouteSpec } from './access.js';
import { currencyLookup, type CurrencyLookup } from './charges.js';
import { commandDispatchRoute, sendCommandOutcome } from './commands.js';
import { datatablesInput, strictRequested } from './datatables.js';
import { IDEMPOTENCY_KEY_HEADER } from './error-handler.js';
import { notFound, parameterError, parameterErrorWithValue, unAuthenticated, unAuthorized, validationErrors } from './errors.js';
import { badCommand, commandInput, idParam, queryText, tenantKeyOf } from './inputs.js';
import { loanAccountData, loanTransactionData, type LoanAssociation } from './loan-data.js';
import { calculateLoanSchedule, readLoanApplication } from './loan-schedule.js';
import { annualRate, productLookups, type ProductLookups } from './loanproducts.js';
import { delinquencyRangeData } from './delinquency.js';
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

const loanNotFound = (id: string | number) => notFound('error.msg.loan.id.invalid', `Loan with identifier ${id} does not exist`, id);
const loanId = (req: Request) => idParam(req, 'loanId', loanNotFound);
const transactionNotFound = (loan: number | string) => (id: string | number) =>
  notFound('error.msg.loan.transaction.id.invalid', `Transaction with identifier ${id} does not exist for loan ${loan}`, id);

const TRANSACTION_FIELDS = ['transactionDate', 'transactionAmount', 'paymentTypeId', 'externalId', 'note', 'accountNumber', 'checkNumber', 'routingCode', 'receiptNumber', 'bankNumber'];
const transactionInput = (req: Request, extra: Record<string, unknown>) =>
  commandInput(req, { supported: TRANSACTION_FIELDS, dates: ['transactionDate'], decimals: ['transactionAmount'], extra });

/** `POST /loans/{id}/transactions/{txId}`: Fineract adjusts with no command or `undo`; an amount of 0 undoes. */
async function adjustTransaction(req: Request, res: Parameters<RouteSpec['handler']>[1], transactionId: number): Promise<void> {
  if (!req.principal) throw unAuthenticated();
  const command = queryText(req, 'command');
  if (command !== undefined && command.toLowerCase() !== 'undo') throw badCommand('loan.transaction', command, ['undo']);
  const outcome = await commandBus.execute('ADJUST_LOAN', transactionInput(req, { loanId: loanId(req), transactionId }), {
    principal: req.principal,
    idempotencyKey: req.get(IDEMPOTENCY_KEY_HEADER)
  });
  sendCommandOutcome(res, outcome);
}

/** `associations`: `all`, or a comma list of `repaymentSchedule`, `transactions` (others, e.g. `charges`, are not served yet and ignored). */
function associationsOf(req: Request): Set<LoanAssociation> {
  const wanted = new Set((queryText(req, 'associations') ?? '').split(',').map((a) => a.trim()).filter(Boolean));
  const out = new Set<LoanAssociation>();
  if (wanted.has('all') || wanted.has('repaymentSchedule')) out.add('repaymentSchedule');
  if (wanted.has('all') || wanted.has('transactions')) out.add('transactions');
  return out;
}

async function loanResponse(req: Request, view: LoanView, associations: ReadonlySet<LoanAssociation>) {
  const lookups = await productLookups(tenantKeyOf(req));
  return loanAccountData(view, currencyLookup(lookups.currencies)(view.loan.account.currency), lookups.businessDate, associations);
}

async function readOne(req: Request, id: number) {
  const associations = associationsOf(req);
  const view = await readLoan(tenantKeyOf(req), id, { transactions: associations.has('transactions') });
  if (!view) throw loanNotFound(id);
  return loanResponse(req, view, associations);
}

/** `POST /loans`: the application read as calculateLoanSchedule reads it, handed to CREATE_LOAN. */
async function createLoanInput(req: Request): Promise<Record<string, unknown>> {
  const a = await readLoanApplication(req, true);
  const body = req.body as Record<string, unknown>;
  const input: Record<string, unknown> = {
    clientId: a.clientId,
    productId: a.product.id,
    productVersion: a.product.version,
    submittedOnDate: a.submittedOnDate,
    ...(a.externalId !== undefined ? { externalId: a.externalId } : {}),
    ...(a.accountNo !== undefined ? { accountNo: a.accountNo } : {}),
    ...(a.submittedOnNote !== undefined ? { submittedOnNote: a.submittedOnNote } : {}),
    schedule: a.scheduleTerms,
    charges: a.scheduleCharges,
    strategy: a.strategyCode
  };
  if (body.datatables !== undefined && body.datatables !== null) input.datatables = await datatablesInput(req, body.datatables);
  if (strictRequested(req)) input.strict = true;
  return input;
}

const verbInput = (supported: string[], dates: string[], decimals: string[] = []) => (req: Request) =>
  commandInput(req, { supported, dates, decimals, extra: { loanId: loanId(req) } });

function pageNumber(req: Request, name: string): number | undefined {
  const v = queryText(req, name);
  if (v === undefined) return undefined;
  if (!/^\d{1,9}$/.test(v)) throw validationErrors([parameterError(`validation.msg.loan.${name}.not.zero.or.greater`, `The parameter \`${name}\` must be a whole number.`, name, v)]);
  return Number(v);
}

export const LOAN_ROUTES: readonly RouteSpec[] = [
  {
    method: 'post',
    path: '/',
    // calculateLoanSchedule checks CALCULATE_LOANSCHEDULE here; an application's command checks CREATE_LOAN.
    access: 'authenticated',
    handler: async (req, res) => {
      if (!req.principal) throw unAuthenticated();
      const command = queryText(req, 'command');
      if (command === 'calculateLoanSchedule') {
        if (!hasPermission(req.principal.permissions, 'CALCULATE_LOANSCHEDULE')) throw unAuthorized('User has no authority to: CALCULATE_LOANSCHEDULE');
        res.json(await calculateLoanSchedule(req));
        return;
      }
      if (command !== undefined) throw badCommand('loan', command, ['calculateLoanSchedule']);
      const outcome = await commandBus.execute('CREATE_LOAN', await createLoanInput(req), {
        principal: req.principal,
        idempotencyKey: req.get(IDEMPOTENCY_KEY_HEADER)
      });
      sendCommandOutcome(res, outcome);
    }
  },
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_LOAN' },
    handler: async (req, res) => {
      const clientRaw = queryText(req, 'clientId');
      if (clientRaw !== undefined && !/^[1-9]\d{0,15}$/.test(clientRaw)) {
        throw validationErrors([parameterError('validation.msg.loan.clientId.not.greater.than.zero', 'The parameter `clientId` must be a positive whole number.', 'clientId', clientRaw)]);
      }
      const limit = pageNumber(req, 'limit');
      const page = await readLoans(tenantKeyOf(req), {
        ...(clientRaw !== undefined ? { clientId: Number(clientRaw) } : {}),
        ...(queryText(req, 'externalId') !== undefined ? { externalId: queryText(req, 'externalId') } : {}),
        offset: pageNumber(req, 'offset') ?? 0,
        limit: Math.min(limit === undefined || limit === 0 ? 200 : limit, 1000)
      });
      const none = new Set<LoanAssociation>();
      const pageItems = [];
      for (const view of page.views) pageItems.push(await loanResponse(req, view, none));
      res.json({ totalFilteredRecords: page.total, pageItems });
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
  },
  {
    method: 'get',
    path: '/external-id/:externalId',
    access: { permission: 'READ_LOAN' },
    handler: async (req, res) => {
      const externalId = req.params.externalId;
      const id = await readLoanIdByExternalId(tenantKeyOf(req), externalId);
      // [A version] Fineract 1.9: LoanNotFoundException for an external id.
      if (id === undefined) throw notFound('error.msg.loan.external.id.invalid', `Loan with external identifier ${externalId} does not exist`, externalId);
      res.json(await readOne(req, id));
    }
  },
  {
    method: 'get',
    path: '/:loanId',
    access: { permission: 'READ_LOAN' },
    handler: async (req, res) => {
      res.json(await readOne(req, loanId(req)));
    }
  },
  {
    // [V] Fineract's tag history, newest first. [A version] 404 for an unknown loan (Fineract answers []).
    method: 'get',
    path: '/:loanId/delinquencytags',
    access: { permission: 'READ_DELINQUENCY_TAGS' },
    handler: async (req, res) => {
      const id = loanId(req);
      const tags = await readLoanDelinquencyTags(tenantKeyOf(req), id);
      if (!tags) throw loanNotFound(id);
      res.json(
        tags.map((t) => ({
          id: t.id,
          loanId: t.loanId,
          delinquencyRange: delinquencyRangeData(t.range),
          addedOnDate: fineractDate(t.addedOn),
          ...(t.liftedOn !== undefined ? { liftedOnDate: fineractDate(t.liftedOn) } : {})
        }))
      );
    }
  },
  commandDispatchRoute({
    method: 'post',
    path: '/:loanId/transactions',
    resource: 'loan.transaction',
    ignoreCase: true,
    verbs: {
      repayment: { command: 'REPAYMENT_LOAN', input: (req) => transactionInput(req, { loanId: loanId(req) }) },
      recoverypayment: { command: 'RECOVERYPAYMENT_LOAN', input: (req) => transactionInput(req, { loanId: loanId(req) }) },
      waiveinterest: {
        command: 'WAIVEINTERESTPORTION_LOAN',
        input: (req) => commandInput(req, { supported: ['transactionDate', 'transactionAmount', 'externalId', 'note'], dates: ['transactionDate'], decimals: ['transactionAmount'], extra: { loanId: loanId(req) } })
      },
      creditBalanceRefund: { command: 'CREDITBALANCEREFUND_LOAN', input: (req) => transactionInput(req, { loanId: loanId(req) }) },
      writeoff: {
        command: 'WRITEOFF_LOAN',
        input: (req) => commandInput(req, { supported: ['transactionDate', 'externalId', 'writeoffReasonId', 'note'], dates: ['transactionDate'], extra: { loanId: loanId(req) } })
      },
      undowriteoff: { command: 'UNDOWRITEOFF_LOAN', input: (req) => commandInput(req, { supported: ['note'], extra: { loanId: loanId(req) } }) }
    }
  }),
  {
    method: 'post',
    path: '/:loanId/transactions/external-id/:externalId',
    access: 'authenticated',
    handler: async (req, res) => {
      const id = loanId(req);
      const transactionId = await readLoanTransactionIdByExternalId(tenantKeyOf(req), id, req.params.externalId ?? '');
      if (transactionId === undefined) throw transactionNotFound(id)(req.params.externalId ?? '');
      await adjustTransaction(req, res, transactionId);
    }
  },
  {
    method: 'post',
    path: '/:loanId/transactions/:transactionId',
    access: 'authenticated',
    handler: async (req, res) => {
      await adjustTransaction(req, res, idParam(req, 'transactionId', transactionNotFound(req.params.loanId ?? '')));
    }
  },
  {
    method: 'get',
    path: '/:loanId/transactions/:transactionId',
    access: { permission: 'READ_LOAN' },
    handler: async (req, res) => {
      const id = loanId(req);
      const transactionId = idParam(req, 'transactionId', transactionNotFound(id));
      const view = await readLoan(tenantKeyOf(req), id, { transactions: true });
      if (!view) throw loanNotFound(id);
      const t = view.transactions?.find((x) => x.id === transactionId);
      if (!t) throw transactionNotFound(id)(transactionId);
      const lookups = await productLookups(tenantKeyOf(req));
      res.json(loanTransactionData(t, view, currencyLookup(lookups.currencies)(view.loan.account.currency)));
    }
  },
  commandDispatchRoute({
    method: 'post',
    path: '/:loanId',
    resource: 'loan',
    ignoreCase: true,
    verbs: {
      approve: {
        command: 'APPROVE_LOAN',
        input: verbInput(['approvedOnDate', 'approvedLoanAmount', 'expectedDisbursementDate', 'note'], ['approvedOnDate', 'expectedDisbursementDate'], ['approvedLoanAmount'])
      },
      undoapproval: { command: 'UNDOAPPROVAL_LOAN', input: verbInput(['note'], []) },
      reject: { command: 'REJECT_LOAN', input: verbInput(['rejectedOnDate', 'note'], ['rejectedOnDate']) },
      withdrawnByApplicant: { command: 'WITHDRAW_LOAN', input: verbInput(['withdrawnOnDate', 'note'], ['withdrawnOnDate']) },
      disburse: {
        command: 'DISBURSE_LOAN',
        input: verbInput(['actualDisbursementDate', 'transactionAmount', 'paymentTypeId', 'externalId', 'note'], ['actualDisbursementDate'], ['transactionAmount'])
      },
      undodisbursal: { command: 'DISBURSALUNDO_LOAN', input: verbInput(['note'], []) },
      // [Extension] BR-COB-07: lift an integrity hold once the loan's records agree again (always with a checker).
      releaseintegrityhold: { command: 'RELEASEINTEGRITYHOLD_LOAN', input: verbInput(['note'], []) }
    }
  })
];
