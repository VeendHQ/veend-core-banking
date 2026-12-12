/**
 * The account kernel's published surface (ADR-011 decision 3; architecture review §3.2): `financial_account`,
 * the `ProductEngine` contract and its registry, balance components, the status machine, holds and
 * statements. Lending's LoanEngine and the deposit engines are built on it.
 *
 * - A capability registers its engine (`productEngines.register`) and changes accounts only through
 *   `openAccount`, `updateTerms`, `applyEvent`, `placeHold` and `releaseHold`, inside its command.
 * - Reads (`findAccount`, `accountBalances`, `listHolds`, `accountStatement`, ...) take the command's
 *   transaction; `read*` functions open their own for API GET routes.
 * - Frozen at G3: after the gate a change needs an ADR.
 */

import { kernelRead } from '../read.js';
import { accountBalances, findAccount } from './accounts.js';
import type { Account, AccountRef } from './engine.js';
import { listHolds, type Hold } from './holds.js';
import { accountStatement, reconcileAccount, type Reconciliation, type Statement } from './statements.js';
import type { Money } from '../../platform/money/index.js';

export {
  ACCOUNT_KINDS,
  EngineRegistry,
  ID_SPACE,
  productEngines,
  type Account,
  type AccountEvent,
  type AccountKind,
  type AccountRef,
  type AccrualContext,
  type AccrualResult,
  type Allocation,
  type AllocationContext,
  type BalanceComponent,
  type Classification,
  type ClassificationContext,
  type EngineContext,
  type EnginePosting,
  type IdSpace,
  type Installment,
  type ProductEngine,
  type ScheduleContext,
  type StatementSpec,
  type StatusMachine,
  type StatusTransition
} from './engine.js';
export {
  accountBalances,
  accountNotFound,
  applyEvent,
  findAccount,
  heldTotal,
  listAccountIds,
  openAccount,
  statusHistory,
  updateTerms,
  type AccountContext,
  type AppliedEvent,
  type OpenAccountInput,
  type StatusChange
} from './accounts.js';
export { availableBalance, findHold, listHolds, placeHold, releaseHold, type Hold, type PlaceHoldInput } from './holds.js';
export { accountStatement, reconcileAccount, type Reconciliation, type Statement, type StatementLine } from './statements.js';
export {
  exposureKinds,
  readExposure,
  readExposureProducts,
  registerExposureSource,
  type Exposure,
  type ExposureProduct,
  type ExposureSource
} from './exposure.js';

export const readAccount = <T = unknown>(tenantKey: string, ref: AccountRef): Promise<Account<T> | undefined> =>
  kernelRead(tenantKey, (tx) => findAccount<T>(tx, ref));
export const readAccountBalances = (tenantKey: string, ref: AccountRef, currency: string): Promise<Map<string, Money>> =>
  kernelRead(tenantKey, (tx) => accountBalances(tx, ref, currency));
export const readHolds = (tenantKey: string, ref: AccountRef, options?: { activeOn?: string }): Promise<Hold[]> =>
  kernelRead(tenantKey, (tx) => listHolds(tx, ref, options));
export const readStatement = (tenantKey: string, ref: AccountRef, period?: { from?: string; to?: string }): Promise<Statement> =>
  kernelRead(tenantKey, (tx) => accountStatement(tx, ref, period));
export const readReconciliation = (tenantKey: string, ref: AccountRef): Promise<Reconciliation> =>
  kernelRead(tenantKey, (tx) => reconcileAccount(tx, ref));
