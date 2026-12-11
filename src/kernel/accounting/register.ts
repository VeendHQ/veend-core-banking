/** Registers the chart-of-accounts commands with the application's command registry (once). */

import { commandRegistry } from '../../platform/commands/define.js';
import { createGlAccount, deleteGlAccount, updateGlAccount } from './gl-accounts.js';

export const ACCOUNTING_COMMANDS = [createGlAccount, updateGlAccount, deleteGlAccount];

for (const command of ACCOUNTING_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}
