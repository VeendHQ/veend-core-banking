/** Registers the accounting commands (chart of accounts, closures) with the application's command registry (once). */

import { commandRegistry } from '../../platform/commands/define.js';
import { CLOSURE_COMMANDS } from './closures.js';
import { createGlAccount, deleteGlAccount, updateGlAccount } from './gl-accounts.js';

export const ACCOUNTING_COMMANDS = [createGlAccount, updateGlAccount, deleteGlAccount, ...CLOSURE_COMMANDS];

for (const command of ACCOUNTING_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}
