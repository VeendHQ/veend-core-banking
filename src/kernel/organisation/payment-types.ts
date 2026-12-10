/**
 * Payment types (Organisation FR-ORG-04, BR-ORG-03; Fineract `m_payment_type`): the rails money arrives
 * and leaves by. Each will map to one clearing GL account (P3), so a repayment by REMITA debits the
 * REMITA clearing account.
 *
 * - Ids are stable per tenant: the migration seeds the rails in a fixed order (veend-tenant sends
 *   paymentTypeId 1).
 * - `codeName` is the rail code (`REMITA`). A tenant-made type without one gets a code from its name.
 * - The seeded rails are system-defined: their code is fixed and they cannot be deleted, only made
 *   inactive. Others can be deleted until a transaction uses them; after that, deactivate instead
 *   (organisation §12).
 * - [A] `clearingGlAccountId` is not taken yet: it needs the chart of accounts (P3) to check that the
 *   account is an active ASSET account (BR-ORG-03). Changing it then affects future postings only.
 * Maker-checker is recommended on UPDATE_PAYMENTTYPE (it changes GL routing); the tenant enables it.
 */

import { z } from 'zod';
import { defineCommand } from '../../platform/commands/define.js';
import { DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../platform/commands/errors.js';
import { foreignKeyViolation, uniqueViolation, type TxHandle } from '../../platform/tx/index.js';
import { changedFields, entityId, idOf, text } from './shared.js';

export interface PaymentType {
  id: number;
  name: string;
  description?: string;
  isCashPayment: boolean;
  position: number;
  codeName: string;
  isSystemDefined: boolean;
  isActive: boolean;
  clearingGlAccountId?: number;
}

interface PaymentTypeRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  is_cash: boolean;
  position: number;
  clearing_gl_account_id: string | null;
  active: boolean;
  is_system_defined: boolean;
}

const SELECT_PAYMENT_TYPE = `
  SELECT id, code, name, description, is_cash, position, clearing_gl_account_id, active, is_system_defined FROM payment_type`;

function paymentType(row: PaymentTypeRow): PaymentType {
  return {
    id: idOf(row.id),
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    isCashPayment: row.is_cash,
    position: Number(row.position),
    codeName: row.code,
    isSystemDefined: row.is_system_defined,
    isActive: row.active,
    ...(row.clearing_gl_account_id ? { clearingGlAccountId: idOf(row.clearing_gl_account_id) } : {})
  };
}

/** Every payment type, in Fineract's order (position, then id). */
export async function listPaymentTypes(tx: TxHandle): Promise<PaymentType[]> {
  return (await tx.query<PaymentTypeRow>(`${SELECT_PAYMENT_TYPE} ORDER BY position, id`)).map(paymentType);
}

export async function findPaymentType(tx: TxHandle, id: number): Promise<PaymentType | undefined> {
  const [row] = await tx.query<PaymentTypeRow>(`${SELECT_PAYMENT_TYPE} WHERE id = $1`, [id]);
  return row ? paymentType(row) : undefined;
}

/**
 * `PaymentTypeResolver.byCode` (organisation §7): the active payment type with this rail code, for the
 * transaction modules. Inactive types are not returned: money may not arrive by a retired rail.
 */
export async function paymentTypeByCode(tx: TxHandle, code: string): Promise<PaymentType | undefined> {
  const [row] = await tx.query<PaymentTypeRow>(`${SELECT_PAYMENT_TYPE} WHERE code = $1 AND active`, [code.toUpperCase()]);
  return row ? paymentType(row) : undefined;
}

export function paymentTypeNotFound(id: number | string): EntityNotFoundError {
  // [A] Fineract PaymentTypeNotFoundException; code unverified against D12.
  return new EntityNotFoundError('error.msg.paymenttype.id.invalid', `Payment Type with identifier ${id} does not exist`, id);
}

export async function getPaymentType(tx: TxHandle, id: number): Promise<PaymentType> {
  const found = await findPaymentType(tx, id);
  if (!found) throw paymentTypeNotFound(id);
  return found;
}

const CODE = /^[A-Z][A-Z0-9_]{0,49}$/;

/** A rail code from a name: `Bank Transfer` → `BANK_TRANSFER`. */
export function codeFromName(name: string): string {
  const code = name
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  const lettered = /^[A-Z]/.test(code) ? code : `PT_${code}`;
  return lettered.slice(0, 50).replace(/_+$/, '');
}

function paymentTypeIntegrityError(err: unknown, input: { name?: string; codeName?: string }): unknown {
  switch (uniqueViolation(err)) {
    case 'payment_type_name_unique':
      return new DataIntegrityViolationError('error.msg.paymenttype.duplicate.name', `Payment type with name \`${input.name}\` already exists`, 'name', input.name);
    case 'payment_type_code_unique':
      return new DataIntegrityViolationError(
        'error.msg.paymenttype.duplicate.codeName',
        `Payment type with code \`${input.codeName}\` already exists`,
        'codeName',
        input.codeName
      );
    default:
      return err;
  }
}

const fields = {
  name: text(100),
  description: z.string().trim().max(500),
  isCashPayment: z.boolean(),
  position: z.number().int().min(0),
  codeName: z.string().trim().toUpperCase().regex(CODE, { message: 'A code is capital letters, digits and underscores, starting with a letter' }),
  isActive: z.boolean()
};

export const createPaymentType = defineCommand({
  type: 'CREATE_PAYMENTTYPE',
  permission: 'CREATE_PAYMENTTYPE',
  resource: 'paymenttype',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      name: fields.name,
      description: fields.description.optional(),
      isCashPayment: fields.isCashPayment.optional(),
      position: fields.position.optional(),
      codeName: fields.codeName.optional(),
      isActive: fields.isActive.optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    const codeName = payload.codeName ?? codeFromName(payload.name);
    if (!CODE.test(codeName)) {
      throw new DomainRuleError('error.msg.paymenttype.codeName.cannot.be.derived', 'No code can be made from this name; send `codeName`.', payload.name);
    }
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO payment_type (code, name, description, is_cash, position, active)
         VALUES ($1, $2, $3, $4, coalesce($5, (SELECT coalesce(max(position), 0) + 1 FROM payment_type)), $6) RETURNING id`,
        [codeName, payload.name, payload.description || null, payload.isCashPayment ?? false, payload.position ?? null, payload.isActive ?? true]
      );
      id = idOf(row.id);
    } catch (err) {
      throw paymentTypeIntegrityError(err, { name: payload.name, codeName });
    }
    audit({ entity: 'payment_type', entityId: id, after: await getPaymentType(tx, id) });
    return { result: { resourceId: id }, entity: 'payment_type', entityId: id };
  }
});

export const updatePaymentType = defineCommand({
  type: 'UPDATE_PAYMENTTYPE',
  permission: 'UPDATE_PAYMENTTYPE',
  resource: 'paymenttype',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      paymentTypeId: entityId,
      name: fields.name.optional(),
      description: fields.description.nullable().optional(),
      isCashPayment: fields.isCashPayment.optional(),
      position: fields.position.optional(),
      codeName: fields.codeName.optional(),
      isActive: fields.isActive.optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    const { paymentTypeId, ...patch } = payload;
    if ((await tx.lockForUpdate('payment_type', [paymentTypeId])).length === 0) throw paymentTypeNotFound(paymentTypeId);
    const before = await getPaymentType(tx, paymentTypeId);
    const current = {
      name: before.name,
      description: before.description ?? null,
      isCashPayment: before.isCashPayment,
      position: before.position,
      codeName: before.codeName,
      isActive: before.isActive
    };
    const changes = changedFields(current, { ...patch, ...(patch.description === '' ? { description: null } : {}) });
    if (changes.codeName !== undefined && before.isSystemDefined) {
      throw new DomainRuleError(
        'error.msg.paymenttype.system.defined.code.cannot.change',
        `Payment type ${before.codeName} is system-defined; its code cannot change.`,
        paymentTypeId
      );
    }
    if (Object.keys(changes).length > 0) {
      const next = { ...current, ...changes };
      try {
        await tx.execute(
          'UPDATE payment_type SET name = $2, description = $3, is_cash = $4, position = $5, code = $6, active = $7 WHERE id = $1',
          [paymentTypeId, next.name, next.description, next.isCashPayment, next.position, next.codeName, next.isActive]
        );
      } catch (err) {
        throw paymentTypeIntegrityError(err, next);
      }
      audit({ entity: 'payment_type', entityId: paymentTypeId, before, after: await getPaymentType(tx, paymentTypeId) });
    }
    return { result: { resourceId: paymentTypeId, changes }, entity: 'payment_type', entityId: paymentTypeId };
  }
});

export const deletePaymentType = defineCommand({
  type: 'DELETE_PAYMENTTYPE',
  permission: 'DELETE_PAYMENTTYPE',
  resource: 'paymenttype',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ paymentTypeId: entityId }).strict(),
  async handle({ tx, payload, audit }) {
    const { paymentTypeId } = payload;
    if ((await tx.lockForUpdate('payment_type', [paymentTypeId])).length === 0) throw paymentTypeNotFound(paymentTypeId);
    const before = await getPaymentType(tx, paymentTypeId);
    if (before.isSystemDefined) {
      throw new DomainRuleError(
        'error.msg.paymenttype.system.defined.cannot.be.deleted',
        `Payment type ${before.codeName} is system-defined and cannot be deleted; deactivate it instead.`,
        paymentTypeId
      );
    }
    try {
      await tx.execute('DELETE FROM payment_type WHERE id = $1', [paymentTypeId]);
    } catch (err) {
      if (foreignKeyViolation(err) !== undefined) {
        throw new DomainRuleError(
          'error.msg.paymenttype.in.use',
          `Payment type ${before.codeName} is used by transactions and cannot be deleted; deactivate it instead.`,
          paymentTypeId
        );
      }
      throw err;
    }
    audit({ entity: 'payment_type', entityId: paymentTypeId, before });
    return { result: { resourceId: paymentTypeId }, entity: 'payment_type', entityId: paymentTypeId };
  }
});
