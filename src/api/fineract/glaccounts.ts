/**
 * The chart of accounts (05-modules/accounting.md §6; Fineract [V] GLAccountsApiResource).
 *
 *   GET  /glaccounts?type=&searchParam=&usage=&manualEntriesAllowed=&disabled=&fetchRunningBalance=
 *   GET  /glaccounts/template?type=
 *   GET  /glaccounts/{id}?template=true&fetchRunningBalance=
 *   POST /glaccounts, PUT /glaccounts/{id}, DELETE /glaccounts/{id}
 *
 * Writes go through the command bus (src/kernel/accounting); reads through the kernel contract.
 * - `tagId` reads `{ "id": 0 }` when an account has no tag, as Fineract 1.9 returns it (its row mapper
 *   reads the tag id as 0). [A version]
 * - `organizationRunningBalance` (with fetchRunningBalance=true) is the account's balance over all offices,
 *   in its natural sign (debit-normal for ASSET and EXPENSE), from the striped balances; Fineract reads the
 *   last line's running balance, which its periodic job fills in.
 * - An invalid `type` or `usage` filter answers Fineract's 403 `error.msg.glaccount.usage.invalid` (its
 *   GLAccountInvalidClassificationException, used for both).
 * - Not served: `downloadtemplate` and `uploadtemplate` (spreadsheet import).
 */

import type { Request } from 'express';
import {
  decoratedName,
  GL_ACCOUNT_TYPES,
  GL_ACCOUNT_USAGES,
  glAccountNotFound,
  readGlAccount,
  readGlAccountBalances,
  readGlAccounts,
  type GlAccount,
  type GlAccountQuery,
  type GlAccountType,
  type GlAccountTypeName,
  type GlAccountUsage
} from '../../kernel/accounting/contract.js';
import type { RouteSpec } from './access.js';
import { commandRoute } from './commands.js';
import { domainRuleViolation } from './errors.js';
import { commandInput, idParam, queryFlag, queryText, tenantKeyOf } from './inputs.js';
import { apiDecimal, enumOption, type ApiDecimal, type EnumOption } from './serializers.js';

const TYPE_LABELS: Record<GlAccountType, [string, GlAccountTypeName]> = {
  1: ['accountType.asset', 'ASSET'],
  2: ['accountType.liability', 'LIABILITY'],
  3: ['accountType.equity', 'EQUITY'],
  4: ['accountType.income', 'INCOME'],
  5: ['accountType.expense', 'EXPENSE']
};
export const glAccountTypeOption = (type: GlAccountType): EnumOption => enumOption(type, ...TYPE_LABELS[type]);
const usageOption = (usage: GlAccountUsage): EnumOption =>
  usage === GL_ACCOUNT_USAGES.DETAIL ? enumOption(1, 'accountUsage.detail', 'DETAIL') : enumOption(2, 'accountUsage.header', 'HEADER');

export interface GlAccountData {
  id: number;
  name: string;
  parentId?: number;
  glCode: string;
  disabled: boolean;
  manualEntriesAllowed: boolean;
  type: EnumOption;
  usage: EnumOption;
  description?: string;
  nameDecorated: string;
  tagId: { id: number };
  organizationRunningBalance?: ApiDecimal;
}

/** `runningBalance`: the account's natural-sign balance, when the caller asked for it (fetchRunningBalance). */
export function glAccountData(a: GlAccount, runningBalance?: string): GlAccountData {
  return {
    id: a.id,
    name: a.name,
    ...(a.parentId !== undefined ? { parentId: a.parentId } : {}),
    glCode: a.glCode,
    disabled: a.disabled,
    manualEntriesAllowed: a.manualEntriesAllowed,
    type: glAccountTypeOption(a.type),
    usage: usageOption(a.usage),
    ...(a.description !== undefined ? { description: a.description } : {}),
    nameDecorated: decoratedName(a),
    tagId: { id: a.tagId ?? 0 },
    ...(runningBalance !== undefined ? { organizationRunningBalance: apiDecimal(runningBalance) } : {})
  };
}

export interface GlAccountTemplateOptions {
  accountTypeOptions: EnumOption[];
  usageOptions: EnumOption[];
  assetHeaderAccountOptions?: GlAccountData[];
  liabilityHeaderAccountOptions?: GlAccountData[];
  equityHeaderAccountOptions?: GlAccountData[];
  incomeHeaderAccountOptions?: GlAccountData[];
  expenseHeaderAccountOptions?: GlAccountData[];
  allowedAssetsTagOptions: never[];
  allowedLiabilitiesTagOptions: never[];
  allowedEquityTagOptions: never[];
  allowedIncomeTagOptions: never[];
  allowedExpensesTagOptions: never[];
}

const HEADER_OPTION_KEYS: Record<GlAccountType, keyof GlAccountTemplateOptions> = {
  1: 'assetHeaderAccountOptions',
  2: 'liabilityHeaderAccountOptions',
  3: 'equityHeaderAccountOptions',
  4: 'incomeHeaderAccountOptions',
  5: 'expenseHeaderAccountOptions'
};

/** Fineract's template options: enabled header accounts per type (left out when there are none) and tag options (none yet). */
export function templateOptions(headers: readonly GlAccount[]): GlAccountTemplateOptions {
  const options: GlAccountTemplateOptions = {
    accountTypeOptions: ([1, 2, 3, 4, 5] as GlAccountType[]).map(glAccountTypeOption),
    usageOptions: [usageOption(1), usageOption(2)],
    allowedAssetsTagOptions: [],
    allowedLiabilitiesTagOptions: [],
    allowedEquityTagOptions: [],
    allowedIncomeTagOptions: [],
    allowedExpensesTagOptions: []
  };
  for (const type of [1, 2, 3, 4, 5] as GlAccountType[]) {
    const list = headers.filter((h) => h.type === type && !h.disabled).map((h) => glAccountData(h));
    if (list.length) (options as unknown as Record<string, GlAccountData[]>)[HEADER_OPTION_KEYS[type]] = list;
  }
  return options;
}

const invalidClassification = (value: string) =>
  // Fineract GLAccountInvalidClassificationException, thrown for a bad type or usage filter alike.
  domainRuleViolation('error.msg.glaccount.usage.invalid', `The following COA usage is invalid: ${value}`, value);

function queryCode<T extends number>(req: Request, name: string, allowed: readonly T[]): T | undefined {
  const v = queryText(req, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!/^\d+$/.test(v) || !allowed.includes(n as T)) throw invalidClassification(v);
  return n as T;
}

/** A Boolean query filter: absent means no filter; JAX-RS reads anything but `true` as false. */
function queryBoolean(req: Request, name: string): boolean | undefined {
  const v = queryText(req, name);
  return v === undefined ? undefined : v.toLowerCase() === 'true';
}

const glAccountIdOf = (req: Request) => idParam(req, 'glAccountId', (raw) => glAccountNotFound(raw));
const GL_ACCOUNT_FIELDS = ['name', 'parentId', 'glCode', 'disabled', 'manualEntriesAllowed', 'type', 'usage', 'description', 'tagId'] as const;
const ALL_TYPES = Object.values(GL_ACCOUNT_TYPES) as GlAccountType[];

const headerAccounts = (req: Request) => readGlAccounts(tenantKeyOf(req), { usage: GL_ACCOUNT_USAGES.HEADER, disabled: false });

export const GL_ACCOUNT_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_GLACCOUNT' },
    handler: async (req, res) => {
      const query: GlAccountQuery = {
        type: queryCode(req, 'type', ALL_TYPES),
        usage: queryCode(req, 'usage', [1, 2] as GlAccountUsage[]),
        search: queryText(req, 'searchParam'),
        manualEntriesAllowed: queryBoolean(req, 'manualEntriesAllowed'),
        disabled: queryBoolean(req, 'disabled')
      };
      const balances = queryFlag(req, 'fetchRunningBalance') ? await readGlAccountBalances(tenantKeyOf(req)) : undefined;
      res.json((await readGlAccounts(tenantKeyOf(req), query)).map((a) => glAccountData(a, balances && (balances.get(a.id) ?? '0'))));
    }
  },
  {
    method: 'get',
    path: '/template',
    access: { permission: 'READ_GLACCOUNT' },
    handler: async (req, res) => {
      // Fineract falls back to ASSET for a missing or out-of-range type.
      const raw = Number(queryText(req, 'type'));
      const type = (ALL_TYPES.includes(raw as GlAccountType) ? raw : 1) as GlAccountType;
      res.json({
        disabled: false,
        manualEntriesAllowed: true,
        type: glAccountTypeOption(type),
        usage: usageOption(GL_ACCOUNT_USAGES.DETAIL),
        ...templateOptions(await headerAccounts(req))
      });
    }
  },
  {
    method: 'get',
    path: '/:glAccountId',
    access: { permission: 'READ_GLACCOUNT' },
    handler: async (req, res) => {
      const id = glAccountIdOf(req);
      const found = await readGlAccount(tenantKeyOf(req), id);
      if (!found) throw glAccountNotFound(id);
      const balances = queryFlag(req, 'fetchRunningBalance') ? await readGlAccountBalances(tenantKeyOf(req)) : undefined;
      const data = glAccountData(found, balances && (balances.get(id) ?? '0'));
      res.json(queryFlag(req, 'template') ? { ...data, ...templateOptions(await headerAccounts(req)) } : data);
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_GLACCOUNT', input: (req) => commandInput(req, { supported: GL_ACCOUNT_FIELDS }) }),
  commandRoute({
    method: 'put',
    path: '/:glAccountId',
    command: 'UPDATE_GLACCOUNT',
    input: (req) => commandInput(req, { supported: GL_ACCOUNT_FIELDS, extra: { glAccountId: glAccountIdOf(req) } })
  }),
  commandRoute({ method: 'delete', path: '/:glAccountId', command: 'DELETE_GLACCOUNT', input: (req) => ({ glAccountId: glAccountIdOf(req) }) })
];

