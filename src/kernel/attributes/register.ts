/** Registers the datatable definition commands with the application's command registry (once). */

import { commandRegistry } from '../../platform/commands/define.js';
import { DATATABLE_COMMANDS } from './definitions.js';

for (const command of DATATABLE_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}
