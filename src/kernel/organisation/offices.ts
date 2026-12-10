/**
 * Offices (Organisation FR-ORG-01, BR-ORG-02; Fineract `m_office`).
 *
 * CREATE_OFFICE and UPDATE_OFFICE run under the kernel role. The head office (id 1) is seeded by the
 * migration and is the only office without a parent. The hierarchy path is computed by a trigger
 * (db/migrations/capability/kernel/0002_organisation.sql); an office cannot move (change parent) once it
 * has child offices, staff or clients (the clients check is the trigger's, kernel migration 0003).
 */

import { z } from 'zod';
import { defineCommand } from '../../platform/commands/define.js';
import { DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../platform/commands/errors.js';
import { sqlStateOf, constraintOf, uniqueViolation, type TxHandle } from '../../platform/tx/index.js';
import { changedFields, entityId, idOf, isoDate, text, withDateFormat } from './shared.js';

export interface Office {
  id: number;
  name: string;
  externalId?: string;
  /** `YYYY-MM-DD`. */
  openingDate: string;
  hierarchy: string;
  parentId?: number;
  parentName?: string;
}

interface OfficeRow {
  id: string;
  name: string;
  external_id: string | null;
  opening_date: string;
  hierarchy: string;
  parent_id: string | null;
  parent_name: string | null;
}

const SELECT_OFFICE = `
  SELECT o.id, o.name, o.external_id, o.opening_date::text AS opening_date, o.hierarchy,
         o.parent_id, p.name AS parent_name
    FROM office o LEFT JOIN office p ON p.id = o.parent_id`;

function office(row: OfficeRow): Office {
  return {
    id: idOf(row.id),
    name: row.name,
    ...(row.external_id ? { externalId: row.external_id } : {}),
    openingDate: row.opening_date,
    hierarchy: row.hierarchy,
    ...(row.parent_id ? { parentId: idOf(row.parent_id), parentName: row.parent_name ?? undefined } : {})
  };
}

export const OFFICE_ORDER_BY = ['id', 'name', 'externalId', 'openingDate', 'hierarchy'] as const;
export type OfficeOrderBy = (typeof OFFICE_ORDER_BY)[number];

const ORDER_COLUMN: Record<OfficeOrderBy, string> = {
  id: 'o.id',
  name: 'o.name',
  externalId: 'o.external_id',
  openingDate: 'o.opening_date',
  hierarchy: 'o.hierarchy'
};

export interface OfficeQuery {
  /** Default `hierarchy`, as Fineract orders the office list. */
  orderBy?: OfficeOrderBy;
  sortOrder?: 'ASC' | 'DESC';
  /** Only this office and the offices below it (data scope). */
  underHierarchy?: string;
}

export async function listOffices(tx: TxHandle, query: OfficeQuery = {}): Promise<Office[]> {
  const column = ORDER_COLUMN[query.orderBy ?? 'hierarchy'];
  const direction = query.sortOrder === 'DESC' ? 'DESC' : 'ASC';
  const rows = await tx.query<OfficeRow>(
    `${SELECT_OFFICE} WHERE ($1::text IS NULL OR o.hierarchy LIKE $1 || '%') ORDER BY ${column} ${direction}, o.id ${direction}`,
    [query.underHierarchy ?? null]
  );
  return rows.map(office);
}

export async function findOffice(tx: TxHandle, id: number): Promise<Office | undefined> {
  const [row] = await tx.query<OfficeRow>(`${SELECT_OFFICE} WHERE o.id = $1`, [id]);
  return row ? office(row) : undefined;
}

export function officeNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.office.id.invalid', `Office with identifier ${id} does not exist`, id);
}

export async function getOffice(tx: TxHandle, id: number): Promise<Office> {
  const found = await findOffice(tx, id);
  if (!found) throw officeNotFound(id);
  return found;
}

/** Offices that may be `id`'s parent: every office except it and those below it (all offices for a new one). */
export async function allowedParents(tx: TxHandle, id?: number): Promise<Office[]> {
  const all = await listOffices(tx);
  if (id === undefined) return all;
  const self = all.find((o) => o.id === id);
  return self ? all.filter((o) => !o.hierarchy.startsWith(self.hierarchy)) : all;
}

/** Fineract's `nameDecorated`: four dots per level below the head office. */
export function decoratedName(o: Pick<Office, 'name' | 'hierarchy'>): string {
  const depth = Math.max(0, o.hierarchy.split('.').length - 2);
  return '....'.repeat(depth) + o.name;
}

/** Duplicate names and external ids as Fineract reports them (403 data integrity, with the parameter). */
function officeIntegrityError(err: unknown, input: { name?: string; externalId?: string | null }): unknown {
  switch (uniqueViolation(err)) {
    case 'office_name_unique':
      return new DataIntegrityViolationError('error.msg.office.duplicate.name', `Office with name \`${input.name}\` already exists`, 'name', input.name);
    case 'office_external_id_unique':
      return new DataIntegrityViolationError(
        'error.msg.office.duplicate.externalId',
        `Office with externalId \`${input.externalId}\` already exists`,
        'externalId',
        input.externalId
      );
    default:
      break;
  }
  if (sqlStateOf(err) === '23514' && constraintOf(err) === 'office_hierarchy_fixed') return hierarchyFixed();
  return err;
}

function hierarchyFixed(): DomainRuleError {
  // [A] Our code: Fineract recomputes the subtree instead; BR-ORG-02 keeps paths stable once used.
  return new DomainRuleError(
    'error.msg.office.hierarchy.cannot.change',
    'The office has child offices, staff or clients, so its parent cannot change.'
  );
}

const officeFields = {
  name: text(50),
  openingDate: isoDate,
  externalId: text(100)
};

export const createOffice = defineCommand({
  type: 'CREATE_OFFICE',
  permission: 'CREATE_OFFICE',
  resource: 'office',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      name: officeFields.name,
      parentId: entityId,
      openingDate: officeFields.openingDate,
      externalId: officeFields.externalId.optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    if (!(await findOffice(tx, payload.parentId))) throw officeNotFound(payload.parentId);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO office (parent_id, hierarchy, name, external_id, opening_date) VALUES ($1, '.', $2, $3, $4) RETURNING id`,
        [payload.parentId, payload.name, payload.externalId ?? null, payload.openingDate]
      );
      id = idOf(row.id);
    } catch (err) {
      throw officeIntegrityError(err, payload);
    }
    const created = await getOffice(tx, id);
    audit({ entity: 'office', entityId: id, after: created });
    return { result: { officeId: id, resourceId: id }, entity: 'office', entityId: id };
  }
});

export const updateOffice = defineCommand({
  type: 'UPDATE_OFFICE',
  permission: 'UPDATE_OFFICE',
  resource: 'office',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      officeId: entityId,
      name: officeFields.name.optional(),
      parentId: entityId.optional(),
      openingDate: officeFields.openingDate.optional(),
      externalId: officeFields.externalId.nullable().optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    const { officeId, ...patch } = payload;
    const locked = await tx.lockForUpdate<{ id: string }>('office', [officeId]);
    if (locked.length === 0) throw officeNotFound(officeId);
    const before = await getOffice(tx, officeId);

    const changes = changedFields(
      { name: before.name, parentId: before.parentId ?? null, openingDate: before.openingDate, externalId: before.externalId ?? null },
      patch
    );
    if ('parentId' in changes) {
      if (before.parentId === undefined) {
        // [A] Fineract RootOfficeParentCannotBeUpdated; code unverified against D12.
        throw new DomainRuleError('error.msg.office.cannot.update.parent.office.of.root.office', 'Root office parent cannot be updated', officeId);
      }
      if (changes.parentId === officeId) {
        throw new DomainRuleError('error.msg.office.parentId.cannot.be.itself', 'An office cannot be its own parent.', officeId);
      }
      if (!(await findOffice(tx, changes.parentId!))) throw officeNotFound(changes.parentId!);
      const [use] = await tx.query<{ used: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM office WHERE parent_id = $1) OR EXISTS (SELECT 1 FROM staff WHERE office_id = $1) AS used',
        [officeId]
      );
      if (use.used) throw hierarchyFixed();
    }

    if (Object.keys(changes).length > 0) {
      try {
        await tx.execute(
          `UPDATE office SET name = $2, parent_id = $3, opening_date = $4, external_id = $5 WHERE id = $1`,
          [
            officeId,
            changes.name ?? before.name,
            'parentId' in changes ? (changes.parentId ?? null) : (before.parentId ?? null),
            changes.openingDate ?? before.openingDate,
            'externalId' in changes ? (changes.externalId ?? null) : (before.externalId ?? null)
          ]
        );
      } catch (err) {
        throw officeIntegrityError(err, { name: changes.name, externalId: changes.externalId });
      }
      audit({ entity: 'office', entityId: officeId, before, after: await getOffice(tx, officeId) });
    }
    return {
      result: { officeId, resourceId: officeId, changes: withDateFormat(changes, ['openingDate']) },
      entity: 'office',
      entityId: officeId
    };
  }
});
