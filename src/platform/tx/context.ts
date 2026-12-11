/**
 * TenantContext (platform-core §7): what the current async call chain is working on.
 *
 * S3 holds the tenant and the open transaction. The principal (S7), business and COB dates (S10)
 * are added to the same store by the slices that own them.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Capability } from '../tenancy/capabilities.js';
import type { TxHandle } from './tx.js';
import { TxUsageError } from './errors.js';

export interface TenantContextValue {
  readonly tenantKey?: string;
  readonly schema: string;
  readonly tx?: TxHandle;
  /** Set inside `withCapability`: the capability whose role and schemas the transaction is using (S11). */
  readonly capability?: Capability;
}

export const tenantContext = new AsyncLocalStorage<TenantContextValue>();

export function currentContext(): TenantContextValue | undefined {
  return tenantContext.getStore();
}

export function currentTx(): TxHandle | undefined {
  return tenantContext.getStore()?.tx;
}

export function currentCapability(): Capability | undefined {
  return tenantContext.getStore()?.capability;
}

export function currentTenantKey(): string | undefined {
  return tenantContext.getStore()?.tenantKey;
}

/** For repositories of financial tables: they only run inside a command's transaction (N2, N3). */
export function requireTx(): TxHandle {
  const tx = currentTx();
  if (!tx) throw new TxUsageError('This operation must run inside withTenantTx (one command = one transaction)');
  return tx;
}

/**
 * Run `fn` outside any open transaction: its own database work opens new transactions, which do not
 * see the open one's uncommitted rows. For the batch executor, which prepares each request outside the
 * enclosing transaction and runs only its command inside (see `CommandBus.enclose`).
 */
export function outsideTx<T>(fn: () => T): T {
  return tenantContext.exit(fn);
}

/** Run `fn` inside a transaction context captured earlier with `currentContext()` (CommandBus.enclose). */
export function inTxContext<T>(context: TenantContextValue, fn: () => T): T {
  return tenantContext.run(context, fn);
}
