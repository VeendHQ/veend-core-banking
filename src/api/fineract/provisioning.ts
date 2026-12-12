/**
 * Provisioning, Fineract [V] 1.9 (05-modules/writeoff-provisioning.md FR-WO-05/06, §6):
 *
 *   GET    /provisioningcategory                    [{ id, categoryName, categoryDescription }]
 *   POST   /provisioningcategory                    { categoryname, categorydescription? }
 *   PUT    /provisioningcategory/{id}               the same
 *   DELETE /provisioningcategory/{id}
 *   GET    /provisioningcriteria                    [{ criteriaId, criteriaName, createdBy }]
 *   GET    /provisioningcriteria/template           { definitions, loanProducts, glAccounts }
 *   GET    /provisioningcriteria/{id}               { criteriaId, criteriaName, loanProducts, definitions, exposureBasis }
 *   POST   /provisioningcriteria                    { criteriaName, loanProducts?, definitions, exposureBasis?, locale }
 *   PUT    /provisioningcriteria/{id}               any of them
 *   DELETE /provisioningcriteria/{id}
 *   GET    /provisioningentries?offset&limit        Page of runs
 *   GET    /provisioningentries/{id}                a run with its reservedAmount
 *   GET    /provisioningentries/entries?entryId&officeId&productId&categoryId&offset&limit   Page of lines
 *   POST   /provisioningentries                     { date, dateFormat, locale, createjournalentries? }
 *   POST   /provisioningentries/{id}?command=createjournalentry | recreateprovisioningentry
 *
 * [Extension] `exposureBasis` on criteria (BR-WO-04a), and on runs and lines; on runs `runDate`, `status`
 * and `source`; on lines `exposure`, `previousAmount`, `deltaAmount`, `loanCount`, `percentage`; on
 * categories `minDaysPastDue` and `maxDaysPastDue` for the classification classes.
 *
 * Provisioning is Credit risk's (ADR-011). A run reads the classification snapshot of its date, so it is
 * for a date whose close of business has run; a criteria's definitions repeat the classes' ranges.
 * Fineract reads these for any signed-in user; READ_PROVISIONCATEGORY, READ_PROVISIONCRITERIA and
 * READ_PROVISIONENTRIES are asked for here [A version].
 */

import type { Request } from 'express';
import { readGlAccounts, type GlAccount } from '../../kernel/accounting/contract.js';
import {
  categoryNotFound,
  criteriaNotFound,
  entryNotFound,
  readProvisionCategories,
  readProvisioningCriteria,
  readProvisioningCriteriaList,
  readProvisioningEntries,
  readProvisioningEntry,
  readProvisioningLines,
  readProvisioningTemplate,
  type ProvisionCategory,
  type ProvisioningCriteria,
  type ProvisioningEntry,
  type StoredLine
} from '../../capabilities/risk/contract.js';
import type { RouteSpec } from './access.js';
import { commandDispatchRoute, commandRoute } from './commands.js';
import { parameterError, parameterErrorWithValue, validationErrors } from './errors.js';
import { commandInput, idParam, queryText, tenantKeyOf } from './inputs.js';
import { FineractRequest } from './validation.js';
import { apiDecimal, fineractDate, type ApiDecimal, type FineractDate } from './serializers.js';

const CATEGORY = 'provisioningcategories';
const CRITERIA = 'provisioningcriteria';
const ENTRY = 'provisioningentry';
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {});

const toNumber = (v: unknown): unknown => (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v);

// --------------------------------------------------------------------------------------- serialisers

export interface ProvisioningCategoryData {
  id: number;
  categoryName: string;
  categoryDescription?: string;
  /** [Extension] A classification class's inclusive days-past-due range. */
  minDaysPastDue?: number;
  maxDaysPastDue?: number;
}

export interface ProvisioningDefinitionData {
  id?: number;
  categoryId: number;
  categoryName: string;
  minAge?: number;
  maxAge?: number;
  provisioningPercentage?: ApiDecimal;
  liabilityAccount?: number;
  liabilityCode?: string;
  liabilityName?: string;
  expenseAccount?: number;
  expenseCode?: string;
  expenseName?: string;
}

export interface ProvisioningCriteriaData {
  criteriaId: number;
  criteriaName: string;
  createdBy?: string;
  exposureBasis?: string;
  loanProducts?: { id: number; name: string; includeInBorrowerCycle: boolean }[];
  definitions?: ProvisioningDefinitionData[];
}

export interface ProvisioningEntryData {
  id: number;
  journalEntry: boolean;
  createdById?: number;
  createdUser: string;
  createdDate: FineractDate;
  modifiedById?: number;
  modifiedUser?: string;
  reservedAmount?: ApiDecimal;
  runDate: FineractDate;
  status: string;
  source: string;
  reservedAmounts?: { currencyCode: string; amount: ApiDecimal }[];
}

export interface ProvisioningLineData {
  historyId: number;
  officeId: number;
  officeName: string;
  currencyCode: string;
  productId: number;
  productName: string;
  categoryId: number;
  categoryName: string;
  overdueInDays: number;
  amountreserved: ApiDecimal;
  liablityAccount: number;
  liabilityAccountCode: string;
  liabilityAccountName: string;
  expenseAccount: number;
  expenseAccountCode: string;
  expenseAccountName: string;
  criteriaId?: number;
  exposureBasis: string;
  percentage: ApiDecimal;
  loanCount: number;
  exposure: ApiDecimal;
  previousAmount: ApiDecimal;
  deltaAmount: ApiDecimal;
  journalEntryId?: number;
}

const categoryData = (c: ProvisionCategory): ProvisioningCategoryData => ({
  id: c.id,
  categoryName: c.name,
  ...(c.description !== undefined ? { categoryDescription: c.description } : {}),
  ...(c.classRange ? { minDaysPastDue: c.classRange.minDaysPastDue, maxDaysPastDue: c.classRange.maxDaysPastDue } : {})
});

export const criteriaData = (c: ProvisioningCriteria): ProvisioningCriteriaData => ({
  criteriaId: c.id,
  criteriaName: c.name,
  createdBy: c.createdBy,
  exposureBasis: c.exposureBasis,
  // [A version] Loan products here have no borrower-cycle setting yet: false.
  loanProducts: c.products.map((p) => ({ id: p.id, name: p.name, includeInBorrowerCycle: false })),
  definitions: c.definitions.map((d) => ({
    id: d.id,
    categoryId: d.categoryId,
    categoryName: d.categoryName,
    minAge: d.minAge,
    maxAge: d.maxAge,
    provisioningPercentage: apiDecimal(d.percentage),
    liabilityAccount: d.liabilityAccount.id,
    liabilityCode: d.liabilityAccount.glCode,
    liabilityName: d.liabilityAccount.name,
    expenseAccount: d.expenseAccount.id,
    expenseCode: d.expenseAccount.glCode,
    expenseName: d.expenseAccount.name
  }))
});

export function entryData(e: ProvisioningEntry, withReserved: boolean): ProvisioningEntryData {
  const single = e.reserved.length === 1 ? e.reserved[0]! : undefined;
  return {
    id: e.id,
    journalEntry: e.status === 'POSTED',
    ...(e.createdById !== undefined ? { createdById: e.createdById } : {}),
    createdUser: e.createdBy,
    // [V] Fineract's created date is the run's date.
    createdDate: fineractDate(e.runDate)!,
    ...(e.modifiedById !== undefined ? { modifiedById: e.modifiedById } : {}),
    ...(e.modifiedBy !== undefined ? { modifiedUser: e.modifiedBy } : {}),
    ...(withReserved ? { reservedAmount: apiDecimal(single?.amount ?? (e.reserved.length === 0 ? '0' : e.reserved[0]!.amount)) } : {}),
    runDate: fineractDate(e.runDate)!,
    status: e.status,
    source: e.source,
    ...(withReserved && e.reserved.length > 1 ? { reservedAmounts: e.reserved.map((r) => ({ currencyCode: r.currency, amount: apiDecimal(r.amount) })) } : {})
  };
}

export const lineData = (l: StoredLine): ProvisioningLineData => ({
  historyId: l.entryId,
  officeId: l.officeId,
  officeName: l.officeName,
  currencyCode: l.currency,
  productId: l.productId,
  productName: l.productName,
  categoryId: l.categoryId,
  categoryName: l.categoryName,
  overdueInDays: l.overdueDays,
  amountreserved: apiDecimal(l.reserved.toDb()),
  // [V] Fineract's spelling.
  liablityAccount: l.liabilityAccountId,
  liabilityAccountCode: l.liabilityAccount.glCode,
  liabilityAccountName: l.liabilityAccount.name,
  expenseAccount: l.expenseAccountId,
  expenseAccountCode: l.expenseAccount.glCode,
  expenseAccountName: l.expenseAccount.name,
  ...(l.criteriaId !== undefined ? { criteriaId: l.criteriaId } : {}),
  exposureBasis: l.exposureBasis,
  percentage: apiDecimal(l.percentage),
  loanCount: l.loanCount,
  exposure: apiDecimal(l.exposure.toDb()),
  previousAmount: apiDecimal(l.previous.toDb()),
  deltaAmount: apiDecimal(l.delta.toDb()),
  ...(l.journalEntryId !== undefined ? { journalEntryId: l.journalEntryId } : {})
});

const glAccountOption = (a: GlAccount) => ({ id: a.id, name: a.name, glCode: a.glCode, type: a.type, disabled: a.disabled });

// -------------------------------------------------------------------------------------------- inputs

const categoryIdOf = (req: Request) => idParam(req, 'categoryId', categoryNotFound);
const criteriaIdOf = (req: Request) => idParam(req, 'criteriaId', criteriaNotFound);
const entryIdOf = (req: Request) => idParam(req, 'entryId', entryNotFound);

/** [V] ProvisioningCategoryDefinitionJsonDeserializer. */
function categoryInput(req: Request, update: boolean, extra?: Record<string, unknown>): Record<string, unknown> {
  const body = bodyOf(req);
  const r = new FineractRequest(body).supportedParameters('categoryname', 'categorydescription');
  const name = r.parameter(CATEGORY, 'categoryname');
  if (!update || 'categoryname' in body) name.notBlank().notExceedingLengthOf(100);
  r.throwIfErrors();
  return {
    ...(body.categoryname !== undefined ? { categoryName: body.categoryname } : {}),
    ...(body.categorydescription !== undefined ? { categoryDescription: body.categorydescription } : {}),
    ...extra
  };
}

const DEFINITION_FIELDS = ['id', 'categoryId', 'categoryName', 'minAge', 'maxAge', 'provisioningPercentage', 'liabilityAccount', 'expenseAccount'];

/** [V] ProvisioningCriteriaDefinitionJsonDeserializer: shapes and Fineract's per-item codes; rules are the command's. */
function criteriaInput(req: Request, update: boolean, extra?: Record<string, unknown>): Record<string, unknown> {
  const body = bodyOf(req);
  if (Object.keys(body).length === 0) {
    // [V] ProvisioningCriteriaCannotBeCreatedException (a 404 in Fineract).
    throw validationErrors([
      parameterError(
        `error.msg.provisioningcriteria.cannot.be.${update ? 'updated' : 'created'}`,
        'criterianame, loanproducts[], provisioningcriteria[] params are missing in the request',
        'body'
      )
    ]);
  }
  const r = new FineractRequest(body).supportedParameters('criteriaName', 'loanProducts', 'definitions', 'exposureBasis', ...(update ? ['criteriaId'] : []));
  if (!update || 'criteriaName' in body) r.parameter(CRITERIA, 'criteriaName').notBlank().notExceedingLengthOf(200);
  const input: Record<string, unknown> = {};
  if (body.criteriaName !== undefined) input.criteriaName = body.criteriaName;
  if (body.exposureBasis !== undefined) input.exposureBasis = body.exposureBasis;
  if ('loanProducts' in body) {
    r.parameter(CRITERIA, 'loanProducts').arrayNotEmpty();
    if (Array.isArray(body.loanProducts)) {
      input.loanProducts = body.loanProducts.map((p, i) => {
        const item = p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : { id: p };
        const sub = new FineractRequest(item).supportedParameters('id', 'name', 'includeInBorrowerCycle');
        sub.parameter(CRITERIA, `loanProducts[${i + 1}].id`, toNumber(item.id)).notNull().integerGreaterThanZero();
        r.add(...sub.takeErrors());
        return toNumber(item.id);
      });
    }
  }
  if (!update || 'definitions' in body) {
    r.parameter(CRITERIA, 'definitions').arrayNotEmpty();
    if (Array.isArray(body.definitions)) {
      input.definitions = body.definitions.map((d, i) => {
        const item = d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : {};
        const sub = new FineractRequest({ ...item, locale: body.locale }).supportedParameters(...DEFINITION_FIELDS);
        const at = (name: string) => sub.parameter(CRITERIA, `${name}[${i + 1}]`, toNumber(item[name]));
        const required = !update || item.id === undefined;
        if (required) {
          at('categoryId').notNull().integerGreaterThanZero();
          at('minAge').notNull();
          at('maxAge').notNull();
          at('provisioningPercentage').notNull();
          at('liabilityAccount').notNull().integerGreaterThanZero();
          at('expenseAccount').notNull().integerGreaterThanZero();
        }
        const percentage = sub.decimal('provisioningPercentage');
        if (percentage !== undefined) at('provisioningPercentage').zeroOrPositiveAmount();
        const out: Record<string, unknown> = {};
        for (const name of ['id', 'categoryId', 'minAge', 'maxAge', 'liabilityAccount', 'expenseAccount']) {
          if (item[name] !== undefined && item[name] !== null) out[name] = toNumber(item[name]);
        }
        if (percentage !== undefined) out.provisioningPercentage = percentage;
        r.add(...sub.takeErrors());
        return out;
      });
    }
  }
  r.throwIfErrors();
  return { ...input, ...extra };
}

/** [V] ProvisioningEntriesDefinitionJsonDeserializer: `date` (with dateFormat and locale), optional `createjournalentries`. */
function entryInput(req: Request): Record<string, unknown> {
  const body = bodyOf(req);
  if (Object.keys(body).length === 0) {
    throw validationErrors([
      parameterError('error.msg.provisioningentry.cannot.be.created', 'locale, dateformat, date, createjournalentries params are missing in the request', 'body')
    ]);
  }
  const input = commandInput(req, { supported: ['date', 'createjournalentries'], dates: ['date'] });
  const r = new FineractRequest(body);
  r.parameter(CRITERIA, 'date', input.date).notBlank();
  if ('createjournalentries' in body) {
    const flag = r.boolean('createjournalentries');
    if (flag !== undefined) input.createjournalentries = flag;
  }
  r.throwIfErrors();
  return input;
}

function pageNumber(req: Request, resource: string, name: string, fallback: number, min: number, max?: number): number {
  const raw = queryText(req, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!/^\d{1,9}$/.test(raw) || n < min || (max !== undefined && n > max)) {
    throw validationErrors([
      parameterErrorWithValue(
        `validation.msg.${resource}.${name}.invalid`,
        max !== undefined ? `The parameter \`${name}\` must be between ${min} and ${max}.` : `The parameter \`${name}\` must be ${min} or more.`,
        name,
        raw
      )
    ]);
  }
  return n;
}

function queryNumber(req: Request, name: string): number | undefined {
  const raw = queryText(req, name);
  if (raw === undefined) return undefined;
  if (!/^\d{1,18}$/.test(raw)) throw validationErrors([parameterErrorWithValue(`validation.msg.${ENTRY}.${name}.invalid`, `The parameter \`${name}\` must be an id.`, name, raw)]);
  return Number(raw);
}

// -------------------------------------------------------------------------------------------- routes

export const PROVISIONING_CATEGORY_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_PROVISIONCATEGORY' },
    handler: async (req, res) => {
      res.json((await readProvisionCategories(tenantKeyOf(req))).map(categoryData));
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_PROVISIONCATEGORY', input: (req) => categoryInput(req, false) }),
  commandRoute({
    method: 'put',
    path: '/:categoryId',
    command: 'UPDATE_PROVISIONCATEGORY',
    input: (req) => categoryInput(req, true, { categoryId: categoryIdOf(req) })
  }),
  commandRoute({ method: 'delete', path: '/:categoryId', command: 'DELETE_PROVISIONCATEGORY', input: (req) => ({ categoryId: categoryIdOf(req) }) })
];

export const PROVISIONING_CRITERIA_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_PROVISIONCRITERIA' },
    handler: async (req, res) => {
      res.json((await readProvisioningCriteriaList(tenantKeyOf(req))).map((c) => ({ criteriaId: c.id, criteriaName: c.name, createdBy: c.createdBy })));
    }
  },
  {
    method: 'get',
    path: '/template',
    access: { permission: 'READ_PROVISIONCRITERIA' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const template = await readProvisioningTemplate(tenantKey);
      const accounts = (await readGlAccounts(tenantKey)).filter((a) => a.usage === 1 && !a.disabled);
      res.json({
        definitions: template.categories.map((c) => ({ categoryId: c.id, categoryName: c.name })),
        loanProducts: template.products.map((p) => ({ id: p.id, name: p.name, includeInBorrowerCycle: false })),
        glAccounts: accounts.map(glAccountOption)
      });
    }
  },
  {
    method: 'get',
    path: '/:criteriaId',
    access: { permission: 'READ_PROVISIONCRITERIA' },
    handler: async (req, res) => {
      const id = criteriaIdOf(req);
      const criteria = await readProvisioningCriteria(tenantKeyOf(req), id);
      if (!criteria) throw criteriaNotFound(id);
      res.json(criteriaData(criteria));
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_PROVISIONCRITERIA', input: (req) => criteriaInput(req, false) }),
  commandRoute({
    method: 'put',
    path: '/:criteriaId',
    command: 'UPDATE_PROVISIONCRITERIA',
    input: (req) => {
      const input = criteriaInput(req, true, { criteriaId: criteriaIdOf(req) });
      delete (input as { criteriaId?: unknown }).criteriaId;
      return { ...input, criteriaId: criteriaIdOf(req) };
    }
  }),
  commandRoute({ method: 'delete', path: '/:criteriaId', command: 'DELETE_PROVISIONCRITERIA', input: (req) => ({ criteriaId: criteriaIdOf(req) }) })
];

export const PROVISIONING_ENTRY_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_PROVISIONENTRIES' },
    handler: async (req, res) => {
      const page = await readProvisioningEntries(tenantKeyOf(req), {
        offset: pageNumber(req, ENTRY, 'offset', 0, 0),
        limit: pageNumber(req, ENTRY, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT)
      });
      res.json({ totalFilteredRecords: page.total, pageItems: page.items.map((e) => entryData(e, false)) });
    }
  },
  {
    method: 'get',
    path: '/entries',
    access: { permission: 'READ_PROVISIONENTRIES' },
    handler: async (req, res) => {
      const page = await readProvisioningLines(tenantKeyOf(req), {
        ...(queryNumber(req, 'entryId') !== undefined ? { entryId: queryNumber(req, 'entryId')! } : {}),
        ...(queryNumber(req, 'officeId') !== undefined ? { officeId: queryNumber(req, 'officeId')! } : {}),
        ...(queryNumber(req, 'productId') !== undefined ? { productId: queryNumber(req, 'productId')! } : {}),
        ...(queryNumber(req, 'categoryId') !== undefined ? { categoryId: queryNumber(req, 'categoryId')! } : {}),
        offset: pageNumber(req, ENTRY, 'offset', 0, 0),
        limit: pageNumber(req, ENTRY, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT)
      });
      res.json({ totalFilteredRecords: page.total, pageItems: page.items.map(lineData) });
    }
  },
  {
    method: 'get',
    path: '/:entryId',
    access: { permission: 'READ_PROVISIONENTRIES' },
    handler: async (req, res) => {
      const id = entryIdOf(req);
      const found = await readProvisioningEntry(tenantKeyOf(req), id);
      if (!found) throw entryNotFound(id);
      res.json(entryData(found, true));
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_PROVISIONENTRIES', input: (req) => entryInput(req) }),
  commandDispatchRoute({
    method: 'post',
    path: '/:entryId',
    resource: ENTRY,
    verbs: {
      createjournalentry: { command: 'CREATE_PROVISIONJOURNALENTRIES', input: (req) => ({ entryId: entryIdOf(req) }) },
      recreateprovisioningentry: { command: 'RECREATE_PROVISIONENTRIES', input: (req) => ({ entryId: entryIdOf(req) }) }
    }
  })
];
