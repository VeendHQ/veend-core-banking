/**
 * Working days (Organisation FR-ORG-05; Fineract `m_working_days`): the tenant's working weekdays, as a
 * weekly recurrence rule, and what happens to a repayment due on a non-working day (BR-ORG-04).
 * One row, seeded with Fineract's default: every day works and repayments stay on their day.
 */

import { z } from 'zod';
import { defineCommand } from '../../platform/commands/define.js';
import type { TxHandle } from '../../platform/tx/index.js';
import { CalendarError, formatRecurrence, parseRecurrence, type RepaymentRescheduleType, type WorkingDays } from './calendar.js';
import { changedFields } from './shared.js';

export interface WorkingDaysSettings {
  recurrence: string;
  repaymentRescheduleType: RepaymentRescheduleType;
  extendTermForDailyRepayments: boolean;
  extendTermForRepaymentsOnHolidays: boolean;
}

interface Row {
  recurrence: string;
  repayment_reschedule_type: number;
  extend_term_daily_repayments: boolean;
  extend_term_holiday_repayments: boolean;
}

export async function readWorkingDays(tx: TxHandle): Promise<WorkingDaysSettings> {
  const [row] = await tx.query<Row>(
    'SELECT recurrence, repayment_reschedule_type, extend_term_daily_repayments, extend_term_holiday_repayments FROM working_days WHERE id = 1'
  );
  return {
    recurrence: row.recurrence,
    repaymentRescheduleType: Number(row.repayment_reschedule_type) as RepaymentRescheduleType,
    extendTermForDailyRepayments: row.extend_term_daily_repayments,
    extendTermForRepaymentsOnHolidays: row.extend_term_holiday_repayments
  };
}

/** The settings as the calendar uses them. */
export function workingDaysOf(settings: WorkingDaysSettings): WorkingDays {
  return {
    days: parseRecurrence(settings.recurrence),
    repaymentRescheduleType: settings.repaymentRescheduleType,
    extendTermForDailyRepayments: settings.extendTermForDailyRepayments,
    extendTermForRepaymentsOnHolidays: settings.extendTermForRepaymentsOnHolidays
  };
}

/** A recurrence rule that describes working days, written the canonical way. */
const recurrence = z
  .string()
  .trim()
  .min(1)
  .transform((rule, ctx) => {
    try {
      return formatRecurrence(parseRecurrence(rule));
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: err instanceof CalendarError ? err.message : 'Invalid recurrence rule' });
      return z.NEVER;
    }
  });

export const updateWorkingDays = defineCommand({
  type: 'UPDATE_WORKINGDAYS',
  permission: 'UPDATE_WORKINGDAYS',
  resource: 'workingdays',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      recurrence: recurrence.optional(),
      repaymentRescheduleType: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
      extendTermForDailyRepayments: z.boolean().optional(),
      extendTermForRepaymentsOnHolidays: z.boolean().optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    await tx.query('SELECT 1 FROM working_days WHERE id = 1 FOR UPDATE');
    const before = await readWorkingDays(tx);
    const changes = changedFields(before as unknown as Record<string, unknown>, payload);
    if (Object.keys(changes).length > 0) {
      const next = { ...before, ...changes } as WorkingDaysSettings;
      await tx.execute(
        `UPDATE working_days SET recurrence = $1, repayment_reschedule_type = $2, extend_term_daily_repayments = $3,
                                 extend_term_holiday_repayments = $4
          WHERE id = 1`,
        [next.recurrence, next.repaymentRescheduleType, next.extendTermForDailyRepayments, next.extendTermForRepaymentsOnHolidays]
      );
      audit({ entity: 'working_days', entityId: 1, before, after: next });
    }
    return { result: { resourceId: 1, changes }, entity: 'working_days', entityId: 1 };
  }
});
