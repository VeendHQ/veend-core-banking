/**
 * The Accounting kernel area's published surface (ADR-011; boundaries/contracts-only): the chart of
 * accounts, the posting engine, closures and ledger queries (05-modules/accounting.md, P3).
 *
 * - Importing this module registers the chart-of-accounts commands with the command bus.
 * - `read*` functions are for code outside a command (API GET routes): each opens a tenant transaction
 *   under the kernel role (../read.ts).
 * - `findGlAccount(s)` run inside a command whose search path includes the kernel schema (any
 *   capability's command does): loan products check their GL mappings with them (BR-LP-03).
 * - `registerGlAccountUser`: a capability that points at GL accounts registers here, so the chart does not
 *   disable, delete or retype an account it uses (BR-ACC-06).
 * - `post` / `reverseEntry`: the only way to write the ledger. A command passes its context and
 *   `PostingRequest`s naming roles, never GL accounts; `registerGlMappingSource` tells the engine where a
 *   product type's role mappings live (lending registers loan products).
 */

import './register.js';
import { kernelRead } from '../read.js';
import { findClosure, listClosures, type GlClosure } from './closures.js';
import { findGlAccount, listGlAccounts, type GlAccount, type GlAccountQuery } from './gl-accounts.js';
import {
  accountBalances,
  findJournalLine,
  listJournalLines,
  trialBalance,
  type JournalLine,
  type JournalPage,
  type JournalQuery,
  type TrialBalanceRow
} from './ledger.js';

export {
  decoratedName,
  findGlAccount,
  findGlAccounts,
  GL_ACCOUNT_TYPES,
  GL_ACCOUNT_USAGES,
  glAccountNotFound,
  registerGlAccountUser,
  typeName,
  usageName,
  type GlAccount,
  type GlAccountQuery,
  type GlAccountType,
  type GlAccountTypeName,
  type GlAccountUsage,
  type GlAccountUsageName,
  type GlAccountUser
} from './gl-accounts.js';
export { ACCOUNTING_COMMANDS } from './register.js';
export { closureNotFound, type GlClosure } from './closures.js';
export { loanRoleBalances } from './ledger.js';
export { JOURNAL_ORDER_BY, type JournalLine, type JournalOrderBy, type JournalPage, type JournalQuery, type JournalSide, type TrialBalanceRow } from './ledger.js';
export {
  closedUntil,
  journalEntryNotFound,
  post,
  postSystemEntry,
  POSTING_EVENTS,
  type LendingPostingEvent,
  POSTING_PARTS,
  registerGlMappingSource,
  resolveRole,
  reverseEntry,
  reverseSourceEntries,
  transactionNotFound,
  type GlMappingSource,
  type PostedEntry,
  type PostedLine,
  type PostingAccountingRule,
  type PostingContext,
  type PostingEvent,
  type PostingPart,
  type PostingPartName,
  type PostingRequest,
  type ProductGlMapping,
  type ManualEntryRequest,
  type ManualLine,
  type ReverseOptions,
  type SystemEntryRequest
} from './posting.js';

export const readGlAccounts = (tenantKey: string, query?: GlAccountQuery): Promise<GlAccount[]> => kernelRead(tenantKey, (tx) => listGlAccounts(tx, query));
export const readGlAccount = (tenantKey: string, id: number): Promise<GlAccount | undefined> => kernelRead(tenantKey, (tx) => findGlAccount(tx, id));
export const readGlAccountBalances = (tenantKey: string): Promise<Map<number, string>> => kernelRead(tenantKey, accountBalances);
export const readClosures = (tenantKey: string, officeId?: number): Promise<GlClosure[]> => kernelRead(tenantKey, (tx) => listClosures(tx, officeId));
export const readClosure = (tenantKey: string, id: number): Promise<GlClosure | undefined> => kernelRead(tenantKey, (tx) => findClosure(tx, id));
export const readJournalLines = (tenantKey: string, query: JournalQuery, page: JournalPage): Promise<{ total: number; lines: JournalLine[] }> =>
  kernelRead(tenantKey, (tx) => listJournalLines(tx, query, page));
export const readJournalLine = (tenantKey: string, id: number, runningBalance?: boolean): Promise<JournalLine | undefined> =>
  kernelRead(tenantKey, (tx) => findJournalLine(tx, id, runningBalance));
export const readTrialBalance = (tenantKey: string, options?: { asOf?: string; officeId?: number; currency?: string }): Promise<TrialBalanceRow[]> =>
  kernelRead(tenantKey, (tx) => trialBalance(tx, options));
