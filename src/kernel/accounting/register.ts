/** Registers the accounting commands (chart of accounts, closures, manual journal entries) with the application's command registry (once). */

import { commandRegistry } from '../../platform/commands/define.js';
import { CLOSURE_COMMANDS } from './closures.js';
import { createGlAccount, deleteGlAccount, updateGlAccount } from './gl-accounts.js';
import { JOURNAL_ENTRY_COMMANDS } from './journal.js';
import './cob.js';

export const ACCOUNTING_COMMANDS = [createGlAccount, updateGlAccount, deleteGlAccount, ...CLOSURE_COMMANDS, ...JOURNAL_ENTRY_COMMANDS];

for (const command of ACCOUNTING_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}
