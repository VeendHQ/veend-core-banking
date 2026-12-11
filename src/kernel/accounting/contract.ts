/**
 * The Accounting kernel area's published surface (ADR-011; boundaries/contracts-only): the chart of
 * accounts (05-modules/accounting.md, P3). The posting engine, closures and the trial balance join it.
 *
 * - Importing this module registers the chart-of-accounts commands with the command bus.
 * - `read*` functions are for code outside a command (API GET routes): each opens a tenant transaction
 *   under the kernel role (../read.ts).
 * - `findGlAccount(s)` run inside a command whose search path includes the kernel schema (any
 *   capability's command does): loan products check their GL mappings with them (BR-LP-03).
 * - `registerGlAccountUser`: a capability that points at GL accounts registers here, so the chart does not
 *   disable, delete or retype an account it uses (BR-ACC-06).
 */

import './register.js';
import { kernelRead } from '../read.js';
import { findGlAccount, listGlAccounts, type GlAccount, type GlAccountQuery } from './gl-accounts.js';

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

export const readGlAccounts = (tenantKey: string, query?: GlAccountQuery): Promise<GlAccount[]> => kernelRead(tenantKey, (tx) => listGlAccounts(tx, query));
export const readGlAccount = (tenantKey: string, id: number): Promise<GlAccount | undefined> => kernelRead(tenantKey, (tx) => findGlAccount(tx, id));
