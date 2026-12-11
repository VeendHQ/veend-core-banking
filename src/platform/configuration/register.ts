/** Registers the configuration command with the application's command registry (once). */

import { commandRegistry } from '../commands/define.js';
import { updateConfiguration } from './command.js';

if (!commandRegistry.has(updateConfiguration.type)) commandRegistry.register(updateConfiguration);
