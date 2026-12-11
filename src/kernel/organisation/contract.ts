/**
 * The Organisation kernel area's published surface (ADR-011; boundaries/contracts-only). Offices, staff,
 * currencies, payment types, holidays and working days (05-modules/organisation.md).
 *
 * - Importing this module registers the Organisation commands with the command bus.
 * - `read*` functions are for code outside a command (API GET routes): each opens a tenant transaction
 *   under the kernel role (../read.ts).
 * - The functions that take a `TxHandle` run inside a command whose search path includes the kernel
 *   schema (any capability's command does), e.g. `loadCalendar` for the schedule engine,
 *   `paymentTypeByCode` for the transaction modules (organisation §7), `findOffice` and `findStaff` for
 *   clients, `findCurrency` for charges and loan products.
 */

import './register.js';
import { kernelRead } from '../read.js';
import { listCurrencies, type OrganisationCurrency } from './currencies.js';
import { findHoliday, listHolidays, type Holiday, type HolidayQuery } from './holidays.js';
import { allowedParents, findOffice, listOffices, type Office, type OfficeQuery } from './offices.js';
import { findPaymentType, listPaymentTypes, type PaymentType } from './payment-types.js';
import { findStaff, listStaff, type Staff, type StaffQuery } from './staff.js';
import { readWorkingDays, workingDaysOf, type WorkingDaysSettings } from './working-days.js';
import { loadCalendar } from './calendar-store.js';
import type { Calendar } from './calendar.js';
import type { TxHandle } from '../../platform/tx/index.js';

export {
  adjustDueDate,
  addDays,
  CalendarError,
  formatRecurrence,
  HOLIDAY_RESCHEDULING_TYPES,
  holidayOn,
  isWorkingDay,
  parseRecurrence,
  REPAYMENT_RESCHEDULE_TYPES,
  WEEKDAYS,
  type AdjustOptions,
  type Calendar,
  type CalendarHoliday,
  type HolidayReschedulingType,
  type RepaymentRescheduleType,
  type Weekday,
  type WorkingDays
} from './calendar.js';
export { loadCalendar } from './calendar-store.js';
export { decoratedName, findOffice, OFFICE_ORDER_BY, officeNotFound, type Office, type OfficeOrderBy, type OfficeQuery } from './offices.js';
export { findStaff, staffNotFound, type Staff, type StaffQuery, type StaffStatus } from './staff.js';
export { findCurrency, type OrganisationCurrency } from './currencies.js';
export { codeFromName, findPaymentType, paymentTypeByCode, type PaymentType } from './payment-types.js';
export { HOLIDAY_STATUSES, type Holiday, type HolidayQuery, type HolidayStatus } from './holidays.js';
export { type WorkingDaysSettings } from './working-days.js';
export { ORGANISATION_COMMANDS } from './register.js';

export const readOffices = (tenantKey: string, query?: OfficeQuery): Promise<Office[]> => kernelRead(tenantKey, (tx) => listOffices(tx, query));
export const readOffice = (tenantKey: string, id: number): Promise<Office | undefined> => kernelRead(tenantKey, (tx) => findOffice(tx, id));
export const readAllowedParents = (tenantKey: string, id?: number): Promise<Office[]> => kernelRead(tenantKey, (tx) => allowedParents(tx, id));
export const readStaffList = (tenantKey: string, query?: StaffQuery): Promise<Staff[]> => kernelRead(tenantKey, (tx) => listStaff(tx, query));
export const readStaff = (tenantKey: string, id: number): Promise<Staff | undefined> => kernelRead(tenantKey, (tx) => findStaff(tx, id));
export const readCurrencies = (tenantKey: string): Promise<OrganisationCurrency[]> => kernelRead(tenantKey, listCurrencies);
export const readPaymentTypes = (tenantKey: string): Promise<PaymentType[]> => kernelRead(tenantKey, listPaymentTypes);
export const readPaymentType = (tenantKey: string, id: number): Promise<PaymentType | undefined> => kernelRead(tenantKey, (tx) => findPaymentType(tx, id));
export const readHolidays = (tenantKey: string, query?: HolidayQuery): Promise<Holiday[]> => kernelRead(tenantKey, (tx) => listHolidays(tx, query));
export const readHoliday = (tenantKey: string, id: number): Promise<Holiday | undefined> => kernelRead(tenantKey, (tx) => findHoliday(tx, id));
export const readWorkingDaysSettings = (tenantKey: string): Promise<WorkingDaysSettings> => kernelRead(tenantKey, readWorkingDays);
export const readCalendar = (tenantKey: string, officeId: number): Promise<Calendar> => kernelRead(tenantKey, (tx) => loadCalendar(tx, officeId));
/** The tenant's working days as a calendar with no holidays: for schedules, which do not move off holidays unless asked to. */
export const workingDayCalendar = async (tx: TxHandle): Promise<Calendar> => ({ workingDays: workingDaysOf(await readWorkingDays(tx)), holidays: [] });
export const readWorkingDayCalendar = (tenantKey: string): Promise<Calendar> => kernelRead(tenantKey, workingDayCalendar);
