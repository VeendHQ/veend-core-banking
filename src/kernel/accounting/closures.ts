/**
 * Accounting closures (05-modules/accounting.md FR-ACC-06, BR-ACC-07; Fineract `acc_gl_closure`,
 * GLClosureWritePlatformServiceJpaRepositoryImpl).
 *
 * - A closure closes an office's books up to and including `closingDate`: nothing is posted on or before
 *   it (PostingService and the database, capability/kernel/0006).
 * - Not in the future (business date), and not before the office's latest closure
 *   (`error.msg.glclosure.invalid.accounting.closed`). A second closure on the same date is a duplicate.
 * - Only `comments` can be updated. Only the office's latest closure can be deleted
 *   (`error.msg.glclosure.invalid.delete`); deleting reopens the period. A deleted closure is kept,
 *   flagged, as Fineract's `is_deleted` does, and reads leave it out.
 * - Closures of a parent office do not close its branches, as in Fineract.
 */

import { z } from 'zod';
import { defineCommand } from '../../platform/commands/define.js';
import { DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../platform/commands/errors.js';
import type { Principal } from '../../platform/iam/principal.js';
import { checkViolation, uniqueViolation, type TxHandle } from '../../platform/tx/index.js';
import { findOffice, officeNotFound } from '../organisation/contract.js';
import { entityId, idOf, isoDate } from './shared.js';

const RESOURCE = 'GLClosure';

export interface GlClosure {
  id: number;
  officeId: number;
  officeName: string;
  closingDate: string;
  deleted: boolean;
  comments?: string;
  createdDate: string;
  lastUpdatedDate: string;
  createdBy: string;
  lastUpdatedBy: string;
}

interface GlClosureRow {
  id: string;
  office_id: string;
  office_name: string;
  closing_date: string;
  deleted: boolean;
  comments: string | null;
  created_date: string;
  updated_date: string;
  created_by: string;
  updated_by: string;
}

const SELECT_CLOSURE = `
  SELECT c.id, c.office_id, o.name AS office_name, to_char(c.closing_date, 'YYYY-MM-DD') AS closing_date, c.deleted, c.comments,
         to_char(c.created_at, 'YYYY-MM-DD') AS created_date, to_char(c.updated_at, 'YYYY-MM-DD') AS updated_date, c.created_by, c.updated_by
    FROM gl_closure c JOIN office o ON o.id = c.office_id`;

function closure(row: GlClosureRow): GlClosure {
  return {
    id: idOf(row.id),
    officeId: idOf(row.office_id),
    officeName: row.office_name,
    closingDate: row.closing_date,
    deleted: row.deleted,
    ...(row.comments !== null ? { comments: row.comments } : {}),
    createdDate: row.created_date,
    lastUpdatedDate: row.updated_date,
    createdBy: row.created_by,
    lastUpdatedBy: row.updated_by
  };
}

/** Closures in force, latest first (Fineract orders by closing date, descending). */
export async function listClosures(tx: TxHandle, officeId?: number): Promise<GlClosure[]> {
  const rows = await tx.query<GlClosureRow>(
    `${SELECT_CLOSURE} WHERE NOT c.deleted ${officeId !== undefined ? 'AND c.office_id = $1' : ''} ORDER BY c.closing_date DESC, c.id DESC`,
    officeId !== undefined ? [officeId] : []
  );
  return rows.map(closure);
}

export async function findClosure(tx: TxHandle, id: number): Promise<GlClosure | undefined> {
  const [row] = await tx.query<GlClosureRow>(`${SELECT_CLOSURE} WHERE c.id = $1 AND NOT c.deleted`, [id]);
  return row ? closure(row) : undefined;
}

export const closureNotFound = (id: number | string) =>
  new EntityNotFoundError('error.msg.glclosure.id.invalid', `Accounting Closure with identifier ${id} does not exist`, id);

const actorOf = (p: Principal): string => p.username ?? `${p.actorType}:${p.actorId}`;

const comments = z.string().max(500);

export const createClosure = defineCommand({
  type: 'CREATE_GLCLOSURE',
  permission: 'CREATE_GLCLOSURE',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ officeId: entityId, closingDate: isoDate, comments: comments.nullable().optional() }).strict(),
  async handle({ tx, payload, principal, businessDate, commandId, audit }) {
    const office = await findOffice(tx, payload.officeId);
    if (!office) throw officeNotFound(payload.officeId);
    if (payload.closingDate > businessDate) {
      throw new DomainRuleError(
        'error.msg.glclosure.invalid.future.date',
        `Accounting closure cannot be made for a future date: ${payload.closingDate}`,
        payload.closingDate
      );
    }
    // Serialise closures of one office, so the "not before the latest" check holds under concurrency.
    await tx.query('SELECT id FROM office WHERE id = $1 FOR UPDATE', [office.id]);
    const [latest] = await tx.query<{ closing_date: string | null }>(
      "SELECT to_char(max(closing_date), 'YYYY-MM-DD') AS closing_date FROM gl_closure WHERE office_id = $1 AND NOT deleted",
      [office.id]
    );
    if (latest?.closing_date && latest.closing_date > payload.closingDate) {
      throw new DomainRuleError(
        'error.msg.glclosure.invalid.accounting.closed',
        `Accounting closure cannot be made before the office's latest closure: ${latest.closing_date}`,
        latest.closing_date
      );
    }
    const actor = actorOf(principal);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO gl_closure (office_id, closing_date, comments, command_id, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $5) RETURNING id`,
        [office.id, payload.closingDate, payload.comments ?? null, commandId, actor]
      );
      id = idOf(row!.id);
    } catch (err) {
      if (uniqueViolation(err) === 'gl_closure_office_closing_date') {
        // [A] Fineract's GLClosureDuplicateException code is unconfirmed until D12.
        throw new DataIntegrityViolationError(
          'error.msg.glclosure.glcode.duplicate',
          `An accounting closure for office ${office.id} on ${payload.closingDate} already exists`,
          'closingDate',
          office.id,
          payload.closingDate
        );
      }
      throw err;
    }
    audit({ entity: 'gl_closure', entityId: id, after: { officeId: office.id, closingDate: payload.closingDate, comments: payload.comments ?? null } });
    return { result: { resourceId: id, officeId: office.id }, entity: 'gl_closure', entityId: id };
  }
});

export const updateClosure = defineCommand({
  type: 'UPDATE_GLCLOSURE',
  permission: 'UPDATE_GLCLOSURE',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ glClosureId: entityId, comments: comments.nullable().optional() }).strict(),
  async handle({ tx, payload, principal, audit }) {
    const [locked] = await tx.query('SELECT id FROM gl_closure WHERE id = $1 AND NOT deleted FOR UPDATE', [payload.glClosureId]);
    if (!locked) throw closureNotFound(payload.glClosureId);
    const before = (await findClosure(tx, payload.glClosureId))!;
    const next = payload.comments === undefined ? before.comments ?? null : payload.comments;
    const changes: Record<string, unknown> = {};
    if ((before.comments ?? null) !== next) {
      await tx.execute('UPDATE gl_closure SET comments = $2, updated_by = $3, updated_at = now() WHERE id = $1', [before.id, next, actorOf(principal)]);
      changes.comments = next;
      audit({ entity: 'gl_closure', entityId: before.id, before: { comments: before.comments ?? null }, after: { comments: next } });
    }
    return { result: { resourceId: before.id, officeId: before.officeId, changes }, entity: 'gl_closure', entityId: before.id };
  }
});

export const deleteClosure = defineCommand({
  type: 'DELETE_GLCLOSURE',
  permission: 'DELETE_GLCLOSURE',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ glClosureId: entityId }).strict(),
  async handle({ tx, payload, principal, audit }) {
    const [locked] = await tx.query<{ office_id: string }>('SELECT office_id FROM gl_closure WHERE id = $1 AND NOT deleted', [payload.glClosureId]);
    if (!locked) throw closureNotFound(payload.glClosureId);
    await tx.query('SELECT id FROM office WHERE id = $1 FOR UPDATE', [locked.office_id]);
    const before = await findClosure(tx, payload.glClosureId);
    if (!before) throw closureNotFound(payload.glClosureId);
    const [latest] = await tx.query<{ id: string }>(
      'SELECT id FROM gl_closure WHERE office_id = $1 AND NOT deleted ORDER BY closing_date DESC LIMIT 1',
      [before.officeId]
    );
    if (idOf(latest!.id) !== before.id) {
      throw new DomainRuleError(
        'error.msg.glclosure.invalid.delete',
        `The latest closure for office with Id ${before.officeId} and name ${before.officeName} is not the one being deleted`,
        before.officeId
      );
    }
    try {
      await tx.execute('UPDATE gl_closure SET deleted = true, updated_by = $2, updated_at = now() WHERE id = $1', [before.id, actorOf(principal)]);
    } catch (err) {
      if (checkViolation(err) === 'gl_closure_delete_latest') {
        throw new DomainRuleError('error.msg.glclosure.invalid.delete', `Only the office's latest closure can be deleted`, before.officeId);
      }
      throw err;
    }
    audit({ entity: 'gl_closure', entityId: before.id, before: { officeId: before.officeId, closingDate: before.closingDate, deleted: false }, after: { deleted: true } });
    return { result: { resourceId: before.id, officeId: before.officeId }, entity: 'gl_closure', entityId: before.id };
  }
});

export const CLOSURE_COMMANDS = [createClosure, updateClosure, deleteClosure];
