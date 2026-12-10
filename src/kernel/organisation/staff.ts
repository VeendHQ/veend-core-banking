/**
 * Staff (Organisation FR-ORG-02; Fineract `m_staff`): loan officers and other staff, each in one office.
 * Staff are never deleted, only deactivated (`isActive: false`), as in Fineract.
 * [A] Whether staff are mastered here or stay in veend-tenant is open (organisation §14).
 */

import { z } from 'zod';
import { defineCommand } from '../../platform/commands/define.js';
import { DataIntegrityViolationError, EntityNotFoundError } from '../../platform/commands/errors.js';
import { uniqueViolation, type TxHandle } from '../../platform/tx/index.js';
import { findOffice, officeNotFound } from './offices.js';
import { changedFields, entityId, idOf, isoDate, text, withDateFormat } from './shared.js';

export interface Staff {
  id: number;
  firstname: string;
  lastname: string;
  displayName: string;
  officeId: number;
  officeName: string;
  isLoanOfficer: boolean;
  isActive: boolean;
  externalId?: string;
  mobileNo?: string;
  emailAddress?: string;
  /** `YYYY-MM-DD`. */
  joiningDate?: string;
}

interface StaffRow {
  id: string;
  firstname: string;
  lastname: string;
  display_name: string;
  office_id: string;
  office_name: string;
  is_loan_officer: boolean;
  active: boolean;
  external_id: string | null;
  mobile_no: string | null;
  email: string | null;
  joining_date: string | null;
}

const SELECT_STAFF = `
  SELECT s.id, s.firstname, s.lastname, s.display_name, s.office_id, o.name AS office_name, s.is_loan_officer,
         s.active, s.external_id, s.mobile_no, s.email, s.joining_date::text AS joining_date
    FROM staff s JOIN office o ON o.id = s.office_id`;

function staff(row: StaffRow): Staff {
  return {
    id: idOf(row.id),
    firstname: row.firstname,
    lastname: row.lastname,
    displayName: row.display_name,
    officeId: idOf(row.office_id),
    officeName: row.office_name,
    isLoanOfficer: row.is_loan_officer,
    isActive: row.active,
    ...(row.external_id ? { externalId: row.external_id } : {}),
    ...(row.mobile_no ? { mobileNo: row.mobile_no } : {}),
    ...(row.email ? { emailAddress: row.email } : {}),
    ...(row.joining_date ? { joiningDate: row.joining_date } : {})
  };
}

export type StaffStatus = 'active' | 'inactive' | 'all';

export interface StaffQuery {
  officeId?: number;
  /** With `officeId`: staff of that office and every office below it. */
  inOfficeHierarchy?: boolean;
  loanOfficersOnly?: boolean;
  /** Default `active`, as Fineract. */
  status?: StaffStatus;
}

export async function listStaff(tx: TxHandle, query: StaffQuery = {}): Promise<Staff[]> {
  const where: string[] = [];
  const bind: number[] = [];
  if (query.officeId !== undefined) {
    bind.push(query.officeId);
    where.push(
      query.inOfficeHierarchy
        ? `o.hierarchy LIKE (SELECT hierarchy FROM office WHERE id = $${bind.length}) || '%'`
        : `s.office_id = $${bind.length}`
    );
  }
  if (query.loanOfficersOnly) where.push('s.is_loan_officer');
  const status = query.status ?? 'active';
  if (status !== 'all') where.push(status === 'active' ? 's.active' : 'NOT s.active');
  const rows = await tx.query<StaffRow>(
    `${SELECT_STAFF}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY s.lastname, s.firstname, s.id`,
    bind
  );
  return rows.map(staff);
}

export async function findStaff(tx: TxHandle, id: number): Promise<Staff | undefined> {
  const [row] = await tx.query<StaffRow>(`${SELECT_STAFF} WHERE s.id = $1`, [id]);
  return row ? staff(row) : undefined;
}

export function staffNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.staff.id.invalid', `Staff with identifier ${id} does not exist`, id);
}

export async function getStaff(tx: TxHandle, id: number): Promise<Staff> {
  const found = await findStaff(tx, id);
  if (!found) throw staffNotFound(id);
  return found;
}

function staffIntegrityError(err: unknown, input: { firstname?: string; lastname?: string; externalId?: string | null }): unknown {
  switch (uniqueViolation(err)) {
    case 'staff_display_name_unique': {
      const displayName = `${input.lastname}, ${input.firstname}`;
      return new DataIntegrityViolationError(
        'error.msg.staff.duplicate.displayName',
        `A staff with the given display name '${displayName}' already exists`,
        'displayName',
        displayName
      );
    }
    case 'staff_external_id_unique':
      return new DataIntegrityViolationError(
        'error.msg.staff.duplicate.externalId',
        `A staff with the given external id '${input.externalId}' already exists`,
        'externalId',
        input.externalId
      );
    default:
      return err;
  }
}

const staffFields = {
  firstname: text(50),
  lastname: text(50),
  isLoanOfficer: z.boolean(),
  isActive: z.boolean(),
  mobileNo: z.string().trim().max(50),
  emailAddress: z.string().trim().email().max(100),
  joiningDate: isoDate,
  externalId: text(100)
};

export const createStaff = defineCommand({
  type: 'CREATE_STAFF',
  permission: 'CREATE_STAFF',
  resource: 'staff',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      officeId: entityId,
      firstname: staffFields.firstname,
      lastname: staffFields.lastname,
      isLoanOfficer: staffFields.isLoanOfficer.optional(),
      isActive: staffFields.isActive.optional(),
      mobileNo: staffFields.mobileNo.optional(),
      emailAddress: staffFields.emailAddress.optional(),
      joiningDate: staffFields.joiningDate.optional(),
      externalId: staffFields.externalId.optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    if (!(await findOffice(tx, payload.officeId))) throw officeNotFound(payload.officeId);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO staff (office_id, firstname, lastname, is_loan_officer, active, mobile_no, email, joining_date, external_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [
          payload.officeId,
          payload.firstname,
          payload.lastname,
          payload.isLoanOfficer ?? false,
          payload.isActive ?? true,
          payload.mobileNo || null,
          payload.emailAddress ?? null,
          payload.joiningDate ?? null,
          payload.externalId ?? null
        ]
      );
      id = idOf(row.id);
    } catch (err) {
      throw staffIntegrityError(err, payload);
    }
    audit({ entity: 'staff', entityId: id, after: await getStaff(tx, id) });
    return { result: { officeId: payload.officeId, resourceId: id }, entity: 'staff', entityId: id };
  }
});

export const updateStaff = defineCommand({
  type: 'UPDATE_STAFF',
  permission: 'UPDATE_STAFF',
  resource: 'staff',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      staffId: entityId,
      officeId: entityId.optional(),
      firstname: staffFields.firstname.optional(),
      lastname: staffFields.lastname.optional(),
      isLoanOfficer: staffFields.isLoanOfficer.optional(),
      isActive: staffFields.isActive.optional(),
      mobileNo: staffFields.mobileNo.nullable().optional(),
      emailAddress: staffFields.emailAddress.nullable().optional(),
      joiningDate: staffFields.joiningDate.nullable().optional(),
      externalId: staffFields.externalId.nullable().optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    const { staffId, ...patch } = payload;
    if ((await tx.lockForUpdate('staff', [staffId])).length === 0) throw staffNotFound(staffId);
    const before = await getStaff(tx, staffId);
    const current = {
      officeId: before.officeId,
      firstname: before.firstname,
      lastname: before.lastname,
      isLoanOfficer: before.isLoanOfficer,
      isActive: before.isActive,
      mobileNo: before.mobileNo ?? null,
      emailAddress: before.emailAddress ?? null,
      joiningDate: before.joiningDate ?? null,
      externalId: before.externalId ?? null
    };
    const changes = changedFields(current, { ...patch, ...(patch.mobileNo === '' ? { mobileNo: null } : {}) });
    if (changes.officeId !== undefined && !(await findOffice(tx, changes.officeId))) throw officeNotFound(changes.officeId);

    if (Object.keys(changes).length > 0) {
      const next = { ...current, ...changes };
      try {
        await tx.execute(
          `UPDATE staff SET office_id = $2, firstname = $3, lastname = $4, is_loan_officer = $5, active = $6,
                            mobile_no = $7, email = $8, joining_date = $9, external_id = $10
            WHERE id = $1`,
          [
            staffId,
            next.officeId,
            next.firstname,
            next.lastname,
            next.isLoanOfficer,
            next.isActive,
            next.mobileNo,
            next.emailAddress,
            next.joiningDate,
            next.externalId
          ]
        );
      } catch (err) {
        throw staffIntegrityError(err, next);
      }
      audit({ entity: 'staff', entityId: staffId, before, after: await getStaff(tx, staffId) });
    }
    return {
      result: { officeId: changes.officeId ?? before.officeId, resourceId: staffId, changes: withDateFormat(changes, ['joiningDate']) },
      entity: 'staff',
      entityId: staffId
    };
  }
});
