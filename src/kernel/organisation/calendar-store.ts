/**
 * Loads one office's calendar for `adjustDueDate` (./calendar.ts): the tenant's working days and the
 * office's active holidays. Runs on any transaction whose search path includes the kernel schema, so a
 * lending command (P2) can call it under its own role.
 * [A] Organisation §7 asks for a per-tenant cache; schedules are built a few at a time today, so the two
 * small queries run per call until profiling says otherwise.
 */

import type { TxHandle } from '../../platform/tx/index.js';
import type { Calendar, CalendarHoliday, HolidayReschedulingType } from './calendar.js';
import { readWorkingDays, workingDaysOf } from './working-days.js';

export async function loadCalendar(tx: TxHandle, officeId: number): Promise<Calendar> {
  const workingDays = workingDaysOf(await readWorkingDays(tx));
  const rows = await tx.query<{ from_date: string; to_date: string; rescheduling_type: number; repayments_rescheduled_to: string | null }>(
    `SELECT h.from_date::text AS from_date, h.to_date::text AS to_date, h.rescheduling_type,
            h.repayments_rescheduled_to::text AS repayments_rescheduled_to
       FROM holiday h JOIN holiday_office ho ON ho.holiday_id = h.id
      WHERE h.status = 'ACTIVE' AND ho.office_id = $1
      ORDER BY h.from_date`,
    [officeId]
  );
  const holidays: CalendarHoliday[] = rows.map((r) => ({
    fromDate: r.from_date,
    toDate: r.to_date,
    reschedulingType: Number(r.rescheduling_type) as HolidayReschedulingType,
    ...(r.repayments_rescheduled_to ? { repaymentsRescheduledTo: r.repayments_rescheduled_to } : {})
  }));
  return { workingDays, holidays };
}
