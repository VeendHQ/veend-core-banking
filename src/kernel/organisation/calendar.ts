/**
 * Due-date adjustment for holidays and non-working days (Organisation FR-ORG-06, BR-ORG-04).
 *
 * `adjustDueDate` is pure: it takes the office's calendar (the tenant's working days and the office's
 * active holidays, loaded by `loadCalendar` in ./calendar-store.ts) and returns the date a repayment that
 * falls due on `due` is moved to. The schedule engine (P2) calls it per instalment, with the product's
 * flags deciding whether holidays and working days apply (default off, to match today's behaviour [A]).
 *
 * Rules, as Fineract applies them:
 * - A due date inside an active holiday moves to the holiday's `repaymentsRescheduledTo` (reschedule
 *   type 2) or to the next repayment date (type 1).
 * - A due date on a non-working day follows the repayment reschedule type: stay (SAME_DAY), the next or
 *   previous working day, or the next repayment date.
 * - The rules repeat until the date is a working day outside every holiday (a holiday may reschedule onto a
 *   weekend, say). A calendar that never settles (a holiday rescheduled onto a day that moves back into it)
 *   is a configuration error, reported as such rather than looped on.
 *
 * Dates are ISO `YYYY-MM-DD` strings throughout; weekdays are computed in UTC, so the result does not
 * depend on the server's timezone.
 */

export const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** Fineract `RepaymentRescheduleType` ids (BR-ORG-04). */
export const REPAYMENT_RESCHEDULE_TYPES = {
  SAME_DAY: 1,
  MOVE_TO_NEXT_WORKING_DAY: 2,
  MOVE_TO_NEXT_REPAYMENT_DAY: 3,
  MOVE_TO_PREVIOUS_WORKING_DAY: 4
} as const;
export type RepaymentRescheduleType = (typeof REPAYMENT_RESCHEDULE_TYPES)[keyof typeof REPAYMENT_RESCHEDULE_TYPES];

/** Fineract holiday `RescheduleType` ids. */
export const HOLIDAY_RESCHEDULING_TYPES = {
  RESCHEDULE_TO_NEXT_REPAYMENT_DATE: 1,
  RESCHEDULE_TO_SPECIFIC_DATE: 2
} as const;
export type HolidayReschedulingType = (typeof HOLIDAY_RESCHEDULING_TYPES)[keyof typeof HOLIDAY_RESCHEDULING_TYPES];

export interface WorkingDays {
  readonly days: ReadonlySet<Weekday>;
  readonly repaymentRescheduleType: RepaymentRescheduleType;
  readonly extendTermForDailyRepayments: boolean;
  readonly extendTermForRepaymentsOnHolidays: boolean;
}

export interface CalendarHoliday {
  readonly fromDate: string;
  readonly toDate: string;
  readonly reschedulingType: HolidayReschedulingType;
  /** Set when `reschedulingType` is 2 (to a specific date). */
  readonly repaymentsRescheduledTo?: string;
}

/** One office's calendar: the tenant's working days and the office's active holidays. */
export interface Calendar {
  readonly workingDays: WorkingDays;
  readonly holidays: readonly CalendarHoliday[];
}

export interface AdjustOptions {
  /** Apply holidays (default true). Products switch this off. */
  readonly applyHolidays?: boolean;
  /** Apply non-working days (default true). */
  readonly applyWorkingDays?: boolean;
  /** Overrides the tenant's repayment reschedule type for non-working days. */
  readonly policy?: RepaymentRescheduleType;
  /** The next instalment's due date, for the "next repayment date" rules. */
  readonly nextRepaymentDate?: string;
}

export class CalendarError extends Error {
  readonly name = 'CalendarError';
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function toUtc(date: string): Date {
  const m = ISO_DATE.exec(date);
  if (!m) throw new CalendarError(`"${date}" is not a YYYY-MM-DD date`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.toISOString().slice(0, 10) !== date) throw new CalendarError(`"${date}" is not a calendar date`);
  return d;
}

/** `date` plus `days` (negative to go back). */
export function addDays(date: string, days: number): string {
  const d = toUtc(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[toUtc(date).getUTCDay()];
}

export function isWorkingDay(date: string, workingDays: WorkingDays): boolean {
  return workingDays.days.has(weekdayOf(date));
}

/** The active holiday that covers `date`, if any. */
export function holidayOn(date: string, holidays: readonly CalendarHoliday[]): CalendarHoliday | undefined {
  toUtc(date);
  return holidays.find((h) => h.fromDate <= date && date <= h.toDate);
}

/**
 * The working days of a Fineract recurrence rule, `FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR`.
 * Only weekly rules with interval 1 and at least one day describe working days; anything else is refused.
 */
export function parseRecurrence(rule: string): Set<Weekday> {
  const parts = new Map<string, string>();
  for (const part of rule.trim().split(';')) {
    const [key, value, ...rest] = part.split('=');
    if (!key || value === undefined || rest.length > 0 || parts.has(key.toUpperCase())) {
      throw new CalendarError(`"${rule}" is not a recurrence rule`);
    }
    parts.set(key.trim().toUpperCase(), value.trim().toUpperCase());
  }
  for (const key of parts.keys()) {
    if (!['FREQ', 'INTERVAL', 'BYDAY'].includes(key)) throw new CalendarError(`Recurrence rule part ${key} is not supported`);
  }
  if (parts.get('FREQ') !== 'WEEKLY') throw new CalendarError('Working days must be a weekly rule (FREQ=WEEKLY)');
  if (parts.has('INTERVAL') && parts.get('INTERVAL') !== '1') throw new CalendarError('Working days must repeat every week (INTERVAL=1)');
  const days = (parts.get('BYDAY') ?? '').split(',').map((d) => d.trim()).filter(Boolean);
  if (days.length === 0) throw new CalendarError('At least one working day is needed (BYDAY)');
  const set = new Set<Weekday>();
  for (const day of days) {
    if (!(WEEKDAYS as readonly string[]).includes(day) || set.has(day as Weekday)) {
      throw new CalendarError(`"${day}" is not a weekday code, or is repeated`);
    }
    set.add(day as Weekday);
  }
  return set;
}

/** The canonical rule for a set of working days, Monday first, as Fineract writes it. */
export function formatRecurrence(days: ReadonlySet<Weekday>): string {
  const order: Weekday[] = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
  return `FREQ=WEEKLY;INTERVAL=1;BYDAY=${order.filter((d) => days.has(d)).join(',')}`;
}

/** Enough steps for a year of consecutive non-working days either way; a calendar needing more never settles. */
const MAX_STEPS = 800;

/** The date a repayment due on `due` is moved to (FR-ORG-06). See the module comment for the rules. */
export function adjustDueDate(due: string, calendar: Calendar, options: AdjustOptions = {}): string {
  const applyHolidays = options.applyHolidays ?? true;
  const applyWorkingDays = options.applyWorkingDays ?? true;
  const policy = options.policy ?? calendar.workingDays.repaymentRescheduleType;
  const nextRepayment = (why: string): string => {
    if (!options.nextRepaymentDate) throw new CalendarError(`${why} moves the repayment to the next repayment date, which was not given`);
    toUtc(options.nextRepaymentDate);
    return options.nextRepaymentDate;
  };

  const visited = new Set<string>();
  let date = due;
  toUtc(date);
  for (let step = 0; step < MAX_STEPS; step++) {
    if (visited.has(date)) throw new CalendarError(`The calendar does not settle on a date for a repayment due ${due}`);
    visited.add(date);

    const holiday = applyHolidays ? holidayOn(date, calendar.holidays) : undefined;
    if (holiday) {
      if (holiday.reschedulingType === HOLIDAY_RESCHEDULING_TYPES.RESCHEDULE_TO_SPECIFIC_DATE) {
        if (!holiday.repaymentsRescheduledTo) throw new CalendarError(`The holiday from ${holiday.fromDate} has no reschedule date`);
        date = holiday.repaymentsRescheduledTo;
      } else {
        date = nextRepayment(`The holiday from ${holiday.fromDate}`);
      }
      continue;
    }

    if (applyWorkingDays && !isWorkingDay(date, calendar.workingDays)) {
      switch (policy) {
        case REPAYMENT_RESCHEDULE_TYPES.SAME_DAY:
          return date;
        case REPAYMENT_RESCHEDULE_TYPES.MOVE_TO_NEXT_WORKING_DAY:
          date = addDays(date, 1);
          continue;
        case REPAYMENT_RESCHEDULE_TYPES.MOVE_TO_PREVIOUS_WORKING_DAY:
          date = addDays(date, -1);
          continue;
        case REPAYMENT_RESCHEDULE_TYPES.MOVE_TO_NEXT_REPAYMENT_DAY:
          date = nextRepayment(`A non-working day (${date})`);
          continue;
        default:
          throw new CalendarError(`Unknown repayment reschedule type ${String(policy)}`);
      }
    }
    return date;
  }
  throw new CalendarError(`The calendar does not settle on a date for a repayment due ${due}`);
}
