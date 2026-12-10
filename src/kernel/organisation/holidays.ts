/**
 * Holidays (Organisation FR-ORG-05; Fineract `m_holiday`, `m_holiday_office`).
 *
 * A holiday covers a date range in one or more offices and says where repayments falling in it go: to a
 * given date (reschedule type 2) or to the next repayment date (type 1). It starts pending and applies
 * once activated; it is deleted by status, as in Fineract.
 * - A pending holiday can change in full. An active one only changes name and description: its dates,
 *   offices and rescheduling already shape schedules. [A] Fineract's exact rule is unverified (D12).
 * - [R] Activation affects schedules made afterwards only; re-scheduling loans already disbursed is a
 *   later, explicit option (organisation §12).
 */

import { z } from 'zod';
import { defineCommand } from '../../platform/commands/define.js';
import { DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../platform/commands/errors.js';
import { uniqueViolation, type TxHandle } from '../../platform/tx/index.js';
import { HOLIDAY_RESCHEDULING_TYPES, type HolidayReschedulingType } from './calendar.js';
import { officeNotFound } from './offices.js';
import { changedFields, entityId, idOf, isoDate, text, withDateFormat } from './shared.js';

export const HOLIDAY_STATUSES = ['PENDING_FOR_ACTIVATION', 'ACTIVE', 'DELETED'] as const;
export type HolidayStatus = (typeof HOLIDAY_STATUSES)[number];

export interface Holiday {
  id: number;
  name: string;
  description?: string;
  fromDate: string;
  toDate: string;
  reschedulingType: HolidayReschedulingType;
  repaymentsRescheduledTo?: string;
  status: HolidayStatus;
  officeIds: number[];
}

interface HolidayRow {
  id: string;
  name: string;
  description: string | null;
  from_date: string;
  to_date: string;
  rescheduling_type: number;
  repayments_rescheduled_to: string | null;
  status: HolidayStatus;
  office_ids: string[] | null;
}

const SELECT_HOLIDAY = `
  SELECT h.id, h.name, h.description, h.from_date::text AS from_date, h.to_date::text AS to_date, h.rescheduling_type,
         h.repayments_rescheduled_to::text AS repayments_rescheduled_to, h.status,
         (SELECT array_agg(ho.office_id ORDER BY ho.office_id) FROM holiday_office ho WHERE ho.holiday_id = h.id) AS office_ids
    FROM holiday h`;

function holiday(row: HolidayRow): Holiday {
  return {
    id: idOf(row.id),
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    fromDate: row.from_date,
    toDate: row.to_date,
    reschedulingType: Number(row.rescheduling_type) as HolidayReschedulingType,
    ...(row.repayments_rescheduled_to ? { repaymentsRescheduledTo: row.repayments_rescheduled_to } : {}),
    status: row.status,
    officeIds: (row.office_ids ?? []).map(idOf)
  };
}

export interface HolidayQuery {
  officeId?: number;
  /** Holidays ending on or after this date. */
  fromDate?: string;
  /** Holidays starting on or before this date. */
  toDate?: string;
}

/** Holidays that are not deleted, by start date. */
export async function listHolidays(tx: TxHandle, query: HolidayQuery = {}): Promise<Holiday[]> {
  const rows = await tx.query<HolidayRow>(
    `${SELECT_HOLIDAY}
      WHERE h.status <> 'DELETED'
        AND ($1::bigint IS NULL OR EXISTS (SELECT 1 FROM holiday_office ho WHERE ho.holiday_id = h.id AND ho.office_id = $1))
        AND ($2::date IS NULL OR h.to_date >= $2)
        AND ($3::date IS NULL OR h.from_date <= $3)
      ORDER BY h.from_date, h.id`,
    [query.officeId ?? null, query.fromDate ?? null, query.toDate ?? null]
  );
  return rows.map(holiday);
}

export async function findHoliday(tx: TxHandle, id: number): Promise<Holiday | undefined> {
  const [row] = await tx.query<HolidayRow>(`${SELECT_HOLIDAY} WHERE h.id = $1`, [id]);
  return row ? holiday(row) : undefined;
}

export function holidayNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.holiday.id.invalid', `Holiday with identifier ${id} does not exist`, id);
}

export async function getHoliday(tx: TxHandle, id: number): Promise<Holiday> {
  const found = await findHoliday(tx, id);
  if (!found) throw holidayNotFound(id);
  return found;
}

/** Lock a holiday a command may act on: it must exist and not be deleted. */
async function lockHoliday(tx: TxHandle, id: number): Promise<Holiday> {
  const [row] = await tx.lockForUpdate<{ status: HolidayStatus }>('holiday', [id]);
  if (!row || row.status === 'DELETED') throw holidayNotFound(id);
  return getHoliday(tx, id);
}

interface HolidayShape {
  fromDate: string;
  toDate: string;
  reschedulingType: HolidayReschedulingType;
  repaymentsRescheduledTo: string | null;
}

/** The rules between fields, checked on the holiday as it will be. */
function checkShape(h: HolidayShape): void {
  if (h.fromDate > h.toDate) {
    // [A] Our code; Fineract's is unverified (D12).
    throw new DomainRuleError('error.msg.holiday.fromDate.after.toDate', 'The holiday must end on or after the day it starts.', h.fromDate, h.toDate);
  }
  if (h.reschedulingType === HOLIDAY_RESCHEDULING_TYPES.RESCHEDULE_TO_SPECIFIC_DATE) {
    if (!h.repaymentsRescheduledTo) {
      throw new DomainRuleError(
        'error.msg.holiday.repaymentsRescheduledTo.required',
        'Repayments must be rescheduled to a date when the rescheduling type is 2 (specific date).'
      );
    }
    if (h.repaymentsRescheduledTo >= h.fromDate && h.repaymentsRescheduledTo <= h.toDate) {
      throw new DomainRuleError(
        'error.msg.holiday.repaymentsRescheduledTo.within.holiday',
        'Repayments cannot be rescheduled to a date inside the holiday.',
        h.repaymentsRescheduledTo
      );
    }
  }
}

async function checkOffices(tx: TxHandle, officeIds: readonly number[]): Promise<void> {
  const found = new Set(
    (await tx.query<{ id: string }>('SELECT id FROM office WHERE id = ANY($1::bigint[])', [officeIds])).map((r) => idOf(r.id))
  );
  const missing = officeIds.find((id) => !found.has(id));
  if (missing !== undefined) throw officeNotFound(missing);
}

async function setOffices(tx: TxHandle, holidayId: number, officeIds: readonly number[]): Promise<void> {
  await tx.execute('DELETE FROM holiday_office WHERE holiday_id = $1', [holidayId]);
  await tx.execute('INSERT INTO holiday_office (holiday_id, office_id) SELECT $1, unnest($2::bigint[])', [holidayId, officeIds]);
}

function nameTaken(err: unknown, name: string | undefined): unknown {
  if (uniqueViolation(err) === 'holiday_name_unique') {
    return new DataIntegrityViolationError('error.msg.holiday.duplicate.name', `Holiday with name \`${name}\` already exists`, 'name', name);
  }
  return err;
}

const fields = {
  name: text(100),
  description: z.string().trim().max(100),
  reschedulingType: z.union([z.literal(1), z.literal(2)]),
  offices: z
    .array(z.object({ officeId: entityId }).strict())
    .min(1)
    .transform((offices) => [...new Set(offices.map((o) => o.officeId))].sort((a, b) => a - b))
};

export const createHoliday = defineCommand({
  type: 'CREATE_HOLIDAY',
  permission: 'CREATE_HOLIDAY',
  resource: 'holiday',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      name: fields.name,
      description: fields.description.optional(),
      fromDate: isoDate,
      toDate: isoDate,
      // [A] Defaults to 2 (specific date), Fineract's behaviour before the type existed.
      reschedulingType: fields.reschedulingType.optional(),
      repaymentsRescheduledTo: isoDate.optional(),
      offices: fields.offices
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    const reschedulingType = payload.reschedulingType ?? HOLIDAY_RESCHEDULING_TYPES.RESCHEDULE_TO_SPECIFIC_DATE;
    const shape: HolidayShape = {
      fromDate: payload.fromDate,
      toDate: payload.toDate,
      reschedulingType,
      repaymentsRescheduledTo: reschedulingType === HOLIDAY_RESCHEDULING_TYPES.RESCHEDULE_TO_SPECIFIC_DATE ? (payload.repaymentsRescheduledTo ?? null) : null
    };
    checkShape(shape);
    await checkOffices(tx, payload.offices);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO holiday (name, description, from_date, to_date, rescheduling_type, repayments_rescheduled_to)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [payload.name, payload.description || null, shape.fromDate, shape.toDate, shape.reschedulingType, shape.repaymentsRescheduledTo]
      );
      id = idOf(row.id);
    } catch (err) {
      throw nameTaken(err, payload.name);
    }
    await setOffices(tx, id, payload.offices);
    audit({ entity: 'holiday', entityId: id, after: await getHoliday(tx, id) });
    return { result: { resourceId: id }, entity: 'holiday', entityId: id };
  }
});

export const activateHoliday = defineCommand({
  type: 'ACTIVATE_HOLIDAY',
  permission: 'ACTIVATE_HOLIDAY',
  resource: 'holiday',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ holidayId: entityId }).strict(),
  async handle({ tx, payload, audit }) {
    const before = await lockHoliday(tx, payload.holidayId);
    if (before.status === 'ACTIVE') {
      // [A] Our code; Fineract's is unverified (D12).
      throw new DomainRuleError('error.msg.holiday.already.active', `Holiday with identifier ${before.id} is already active.`, before.id);
    }
    await tx.execute("UPDATE holiday SET status = 'ACTIVE' WHERE id = $1", [before.id]);
    audit({ entity: 'holiday', entityId: before.id, before: { status: before.status }, after: { status: 'ACTIVE' } });
    return { result: { resourceId: before.id }, entity: 'holiday', entityId: before.id };
  }
});

export const updateHoliday = defineCommand({
  type: 'UPDATE_HOLIDAY',
  permission: 'UPDATE_HOLIDAY',
  resource: 'holiday',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      holidayId: entityId,
      name: fields.name.optional(),
      description: fields.description.nullable().optional(),
      fromDate: isoDate.optional(),
      toDate: isoDate.optional(),
      reschedulingType: fields.reschedulingType.optional(),
      repaymentsRescheduledTo: isoDate.nullable().optional(),
      offices: fields.offices.optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    const { holidayId, offices, ...patch } = payload;
    const before = await lockHoliday(tx, holidayId);
    const current = {
      name: before.name,
      description: before.description ?? null,
      fromDate: before.fromDate,
      toDate: before.toDate,
      reschedulingType: before.reschedulingType as number,
      repaymentsRescheduledTo: before.repaymentsRescheduledTo ?? null
    };
    const changes: Record<string, unknown> = changedFields(current, { ...patch, ...(patch.description === '' ? { description: null } : {}) });
    const next = { ...current, ...changes } as typeof current;
    if (next.reschedulingType === HOLIDAY_RESCHEDULING_TYPES.RESCHEDULE_TO_NEXT_REPAYMENT_DATE && next.repaymentsRescheduledTo !== null) {
      next.repaymentsRescheduledTo = null;
      changes.repaymentsRescheduledTo = null;
    }
    const officesChanged = offices !== undefined && offices.join() !== before.officeIds.join();
    if (officesChanged) changes.offices = offices;

    const shaping = Object.keys(changes).filter((k) => k !== 'name' && k !== 'description');
    if (before.status === 'ACTIVE' && shaping.length > 0) {
      // [A] Our code; Fineract's is unverified (D12).
      throw new DomainRuleError(
        'error.msg.holiday.active.cannot.change',
        `Holiday with identifier ${holidayId} is active: only its name and description can change.`,
        holidayId,
        shaping.join(',')
      );
    }
    checkShape({ ...next, reschedulingType: next.reschedulingType as HolidayReschedulingType });
    if (officesChanged) await checkOffices(tx, offices);

    if (Object.keys(changes).length > 0) {
      try {
        await tx.execute(
          `UPDATE holiday SET name = $2, description = $3, from_date = $4, to_date = $5, rescheduling_type = $6,
                              repayments_rescheduled_to = $7
            WHERE id = $1`,
          [holidayId, next.name, next.description, next.fromDate, next.toDate, next.reschedulingType, next.repaymentsRescheduledTo]
        );
      } catch (err) {
        throw nameTaken(err, next.name);
      }
      if (officesChanged) await setOffices(tx, holidayId, offices);
      audit({ entity: 'holiday', entityId: holidayId, before, after: await getHoliday(tx, holidayId) });
    }
    return {
      result: { resourceId: holidayId, changes: withDateFormat(changes, ['fromDate', 'toDate', 'repaymentsRescheduledTo']) },
      entity: 'holiday',
      entityId: holidayId
    };
  }
});

export const deleteHoliday = defineCommand({
  type: 'DELETE_HOLIDAY',
  permission: 'DELETE_HOLIDAY',
  resource: 'holiday',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ holidayId: entityId }).strict(),
  async handle({ tx, payload, audit }) {
    const before = await lockHoliday(tx, payload.holidayId);
    await tx.execute("UPDATE holiday SET status = 'DELETED' WHERE id = $1", [before.id]);
    audit({ entity: 'holiday', entityId: before.id, before: { status: before.status }, after: { status: 'DELETED' } });
    return { result: { resourceId: before.id }, entity: 'holiday', entityId: before.id };
  }
});
