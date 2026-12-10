/**
 * Registers the Organisation commands with the application's command registry (once), and gives the
 * platform's user commands their view of offices and staff (src/platform/iam/organisation-directory.ts).
 */

import { commandRegistry } from '../../platform/commands/define.js';
import { registerOrganisationDirectory } from '../../platform/iam/organisation-directory.js';
import { updateCurrencies } from './currencies.js';
import { activateHoliday, createHoliday, deleteHoliday, updateHoliday } from './holidays.js';
import { createOffice, findOffice, updateOffice } from './offices.js';
import { createPaymentType, deletePaymentType, updatePaymentType } from './payment-types.js';
import { createStaff, findStaff, updateStaff } from './staff.js';
import { updateWorkingDays } from './working-days.js';

export const ORGANISATION_COMMANDS = [
  createOffice,
  updateOffice,
  createStaff,
  updateStaff,
  updateCurrencies,
  createPaymentType,
  updatePaymentType,
  deletePaymentType,
  createHoliday,
  updateHoliday,
  activateHoliday,
  deleteHoliday,
  updateWorkingDays
];

for (const command of ORGANISATION_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}

registerOrganisationDirectory({
  async office(tx, id) {
    const found = await findOffice(tx, id);
    return found && { id: found.id, name: found.name };
  },
  async staff(tx, id) {
    const found = await findStaff(tx, id);
    return found && { id: found.id, officeId: found.officeId, displayName: found.displayName };
  }
});
