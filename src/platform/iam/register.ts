/** Registers the user and role commands with the application's command registry (once). */

import { commandRegistry } from '../commands/define.js';
import { ROLE_COMMANDS } from './roles.js';
import { USER_COMMANDS } from './users.js';

export const IAM_COMMANDS = [...ROLE_COMMANDS, ...USER_COMMANDS];

for (const command of IAM_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}
