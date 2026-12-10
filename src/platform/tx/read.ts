/**
 * Reads of a capability's tables from outside a command (API GET routes, jobs), under that capability's
 * DB role and schemas (S11, ADR-011). A capability builds its read functions with this in its
 * `contract.ts`: `const lendingRead = capabilityReader('lending')`.
 *
 * - It opens a tenant transaction, or joins the open one on the same tenant when that already runs as
 *   the same capability (a command reading its own tables).
 * - It refuses to switch an open transaction from another capability: one capability may not read
 *   another's tables by calling its read functions from inside a command (S11 boundary).
 * - Lint (boundaries/capability-switch): capability code may name only its own capability here, and
 *   channel code may not use it at all; it goes through the capability's contract.
 */

import { assertCapability, type Capability } from '../tenancy/capabilities.js';
import { currentCapability, currentTx } from './context.js';
import { TxUsageError } from './errors.js';
import { withCapability, withTenantTx, type TxHandle } from './tx.js';

export type CapabilityRead = <T>(tenantKey: string, fn: (tx: TxHandle) => Promise<T>) => Promise<T>;

export function capabilityReader(capability: Capability): CapabilityRead {
  assertCapability(capability);
  return <T>(tenantKey: string, fn: (tx: TxHandle) => Promise<T>): Promise<T> => {
    if (currentTx() && currentCapability() !== undefined && currentCapability() !== capability) {
      throw new TxUsageError(`A ${String(currentCapability())} transaction cannot read ${capability} tables`);
    }
    return withTenantTx(tenantKey, () => withCapability(capability, fn));
  };
}
