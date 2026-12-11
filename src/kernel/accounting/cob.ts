/**
 * The ledger's close-of-business check (05-modules/cob-jobs.md FR-COB-04; accounting BR-ACC-08): once a
 * run's items are closed, the trial balance as of the COB date must be zero in every currency. The result
 * is recorded on the run (`stats.trialBalance`); a non-zero balance is logged as an error for operations
 * (an alarm, not a failed run: the items are closed either way, and the cause is in the ledger, not COB).
 */

import log from '../../services/logger/index.js';
import { cobRegistry } from '../../platform/cob/index.js';
import { Money } from '../../platform/money/index.js';
import { withCapability } from '../../platform/tx/index.js';
import { trialBalance } from './ledger.js';

if (!cobRegistry.tenantSteps().some((s) => s.name === 'TRIAL_BALANCE')) {
  cobRegistry.registerTenantStep({
    name: 'TRIAL_BALANCE',
    order: 90,
    async run({ tx, tenantKey, cobDate, stats }) {
      const rows = await withCapability('kernel', () => trialBalance(tx, { asOf: cobDate }));
      const totals = new Map<string, Money>();
      for (const row of rows) totals.set(row.currencyCode, (totals.get(row.currencyCode) ?? Money.zero(row.currencyCode)).plus(Money.fromDb(row.balance, row.currencyCode)));
      const off = [...totals.entries()].filter(([, total]) => !total.isZero());
      stats.trialBalance = off.length === 0 ? 'BALANCED' : Object.fromEntries(off.map(([currency, total]) => [currency, total.toDb()]));
      if (off.length > 0) log.error('Trial balance is not zero after COB (BR-ACC-08)', { tenant: tenantKey, cobDate, off: stats.trialBalance });
    }
  });
}
