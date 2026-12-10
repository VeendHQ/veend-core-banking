/** Registers the maker-checker configuration command with the application's command registry (once). */

import { commandRegistry } from '../commands/define.js';
import { updatePermissions } from './update-permissions.js';

if (!commandRegistry.has(updatePermissions.type)) commandRegistry.register(updatePermissions);
