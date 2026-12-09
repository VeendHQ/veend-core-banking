/** Registers the business-date command with the application's command registry (once). */

import { commandRegistry } from '../commands/define.js';
import { updateBusinessDate } from './command.js';

if (!commandRegistry.has(updateBusinessDate.type)) commandRegistry.register(updateBusinessDate);
