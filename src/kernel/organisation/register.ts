/** Registers the Organisation commands with the application's command registry (once). */

import { commandRegistry } from '../../platform/commands/define.js';
import { updateCurrencies } from './currencies.js';
import { activateHoliday, createHoliday, deleteHoliday, updateHoliday } from './holidays.js';
import { createOffice, updateOffice } from './offices.js';
import { createPaymentType, deletePaymentType, updatePaymentType } from './payment-types.js';
import { createStaff, updateStaff } from './staff.js';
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
