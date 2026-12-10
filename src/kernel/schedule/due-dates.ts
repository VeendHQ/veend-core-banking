/**
 * Due dates (BR-SCH-02), as Fineract 1.9.0's `DefaultScheduledDateGenerator` produces them for an
 * individual loan without a meeting calendar.
 *
 * - The first due date is `repaymentsStartingFromDate`, or disbursement + one period
 *   (`LoanScheduleAssembler.deriveFirstRepaymentDate`). That date is also the seed: each later date is
 *   the previous unadjusted date + one period, aligned to the seed's day of month when that day is after
 *   the 28th (`CalendarUtils.adjustDate`). So a loan disbursed on Jan 31 2024 falls due Feb 29, Mar 29,
 *   Apr 29, ...: the seed is Feb 29.
 * - Each date is then moved off non-working days (the tenant's repayment reschedule type) and, when
 *   holidays apply, off holidays (to the holiday's reschedule date, or to the next repayment date).
 * - The next period is generated from the unadjusted date, except after a holiday that moved the
 *   repayment to the next repayment date: then from the moved date, as Fineract does.
 */

import {
  HOLIDAY_RESCHEDULING_TYPES,
  holidayOn,
  isWorkingDay,
  REPAYMENT_RESCHEDULE_TYPES,
  type Calendar,
  type RepaymentRescheduleType
} from '../organisation/contract.js';
import { adjustToSeedDay, isAfter, plus, plusDays, type Frequency } from './dates.js';

export class ScheduleDateError extends Error {
  readonly name = 'ScheduleDateError';
}

/** Enough steps for any sane calendar; one that needs more never settles. */
const MAX_STEPS = 800;

export interface AdjustedDate {
  /** The date the instalment falls due. */
  readonly scheduleDate: string;
  /** The date the next period is generated from. */
  readonly actualDate: string;
}

export class DueDates {
  readonly firstDueDate: string;
  private readonly seed: string;
  private readonly sevenDayWeek: boolean;

  constructor(
    private readonly frequency: Frequency,
    private readonly every: number,
    readonly disbursementDate: string,
    repaymentsStartingFromDate: string | undefined,
    private readonly calendar: Calendar | undefined,
    private readonly applyHolidays: boolean,
    private readonly policy: RepaymentRescheduleType | undefined
  ) {
    this.firstDueDate = repaymentsStartingFromDate ?? plus(disbursementDate, frequency, every);
    this.seed = this.firstDueDate;
    this.sevenDayWeek = !calendar || calendar.workingDays.days.size === 7;
  }

  /** The next unadjusted due date after `last` (`generateNextRepaymentDate`). */
  next(last: string, isFirst: boolean): string {
    if (isFirst) return this.firstDueDate;
    return adjustToSeedDay(plus(last, this.frequency, this.every), this.seed, this.frequency);
  }

  /** The unadjusted date one period before the first due date (`idealDisbursementDateBasedOnFirstRepaymentDate`). */
  idealDisbursementDate(): string {
    return plus(this.firstDueDate, this.frequency, -this.every);
  }

  /** The last due date of `n` repayments, adjusted (`getLastRepaymentDate`). */
  lastDueDate(n: number): string {
    let date = this.disbursementDate;
    for (let i = 1; i <= n; i++) date = this.next(date, i === 1);
    return this.adjust(date).scheduleDate;
  }

  private nonWorking(date: string): boolean {
    return !!this.calendar && !isWorkingDay(date, this.calendar.workingDays);
  }

  private holiday(date: string) {
    return this.applyHolidays && this.calendar ? holidayOn(date, this.calendar.holidays) : undefined;
  }

  /** Move `due` off non-working days and holidays (`adjustRepaymentDate`). */
  adjust(due: string): AdjustedDate {
    let scheduleDate = due;
    let actualDate = due;
    let nextDue = this.next(due, false);
    const policy = this.policy ?? this.calendar?.workingDays.repaymentRescheduleType ?? REPAYMENT_RESCHEDULE_TYPES.SAME_DAY;
    let steps = 0;
    const step = () => {
      if (++steps > MAX_STEPS) throw new ScheduleDateError(`The calendar does not settle on a due date for ${due}`);
    };

    for (;;) {
      if (!this.sevenDayWeek) {
        while (this.nonWorking(scheduleDate)) {
          step();
          if (policy === REPAYMENT_RESCHEDULE_TYPES.SAME_DAY) break;
          if (policy === REPAYMENT_RESCHEDULE_TYPES.MOVE_TO_NEXT_REPAYMENT_DAY) {
            while (this.nonWorking(nextDue) || isAfter(scheduleDate, nextDue)) {
              step();
              nextDue = this.next(nextDue, false);
            }
            scheduleDate = nextDue;
          } else {
            const direction = policy === REPAYMENT_RESCHEDULE_TYPES.MOVE_TO_PREVIOUS_WORKING_DAY ? -1 : 1;
            while (this.nonWorking(scheduleDate)) {
              step();
              scheduleDate = plusDays(scheduleDate, direction);
            }
          }
        }
      }

      for (let h = this.holiday(scheduleDate); h; h = this.holiday(scheduleDate)) {
        step();
        if (h.reschedulingType === HOLIDAY_RESCHEDULING_TYPES.RESCHEDULE_TO_NEXT_REPAYMENT_DATE) {
          let next = actualDate;
          while (!isAfter(next, scheduleDate)) {
            step();
            next = this.next(next, false);
          }
          scheduleDate = next;
          nextDue = next;
          actualDate = next;
        } else {
          if (!h.repaymentsRescheduledTo) throw new ScheduleDateError(`The holiday from ${h.fromDate} has no reschedule date`);
          scheduleDate = h.repaymentsRescheduledTo;
        }
      }

      const sameDayStop = policy === REPAYMENT_RESCHEDULE_TYPES.SAME_DAY;
      if (this.holiday(scheduleDate) || (!this.sevenDayWeek && !sameDayStop && this.nonWorking(scheduleDate))) {
        step();
        continue;
      }
      return { scheduleDate, actualDate };
    }
  }
}
