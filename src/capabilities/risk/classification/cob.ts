/**
 * The classification engine's close of business (ADR-011 COB slots; roadmap "Classification engine"):
 *
 * - Step CLASSIFICATION (slot 50, after arrears, penalties and accrual, before NPA) on every target whose
 *   kind has an exposure source: the account's exposure as of the COB date, read from its owner through the
 *   kernel, is classed and written to the date's snapshot. An account with no exposure that day (paid off,
 *   written off) leaves the snapshot. A change of class from the previous snapshot emits
 *   `risk.classification_changed`.
 * - Tenant step CLASSIFICATION (after the items of a successful run): the date's snapshot is marked complete
 *   and old snapshots are pruned.
 *
 * Loans are the only kind so far (target LOAN, lending's source); CASA overdrafts join with deposits
 * (FR-WO-10) by registering a source and a target, without a change here.
 */

import { readExposure, type AccountKind } from '../../../kernel/account/contract.js';
import { cobRegistry, COB_STEP_ORDER, type CobItemContext, type CobTenantContext } from '../../../platform/cob/index.js';
import { classify, completeSnapshot, unclassify } from './store.js';

/** COB targets whose items are accounts of a kind with an exposure source. */
const TARGET_KINDS: Readonly<Record<string, AccountKind>> = { LOAN: 'LOAN' };

export async function classifyItem(ctx: CobItemContext, kind: AccountKind): Promise<void> {
  const { tx, cobDate, itemId } = ctx;
  const exposure = await readExposure(kind, itemId, cobDate);
  if (!exposure) {
    await unclassify(tx, cobDate, kind, itemId);
    return;
  }
  const { categoryId, previous } = await classify(tx, cobDate, exposure);
  if (previous !== undefined && previous !== categoryId) {
    ctx.emit({
      type: 'risk.classification_changed',
      aggregate: { type: kind.toLowerCase(), id: itemId },
      data: { accountKind: kind, accountId: itemId, cobDate, fromCategoryId: previous, toCategoryId: categoryId, daysPastDue: exposure.daysPastDue }
    });
  }
}

export async function completeClassification(ctx: CobTenantContext): Promise<void> {
  ctx.stats.classification = await completeSnapshot(ctx.tx, ctx.cobDate);
}

/** Register the steps for every target present (lending's LOAN target is registered before this runs). */
export function registerClassificationCob(): void {
  for (const [target, kind] of Object.entries(TARGET_KINDS)) {
    if (!cobRegistry.target(target) || cobRegistry.steps(target).some((s) => s.name === 'CLASSIFICATION')) continue;
    cobRegistry.registerStep({ target, name: 'CLASSIFICATION', order: COB_STEP_ORDER.CLASSIFICATION, capability: 'risk', run: (ctx) => classifyItem(ctx, kind) });
  }
  if (!cobRegistry.tenantSteps().some((s) => s.name === 'CLASSIFICATION')) {
    cobRegistry.registerTenantStep({ name: 'CLASSIFICATION', order: 86, capability: 'risk', run: completeClassification });
  }
}
