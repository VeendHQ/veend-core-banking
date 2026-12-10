/**
 * Organisation resources (05-modules/organisation.md §6; Fineract [V] OfficesApiResource, StaffApiResource,
 * CurrenciesApiResource, PaymentTypeApiResource, HolidaysApiResource, WorkingDaysApiResource).
 *
 *   GET/POST /offices, GET /offices/template, GET/PUT /offices/{id}            (?template=true on GET one)
 *   GET/POST /staff, GET/PUT /staff/{id}                                        (?template=true on GET one)
 *   GET/PUT  /currencies
 *   GET/POST /paymenttypes, GET/PUT/DELETE /paymenttypes/{id}
 *   GET/POST /holidays, GET /holidays/template, GET/PUT/DELETE /holidays/{id},
 *            POST /holidays/{id}?command=activate
 *   GET/PUT  /workingdays, GET /workingdays/template
 *
 * Writes go through the command bus (src/kernel/organisation); reads through the kernel contract, under
 * the kernel's DB role. This layer only translates shapes (ADR-011 L4).
 * - [Extension] fields: payment types' `isActive`; staff `emailAddress`; a holiday's `offices`.
 * - [A version] Field order, template contents and the exact `changes` are not verified against the
 *   pinned Fineract release (D12). `GET/POST /officetransactions` is served by Cash & branch (P6).
 * - [A] Data scoping by the user's office (OfficeScope) arrives with `/users`; until then every caller of
 *   a tenant sees all of its offices.
 */

import type { Request } from 'express';
import {
  decoratedName,
  HOLIDAY_RESCHEDULING_TYPES,
  OFFICE_ORDER_BY,
  readAllowedParents,
  readCurrencies,
  readHoliday,
  readHolidays,
  readOffice,
  readOffices,
  readPaymentType,
  readPaymentTypes,
  readStaff,
  readStaffList,
  readWorkingDaysSettings,
  REPAYMENT_RESCHEDULE_TYPES,
  type Holiday,
  type HolidayStatus,
  type Office,
  type OrganisationCurrency,
  type PaymentType,
  type Staff,
  type WorkingDaysSettings
} from '../../kernel/organisation/contract.js';
import { readBusinessDates } from '../../platform/business-date/store.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { commandRoute } from './commands.js';
import { notFound } from './errors.js';
import { badCommand, commandInput, idParam, queryDate, queryEnum, queryFlag, queryId, tenantKeyOf } from './inputs.js';
import { enumOption, fineractDate, type EnumOption, type FineractDate } from './serializers.js';

// ---------------------------------------------------------------------------------------------
// Offices

export interface OfficeData {
  id: number;
  name: string;
  nameDecorated: string;
  externalId?: string;
  openingDate: FineractDate;
  hierarchy: string;
  parentId?: number;
  parentName?: string;
  allowedParents?: OfficeLookup[];
}

export interface OfficeLookup {
  id: number;
  name: string;
  nameDecorated: string;
}

export function officeData(o: Office): OfficeData {
  return {
    id: o.id,
    name: o.name,
    nameDecorated: decoratedName(o),
    ...(o.externalId ? { externalId: o.externalId } : {}),
    openingDate: fineractDate(o.openingDate)!,
    hierarchy: o.hierarchy,
    ...(o.parentId !== undefined ? { parentId: o.parentId, parentName: o.parentName } : {})
  };
}

export const officeLookup = (o: Office): OfficeLookup => ({ id: o.id, name: o.name, nameDecorated: decoratedName(o) });

const officeNotFound = (id: string | number) => notFound('error.msg.office.id.invalid', `Office with identifier ${id} does not exist`, id);
const officeId = (req: Request) => idParam(req, 'officeId', officeNotFound);

const OFFICE_FIELDS = ['name', 'parentId', 'openingDate', 'externalId'];

export const OFFICE_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_OFFICE' },
    handler: async (req, res) => {
      const offices = await readOffices(tenantKeyOf(req), {
        orderBy: queryEnum(req, 'office', 'orderBy', OFFICE_ORDER_BY),
        sortOrder: queryEnum(req, 'office', 'sortOrder', ['ASC', 'DESC'] as const)
      });
      res.json(offices.map(officeData));
    }
  },
  {
    method: 'get',
    path: '/template',
    access: { permission: 'READ_OFFICE' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const [dates, parents] = await Promise.all([withTenantTx(tenantKey, (tx) => readBusinessDates(tx)), readAllowedParents(tenantKey)]);
      res.json({ openingDate: fineractDate(dates.business), allowedParents: parents.map(officeLookup) });
    }
  },
  {
    method: 'get',
    path: '/:officeId',
    access: { permission: 'READ_OFFICE' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const id = officeId(req);
      const office = await readOffice(tenantKey, id);
      if (!office) throw officeNotFound(id);
      const data: OfficeData = officeData(office);
      if (queryFlag(req, 'template')) data.allowedParents = (await readAllowedParents(tenantKey, id)).map(officeLookup);
      res.json(data);
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_OFFICE', input: (req) => commandInput(req, { supported: OFFICE_FIELDS, dates: ['openingDate'] }) }),
  commandRoute({
    method: 'put',
    path: '/:officeId',
    command: 'UPDATE_OFFICE',
    input: (req) => commandInput(req, { supported: OFFICE_FIELDS, dates: ['openingDate'], extra: { officeId: officeId(req) } })
  })
];

// ---------------------------------------------------------------------------------------------
// Staff

export interface StaffData {
  id: number;
  firstname: string;
  lastname: string;
  displayName: string;
  officeId: number;
  officeName: string;
  isLoanOfficer: boolean;
  externalId?: string;
  mobileNo?: string;
  isActive: boolean;
  joiningDate?: FineractDate;
  /** [Extension] */
  emailAddress?: string;
  allowedOffices?: OfficeLookup[];
}

export function staffData(s: Staff): StaffData {
  return {
    id: s.id,
    firstname: s.firstname,
    lastname: s.lastname,
    displayName: s.displayName,
    officeId: s.officeId,
    officeName: s.officeName,
    isLoanOfficer: s.isLoanOfficer,
    ...(s.externalId ? { externalId: s.externalId } : {}),
    ...(s.mobileNo ? { mobileNo: s.mobileNo } : {}),
    isActive: s.isActive,
    ...(s.joiningDate ? { joiningDate: fineractDate(s.joiningDate) } : {}),
    ...(s.emailAddress ? { emailAddress: s.emailAddress } : {})
  };
}

const staffNotFound = (id: string | number) => notFound('error.msg.staff.id.invalid', `Staff with identifier ${id} does not exist`, id);
const staffId = (req: Request) => idParam(req, 'staffId', staffNotFound);
const STAFF_FIELDS = ['officeId', 'firstname', 'lastname', 'isLoanOfficer', 'isActive', 'mobileNo', 'emailAddress', 'joiningDate', 'externalId'];

export const STAFF_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_STAFF' },
    handler: async (req, res) => {
      const list = await readStaffList(tenantKeyOf(req), {
        officeId: queryId(req, 'staff', 'officeId'),
        inOfficeHierarchy: queryFlag(req, 'staffInOfficeHierarchy'),
        loanOfficersOnly: queryFlag(req, 'loanOfficersOnly'),
        status: queryEnum(req, 'staff', 'status', ['active', 'inactive', 'all'] as const)
      });
      res.json(list.map(staffData));
    }
  },
  {
    method: 'get',
    path: '/:staffId',
    access: { permission: 'READ_STAFF' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const id = staffId(req);
      const found = await readStaff(tenantKey, id);
      if (!found) throw staffNotFound(id);
      const data = staffData(found);
      if (queryFlag(req, 'template')) data.allowedOffices = (await readOffices(tenantKey)).map(officeLookup);
      res.json(data);
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_STAFF', input: (req) => commandInput(req, { supported: STAFF_FIELDS, dates: ['joiningDate'] }) }),
  commandRoute({
    method: 'put',
    path: '/:staffId',
    command: 'UPDATE_STAFF',
    input: (req) => commandInput(req, { supported: STAFF_FIELDS, dates: ['joiningDate'], extra: { staffId: staffId(req) } })
  })
];

// ---------------------------------------------------------------------------------------------
// Currencies

export interface CurrencyData {
  code: string;
  name: string;
  decimalPlaces: number;
  inMultiplesOf?: number;
  displaySymbol?: string;
  nameCode: string;
  displayLabel: string;
}

export function currencyData(c: OrganisationCurrency): CurrencyData {
  return {
    code: c.code,
    name: c.name,
    decimalPlaces: c.decimalPlaces,
    ...(c.inMultiplesOf !== undefined ? { inMultiplesOf: c.inMultiplesOf } : {}),
    ...(c.displaySymbol ? { displaySymbol: c.displaySymbol } : {}),
    nameCode: `currency.${c.code}`,
    displayLabel: c.displaySymbol ? `${c.name} (${c.displaySymbol})` : `${c.name} [${c.code}]`
  };
}

export const CURRENCY_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_CURRENCY' },
    handler: async (req, res) => {
      const all = await readCurrencies(tenantKeyOf(req));
      res.json({ selectedCurrencyOptions: all.filter((c) => c.enabled).map(currencyData), currencyOptions: all.map(currencyData) });
    }
  },
  commandRoute({ method: 'put', path: '/', command: 'UPDATE_CURRENCY', input: (req) => commandInput(req, { supported: ['currencies'] }) })
];

// ---------------------------------------------------------------------------------------------
// Payment types

export interface PaymentTypeData {
  id: number;
  name: string;
  description?: string;
  isCashPayment: boolean;
  position: number;
  codeName: string;
  isSystemDefined: boolean;
  /** [Extension] Inactive types are kept for history; money cannot arrive by them. */
  isActive: boolean;
}

export function paymentTypeData(p: PaymentType): PaymentTypeData {
  return {
    id: p.id,
    name: p.name,
    ...(p.description ? { description: p.description } : {}),
    isCashPayment: p.isCashPayment,
    position: p.position,
    codeName: p.codeName,
    isSystemDefined: p.isSystemDefined,
    isActive: p.isActive
  };
}

const paymentTypeNotFound = (id: string | number) =>
  notFound('error.msg.paymenttype.id.invalid', `Payment Type with identifier ${id} does not exist`, id);
const paymentTypeId = (req: Request) => idParam(req, 'paymentTypeId', paymentTypeNotFound);
const PAYMENT_TYPE_FIELDS = ['name', 'description', 'isCashPayment', 'position', 'codeName', 'isActive'];

export const PAYMENT_TYPE_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_PAYMENTTYPE' },
    handler: async (req, res) => {
      res.json((await readPaymentTypes(tenantKeyOf(req))).map(paymentTypeData));
    }
  },
  {
    method: 'get',
    path: '/:paymentTypeId',
    access: { permission: 'READ_PAYMENTTYPE' },
    handler: async (req, res) => {
      const id = paymentTypeId(req);
      const found = await readPaymentType(tenantKeyOf(req), id);
      if (!found) throw paymentTypeNotFound(id);
      res.json(paymentTypeData(found));
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_PAYMENTTYPE', input: (req) => commandInput(req, { supported: PAYMENT_TYPE_FIELDS }) }),
  commandRoute({
    method: 'put',
    path: '/:paymentTypeId',
    command: 'UPDATE_PAYMENTTYPE',
    input: (req) => commandInput(req, { supported: PAYMENT_TYPE_FIELDS, extra: { paymentTypeId: paymentTypeId(req) } })
  }),
  commandRoute({ method: 'delete', path: '/:paymentTypeId', command: 'DELETE_PAYMENTTYPE', input: (req) => ({ paymentTypeId: paymentTypeId(req) }) })
];

// ---------------------------------------------------------------------------------------------
// Holidays

const HOLIDAY_STATUS: Record<HolidayStatus, EnumOption> = {
  PENDING_FOR_ACTIVATION: enumOption(100, 'holidayStatusType.pending.for.activation', 'Pending for activation'),
  ACTIVE: enumOption(300, 'holidayStatusType.active', 'Active'),
  DELETED: enumOption(600, 'holidayStatusType.deleted', 'Deleted')
};

const RESCHEDULING_TYPE_OPTIONS: EnumOption[] = [
  enumOption(HOLIDAY_RESCHEDULING_TYPES.RESCHEDULE_TO_NEXT_REPAYMENT_DATE, 'rescheduleType.rescheduletonextrepaymentdate', 'Reschedule to next repayment date'),
  enumOption(HOLIDAY_RESCHEDULING_TYPES.RESCHEDULE_TO_SPECIFIC_DATE, 'rescheduleType.rescheduletospecificdate', 'Reschedule to specified date')
];

export interface HolidayData {
  id: number;
  name: string;
  description?: string;
  fromDate: FineractDate;
  toDate: FineractDate;
  repaymentsRescheduledTo?: FineractDate;
  officeId?: number;
  status: EnumOption;
  reschedulingType: number;
  /** [Extension] The offices the holiday applies to (GET one). */
  offices?: OfficeLookup[];
}

export function holidayData(h: Holiday, officeId?: number): HolidayData {
  return {
    id: h.id,
    name: h.name,
    ...(h.description ? { description: h.description } : {}),
    fromDate: fineractDate(h.fromDate)!,
    toDate: fineractDate(h.toDate)!,
    ...(h.repaymentsRescheduledTo ? { repaymentsRescheduledTo: fineractDate(h.repaymentsRescheduledTo) } : {}),
    ...(officeId !== undefined ? { officeId } : {}),
    status: HOLIDAY_STATUS[h.status],
    reschedulingType: h.reschedulingType
  };
}

/** A `POST /{resource}/{id}?command=<verb>` route that takes one verb; any other is 400. */
function onlyCommand(resource: string, verb: string, spec: RouteSpec): RouteSpec {
  return {
    ...spec,
    handler: async (req, res) => {
      if (req.query.command !== verb) throw badCommand(resource, req.query.command, [verb]);
      return spec.handler(req, res);
    }
  };
}

const holidayNotFound = (id: string | number) => notFound('error.msg.holiday.id.invalid', `Holiday with identifier ${id} does not exist`, id);
const holidayId = (req: Request) => idParam(req, 'holidayId', holidayNotFound);
const HOLIDAY_FIELDS = ['name', 'description', 'fromDate', 'toDate', 'reschedulingType', 'repaymentsRescheduledTo', 'offices'];
const HOLIDAY_DATES = ['fromDate', 'toDate', 'repaymentsRescheduledTo'];

export const HOLIDAY_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_HOLIDAY' },
    handler: async (req, res) => {
      const officeId = queryId(req, 'holiday', 'officeId');
      const list = await readHolidays(tenantKeyOf(req), { officeId, fromDate: queryDate(req, 'fromDate'), toDate: queryDate(req, 'toDate') });
      res.json(list.map((h) => holidayData(h, officeId)));
    }
  },
  {
    method: 'get',
    path: '/template',
    access: { permission: 'READ_HOLIDAY' },
    handler: async (_req, res) => {
      res.json(RESCHEDULING_TYPE_OPTIONS);
    }
  },
  {
    method: 'get',
    path: '/:holidayId',
    access: { permission: 'READ_HOLIDAY' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const id = holidayId(req);
      const found = await readHoliday(tenantKey, id);
      if (!found) throw holidayNotFound(id);
      const offices = (await readOffices(tenantKey)).filter((o) => found.officeIds.includes(o.id));
      res.json({ ...holidayData(found), offices: offices.map(officeLookup) });
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_HOLIDAY', input: (req) => commandInput(req, { supported: HOLIDAY_FIELDS, dates: HOLIDAY_DATES }) }),
  onlyCommand('holiday', 'activate', commandRoute({ method: 'post', path: '/:holidayId', command: 'ACTIVATE_HOLIDAY', input: (req) => ({ holidayId: holidayId(req) }) })),
  commandRoute({
    method: 'put',
    path: '/:holidayId',
    command: 'UPDATE_HOLIDAY',
    input: (req) => commandInput(req, { supported: HOLIDAY_FIELDS, dates: HOLIDAY_DATES, extra: { holidayId: holidayId(req) } })
  }),
  commandRoute({ method: 'delete', path: '/:holidayId', command: 'DELETE_HOLIDAY', input: (req) => ({ holidayId: holidayId(req) }) })
];

// ---------------------------------------------------------------------------------------------
// Working days

const REPAYMENT_RESCHEDULE_OPTIONS: Record<number, EnumOption> = {
  [REPAYMENT_RESCHEDULE_TYPES.SAME_DAY]: enumOption(1, 'RepaymentRescheduleType.same.day', 'same day'),
  [REPAYMENT_RESCHEDULE_TYPES.MOVE_TO_NEXT_WORKING_DAY]: enumOption(2, 'RepaymentRescheduleType.move.to.next.working.day', 'move to next working day'),
  [REPAYMENT_RESCHEDULE_TYPES.MOVE_TO_NEXT_REPAYMENT_DAY]: enumOption(3, 'RepaymentRescheduleType.move.to.next.repayment.meeting.day', 'move to next repayment meeting day'),
  [REPAYMENT_RESCHEDULE_TYPES.MOVE_TO_PREVIOUS_WORKING_DAY]: enumOption(4, 'RepaymentRescheduleType.move.to.previous.working.day', 'move to previous working day')
};

export interface WorkingDaysData {
  id: number;
  recurrence: string;
  repaymentRescheduleType: EnumOption;
  extendTermForDailyRepayments: boolean;
  extendTermForRepaymentsOnHolidays: boolean;
  repaymentRescheduleOptions?: EnumOption[];
}

export function workingDaysData(w: WorkingDaysSettings): WorkingDaysData {
  return {
    id: 1,
    recurrence: w.recurrence,
    repaymentRescheduleType: REPAYMENT_RESCHEDULE_OPTIONS[w.repaymentRescheduleType],
    extendTermForDailyRepayments: w.extendTermForDailyRepayments,
    extendTermForRepaymentsOnHolidays: w.extendTermForRepaymentsOnHolidays
  };
}

export const WORKING_DAYS_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_WORKINGDAYS' },
    handler: async (req, res) => {
      res.json(workingDaysData(await readWorkingDaysSettings(tenantKeyOf(req))));
    }
  },
  {
    method: 'get',
    path: '/template',
    access: { permission: 'READ_WORKINGDAYS' },
    handler: async (req, res) => {
      const current = workingDaysData(await readWorkingDaysSettings(tenantKeyOf(req)));
      res.json({ ...current, repaymentRescheduleOptions: Object.values(REPAYMENT_RESCHEDULE_OPTIONS) });
    }
  },
  commandRoute({
    method: 'put',
    path: '/',
    command: 'UPDATE_WORKINGDAYS',
    input: (req) =>
      commandInput(req, { supported: ['recurrence', 'repaymentRescheduleType', 'extendTermForDailyRepayments', 'extendTermForRepaymentsOnHolidays'] })
  })
];

