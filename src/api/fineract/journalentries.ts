/**
 * Journal entries, read side (05-modules/accounting.md §6, FR-ACC-07; Fineract [V] JournalEntriesApiResource).
 *
 *   GET /journalentries?officeId=&glAccountId=&manualEntriesOnly=&fromDate=&toDate=&submittedOnDateFrom=
 *       &submittedOnDateTo=&transactionId=&entityType=&loanId=&savingsId=&offset=&limit=&orderBy=&sortOrder=
 *       &runningBalance=&dateFormat=&locale=           { totalFilteredRecords, pageItems: JournalEntryData[] }
 *   GET /journalentries/{journalEntryId}?runningBalance=true
 *
 * As in Fineract, a "journal entry" here is one line; the lines of one posting share a `transactionId`.
 * - Default order: transaction date, then id. `orderBy` takes id, transactionDate, transactionId,
 *   glAccountId or officeId. `limit` defaults to 200 and is capped at 1000 (Fineract has no cap).
 * - `entityType` 1 is loans, 2 savings-type accounts (savings, deposits).
 * - `runningBalance=true` computes each line's running balances (organisation and office) on the fly;
 *   Fineract fills them by a periodic job, so `runningBalanceComputed` is true only when asked.
 * - Not served yet: manual entries (`POST /journalentries`) and reversal (`?command=reverse`), with the
 *   Finance ops posting desk; `transactionDetails`, which needs loan transactions; `/provisioning` and
 *   `/openingbalance`.
 */

import type { Request } from 'express';
import {
  journalEntryNotFound,
  JOURNAL_ORDER_BY,
  readJournalLine,
  readJournalLines,
  type JournalLine,
  type JournalOrderBy,
  type JournalQuery
} from '../../kernel/accounting/contract.js';
import { readCurrencies } from '../../kernel/organisation/contract.js';
import type { RouteSpec } from './access.js';
import { commandDispatchRoute, commandRoute } from './commands.js';
import { currencyLookup, type CurrencyLookup } from './charges.js';
import { parameterErrorWithValue, validationErrors } from './errors.js';
import { glAccountTypeOption } from './glaccounts.js';
import { commandInput, idParam, queryDate, queryEnum, queryFlag, queryId, queryText, tenantKeyOf } from './inputs.js';
import { FineractRequest } from './validation.js';
import type { CurrencyData } from './organisation.js';
import { apiDecimal, enumOption, fineractDate, type ApiDecimal, type EnumOption, type FineractDate } from './serializers.js';

const RESOURCE = 'journalEntry';
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

export interface JournalEntryData {
  id: number;
  officeId: number;
  officeName: string;
  glAccountName: string;
  glAccountId: number;
  glAccountCode: string;
  glAccountType: EnumOption;
  transactionDate: FineractDate;
  entryType: EnumOption;
  amount: ApiDecimal;
  currency: CurrencyData;
  transactionId: string;
  manualEntry: boolean;
  entityType?: EnumOption;
  entityId?: number;
  createdByUserName: string;
  createdDate: FineractDate;
  submittedOnDate: FineractDate;
  comments?: string;
  reversed: boolean;
  referenceNumber?: string;
  officeRunningBalance?: ApiDecimal;
  organizationRunningBalance?: ApiDecimal;
  runningBalanceComputed: boolean;
}

const ENTRY_TYPES = {
  CREDIT: enumOption(1, 'journalEntryType.credit', 'CREDIT'),
  DEBIT: enumOption(2, 'journalEntryType.debit', 'DEBIT')
} as const;

// [A] Fineract's PortfolioProductType codes; confirm against the D12 version.
const LOAN_ENTITY = enumOption(1, 'portfolioProductType.loan', 'LOAN');
const SAVING_ENTITY = enumOption(2, 'portfolioProductType.saving', 'SAVING');

export function journalEntryData(l: JournalLine, currency: CurrencyLookup): JournalEntryData {
  const computed = l.organizationRunningBalance !== undefined;
  return {
    id: l.id,
    officeId: l.officeId,
    officeName: l.officeName,
    glAccountName: l.glAccountName,
    glAccountId: l.glAccountId,
    glAccountCode: l.glAccountCode,
    glAccountType: glAccountTypeOption(l.glAccountType),
    transactionDate: fineractDate(l.transactionDate)!,
    entryType: ENTRY_TYPES[l.side],
    amount: apiDecimal(l.amount),
    currency: currency(l.currencyCode),
    transactionId: l.transactionId,
    manualEntry: l.manualEntry,
    ...(l.loanId !== undefined
      ? { entityType: LOAN_ENTITY, entityId: l.loanId }
      : l.savingsId !== undefined
        ? { entityType: SAVING_ENTITY, entityId: l.savingsId }
        : {}),
    createdByUserName: l.createdBy,
    createdDate: fineractDate(l.createdDate)!,
    submittedOnDate: fineractDate(l.submittedOnDate)!,
    ...(l.comments !== undefined ? { comments: l.comments } : {}),
    reversed: l.reversed,
    ...(l.referenceNumber !== undefined ? { referenceNumber: l.referenceNumber } : {}),
    ...(computed
      ? { officeRunningBalance: apiDecimal(l.officeRunningBalance!), organizationRunningBalance: apiDecimal(l.organizationRunningBalance!) }
      : {}),
    runningBalanceComputed: computed
  };
}

/** A paging parameter: a whole number, at least `min` and at most `max`. */
function pageNumber(req: Request, name: string, fallback: number, min: number, max?: number): number {
  const raw = queryText(req, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!/^\d{1,9}$/.test(raw) || n < min || (max !== undefined && n > max)) {
    throw validationErrors([
      parameterErrorWithValue(
        `validation.msg.${RESOURCE}.${name}.invalid`,
        max !== undefined ? `The parameter \`${name}\` must be between ${min} and ${max}.` : `The parameter \`${name}\` must be ${min} or more.`,
        name,
        raw
      )
    ]);
  }
  return n;
}

function entityType(req: Request): number | undefined {
  const raw = queryText(req, 'entityType');
  if (raw === undefined) return undefined;
  if (raw !== '1' && raw !== '2') {
    throw validationErrors([
      parameterErrorWithValue(
        `validation.msg.${RESOURCE}.entityType.is.not.one.of.expected.enumerations`,
        'The parameter `entityType` must be 1 or 2.',
        'entityType',
        raw,
        [1, 2]
      )
    ]);
  }
  return Number(raw);
}

function journalQuery(req: Request): JournalQuery {
  return {
    officeId: queryId(req, RESOURCE, 'officeId'),
    glAccountId: queryId(req, RESOURCE, 'glAccountId'),
    manualEntriesOnly: queryFlag(req, 'manualEntriesOnly') || undefined,
    fromDate: queryDate(req, 'fromDate'),
    toDate: queryDate(req, 'toDate'),
    submittedOnDateFrom: queryDate(req, 'submittedOnDateFrom'),
    submittedOnDateTo: queryDate(req, 'submittedOnDateTo'),
    transactionId: queryText(req, 'transactionId'),
    entityType: entityType(req),
    loanId: queryId(req, RESOURCE, 'loanId'),
    savingsId: queryId(req, RESOURCE, 'savingsId')
  };
}

const currencies = async (req: Request): Promise<CurrencyLookup> => currencyLookup(await readCurrencies(tenantKeyOf(req)));

const PAYMENT_DETAIL_FIELDS = ['paymentTypeId', 'accountNumber', 'checkNumber', 'routingCode', 'receiptNumber', 'bankNumber'];

/**
 * Fineract's manual journal entry body: the date read with `dateFormat` and `locale`, and each debit's and
 * credit's amount with the body's `locale`. Fineract's `accountingRule` templates are not served yet, so
 * that parameter is refused as unsupported.
 */
function manualEntryInput(req: Request): unknown {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const input = commandInput(req, {
    supported: ['officeId', 'currencyCode', 'transactionDate', 'referenceNumber', 'comments', 'credits', 'debits', ...PAYMENT_DETAIL_FIELDS],
    dates: ['transactionDate']
  });
  for (const side of ['credits', 'debits'] as const) {
    const items = body[side];
    if (!Array.isArray(items)) continue;
    input[side] = items.map((item: unknown, i) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const line = item as Record<string, unknown>;
      const amount = new FineractRequest({ [`${side}[${i}].amount`]: line.amount, locale: body.locale });
      const parsed = line.amount === undefined || line.amount === null || line.amount === '' ? undefined : amount.decimal(`${side}[${i}].amount`);
      amount.throwIfErrors();
      return { ...line, ...(parsed !== undefined ? { amount: parsed } : {}) };
    });
  }
  return input;
}

export const JOURNAL_ENTRY_ROUTES: readonly RouteSpec[] = [
  // FR-ACC-04: a manual entry; it always waits for a checker (CREATE_JOURNALENTRY_CHECKER).
  commandRoute({ method: 'post', path: '/', command: 'CREATE_JOURNALENTRY', input: manualEntryInput }),
  // FR-ACC-05: reverse a manual entry by its transactionId.
  commandDispatchRoute({
    method: 'post',
    path: '/:transactionId',
    resource: RESOURCE,
    verbs: {
      reverse: {
        command: 'REVERSE_JOURNALENTRY',
        input: (req) => commandInput(req, { supported: ['comments'], extra: { transactionId: String(req.params.transactionId) } })
      }
    }
  }),
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_JOURNALENTRY' },
    handler: async (req, res) => {
      const query = journalQuery(req);
      const page = {
        offset: pageNumber(req, 'offset', 0, 0),
        limit: pageNumber(req, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT),
        orderBy: queryEnum(req, RESOURCE, 'orderBy', JOURNAL_ORDER_BY) as JournalOrderBy | undefined,
        sortOrder: queryEnum(req, RESOURCE, 'sortOrder', ['ASC', 'DESC'] as const),
        runningBalance: queryFlag(req, 'runningBalance')
      };
      const [{ total, lines }, currency] = await Promise.all([readJournalLines(tenantKeyOf(req), query, page), currencies(req)]);
      res.json({ totalFilteredRecords: total, pageItems: lines.map((l) => journalEntryData(l, currency)) });
    }
  },
  {
    method: 'get',
    path: '/:journalEntryId',
    access: { permission: 'READ_JOURNALENTRY' },
    handler: async (req, res) => {
      const id = idParam(req, 'journalEntryId', (raw) => journalEntryNotFound(raw));
      const found = await readJournalLine(tenantKeyOf(req), id, queryFlag(req, 'runningBalance'));
      if (!found) throw journalEntryNotFound(id);
      res.json(journalEntryData(found, await currencies(req)));
    }
  }
];
