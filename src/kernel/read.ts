/**
 * Reads of kernel tables from outside a command (API GET routes, jobs). Commands get their scope from the
 * bus; a read opens a tenant transaction and runs under the kernel's DB role and schema (S11), so it sees
 * the kernel tables and nothing else. Kernel areas export read functions built on this from their
 * `contract.ts`; channel code never switches capability itself (boundaries/capability-switch).
 *
 * Inside an open transaction on the same tenant (a command handler, say) it joins that transaction.
 */

import { withCapability, withTenantTx, type TxHandle } from '../platform/tx/index.js';

export function kernelRead<T>(tenantKey: string, fn: (tx: TxHandle) => Promise<T>): Promise<T> {
  return withTenantTx(tenantKey, () => withCapability('kernel', fn));
}
