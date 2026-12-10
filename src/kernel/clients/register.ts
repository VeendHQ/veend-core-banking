/** Registers the client commands with the application's command registry (once). */

import { commandRegistry } from '../../platform/commands/define.js';
import { CLIENT_COMMANDS } from './commands.js';

for (const command of CLIENT_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}
