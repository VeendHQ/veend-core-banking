/**
 * Registers the lending commands (charges, loan products) with the application's command registry (once),
 * and tells the chart of accounts which GL accounts loan products use (accounting BR-ACC-06).
 */

import { commandRegistry } from '../../platform/commands/define.js';
import { registerGlAccountUser } from '../../kernel/accounting/contract.js';
import { CHARGE_COMMANDS } from './charges/commands.js';
import { LOAN_PRODUCT_COMMANDS } from './products/commands.js';

export const LENDING_COMMANDS = [...CHARGE_COMMANDS, ...LOAN_PRODUCT_COMMANDS];

for (const command of LENDING_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}

registerGlAccountUser({
  name: 'loan product',
  capability: 'lending',
  async uses(tx, glAccountId) {
    const [row] = await tx.query('SELECT 1 FROM loan_product_gl_mapping WHERE gl_account_id = $1 LIMIT 1', [glAccountId]);
    return Boolean(row);
  }
});
