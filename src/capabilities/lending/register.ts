/** Registers the lending commands (charges, loan products) with the application's command registry (once). */

import { commandRegistry } from '../../platform/commands/define.js';
import { CHARGE_COMMANDS } from './charges/commands.js';
import { LOAN_PRODUCT_COMMANDS } from './products/commands.js';

export const LENDING_COMMANDS = [...CHARGE_COMMANDS, ...LOAN_PRODUCT_COMMANDS];

for (const command of LENDING_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}
