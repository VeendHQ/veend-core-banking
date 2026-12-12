/**
 * Credit risk's registrations (ADR-011): its commands with the command bus, the GL accounts its criteria
 * use, and the classification engine's COB steps.
 *
 * Loans are the only exposure kind so far, so lending's contract is loaded first: it registers the LOAN COB
 * target the CLASSIFICATION step runs on and the LOAN exposure source the step reads.
 */

import '../lending/contract.js';
import { commandRegistry } from '../../platform/commands/define.js';
import { registerGlAccountUser } from '../../kernel/accounting/contract.js';
import { registerClassificationCob } from './classification/cob.js';
import { PROVISIONING_COMMANDS } from './provisioning/commands.js';

export const RISK_COMMANDS = [...PROVISIONING_COMMANDS];

for (const command of RISK_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}

registerGlAccountUser({
  name: 'provisioning criteria',
  capability: 'risk',
  async uses(tx, glAccountId) {
    const [row] = await tx.query('SELECT 1 FROM provisioning_criteria_definition WHERE liability_account_id = $1 OR expense_account_id = $1 LIMIT 1', [glAccountId]);
    return Boolean(row);
  }
});

registerClassificationCob();
