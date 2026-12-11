/**
 * The chart of accounts (05-modules/accounting.md FR-ACC-01, BR-ACC-02, BR-ACC-06; Fineract
 * `acc_gl_account`, GLAccountWritePlatformServiceJpaRepositoryImpl).
 *
 * - Type 1 ASSET, 2 LIABILITY, 3 EQUITY, 4 INCOME, 5 EXPENSE; usage 1 DETAIL, 2 HEADER. Header accounts
 *   group; only enabled detail accounts take entries and product mappings.
 * - The tree is kept sound by the database (capability/kernel/0005): a parent is a header account of the
 *   same type, no account moves under its own descendant, and a header with children stays a header.
 *   These commands check the same rules first, to answer with Fineract-style codes.
 * - Capabilities that point at GL accounts (loan product mappings, ...) register a `GlAccountUser`. While
 *   one uses an account it cannot be disabled, deleted, or change type or usage (BR-ACC-06; Fineract
 *   refuses only the disabling, with `error.msg.glaccount.attached.to.product`).
 * - An account with journal lines cannot be deleted, nor change usage or type (Fineract's "transactions
 *   logged" codes); one with a non-zero balance cannot be disabled (BR-ACC-06).
 * - `tagId` is a code value in Fineract. Codes are not built yet, so every tag id is unknown (404).
 */

import { z } from 'zod';
import { defineCommand } from '../../platform/commands/define.js';
import { DomainRuleError, EntityNotFoundError } from '../../platform/commands/errors.js';
import { checkViolation, foreignKeyViolation, uniqueViolation, withCapability, type TxHandle } from '../../platform/tx/index.js';
import type { Capability } from '../../platform/tenancy/capabilities.js';
import { hasBalance, hasEntries } from './ledger.js';
import { changedFields, entityId, idOf, text } from './shared.js';

export const GL_ACCOUNT_TYPES = { ASSET: 1, LIABILITY: 2, EQUITY: 3, INCOME: 4, EXPENSE: 5 } as const;
export type GlAccountTypeName = keyof typeof GL_ACCOUNT_TYPES;
export type GlAccountType = (typeof GL_ACCOUNT_TYPES)[GlAccountTypeName];
export const GL_ACCOUNT_USAGES = { DETAIL: 1, HEADER: 2 } as const;
export type GlAccountUsageName = keyof typeof GL_ACCOUNT_USAGES;
export type GlAccountUsage = (typeof GL_ACCOUNT_USAGES)[GlAccountUsageName];

export const typeName = (type: GlAccountType): GlAccountTypeName =>
  (Object.keys(GL_ACCOUNT_TYPES) as GlAccountTypeName[]).find((k) => GL_ACCOUNT_TYPES[k] === type)!;
export const usageName = (usage: GlAccountUsage): GlAccountUsageName => (usage === 1 ? 'DETAIL' : 'HEADER');

export interface GlAccount {
  id: number;
  parentId?: number;
  /** Fineract's path: '.' for a root, then the parent's path, the id and a dot. */
  hierarchy: string;
  glCode: string;
  name: string;
  type: GlAccountType;
  usage: GlAccountUsage;
  manualEntriesAllowed: boolean;
  disabled: boolean;
  tagId?: number;
  description?: string;
}

interface GlAccountRow {
  id: string;
  parent_id: string | null;
  hierarchy: string;
  gl_code: string;
  name: string;
  type: number;
  usage: number;
  manual_entries_allowed: boolean;
  disabled: boolean;
  tag_id: string | null;
  description: string | null;
}

const SELECT_GL_ACCOUNT = `
  SELECT id, parent_id, hierarchy, gl_code, name, type, usage, manual_entries_allowed, disabled, tag_id, description FROM gl_account`;

function glAccount(row: GlAccountRow): GlAccount {
  return {
    id: idOf(row.id),
    ...(row.parent_id ? { parentId: idOf(row.parent_id) } : {}),
    hierarchy: row.hierarchy,
    glCode: row.gl_code,
    name: row.name,
    type: Number(row.type) as GlAccountType,
    usage: Number(row.usage) as GlAccountUsage,
    manualEntriesAllowed: row.manual_entries_allowed,
    disabled: row.disabled,
    ...(row.tag_id ? { tagId: idOf(row.tag_id) } : {}),
    ...(row.description ? { description: row.description } : {})
  };
}

/** Fineract's `nameDecorated`: four dots per level below the top, then the name. */
export function decoratedName(account: Pick<GlAccount, 'hierarchy' | 'name'>): string {
  const depth = Math.max(0, account.hierarchy.split('.').length - 2);
  return '.'.repeat(depth * 4) + account.name;
}

export interface GlAccountQuery {
  type?: GlAccountType;
  usage?: GlAccountUsage;
  /** Part of the name or GL code, any case. */
  search?: string;
  manualEntriesAllowed?: boolean;
  disabled?: boolean;
}

/** The accounts matching `query`, by GL code (Fineract's order). */
export async function listGlAccounts(tx: TxHandle, query: GlAccountQuery = {}): Promise<GlAccount[]> {
  const where: string[] = [];
  const params: Array<string | number | boolean> = [];
  const add = (sql: string, value: string | number | boolean) => {
    params.push(value);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (query.type !== undefined) add('type = ?', query.type);
  if (query.usage !== undefined) add('usage = ?', query.usage);
  if (query.manualEntriesAllowed !== undefined) add('manual_entries_allowed = ?', query.manualEntriesAllowed);
  if (query.disabled !== undefined) add('disabled = ?', query.disabled);
  if (query.search) {
    params.push(`%${query.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`(name ILIKE $${params.length} OR gl_code ILIKE $${params.length})`);
  }
  const sql = `${SELECT_GL_ACCOUNT}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY gl_code, id`;
  return (await tx.query<GlAccountRow>(sql, params)).map(glAccount);
}

export async function findGlAccount(tx: TxHandle, id: number): Promise<GlAccount | undefined> {
  const [row] = await tx.query<GlAccountRow>(`${SELECT_GL_ACCOUNT} WHERE id = $1`, [id]);
  return row ? glAccount(row) : undefined;
}

/** The accounts with these ids (missing ids are left out), for checks over many mappings at once. */
export async function findGlAccounts(tx: TxHandle, ids: readonly number[]): Promise<Map<number, GlAccount>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.query<GlAccountRow>(`${SELECT_GL_ACCOUNT} WHERE id = ANY($1::bigint[])`, [[...new Set(ids)]]);
  return new Map(rows.map(glAccount).map((a) => [a.id, a]));
}

export function glAccountNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.glaccount.id.invalid', `General Ledger account with identifier ${id} does not exist `, id);
}

export async function getGlAccount(tx: TxHandle, id: number): Promise<GlAccount> {
  const found = await findGlAccount(tx, id);
  if (!found) throw glAccountNotFound(id);
  return found;
}

// ------------------------------------------------------------------------------------------- users

/**
 * Something outside the chart that points at GL accounts, such as lending's product mappings. `uses`
 * runs under `capability`'s role, inside the GL command's transaction.
 */
export interface GlAccountUser {
  /** What uses the account, for the refusal message: `loan product`. */
  name: string;
  capability: Capability;
  uses(tx: TxHandle, glAccountId: number): Promise<boolean>;
}

const users: GlAccountUser[] = [];

/** Register a user of GL accounts (once per name; a capability does it when its module loads). */
export function registerGlAccountUser(user: GlAccountUser): void {
  if (!users.some((u) => u.name === user.name)) users.push(user);
}

/** The first thing using the account, or undefined. Payment types' clearing accounts are the kernel's own. */
async function usedBy(tx: TxHandle, id: number): Promise<string | undefined> {
  const [clearing] = await tx.query('SELECT 1 FROM payment_type WHERE clearing_gl_account_id = $1 LIMIT 1', [id]);
  if (clearing) return 'payment type';
  for (const user of users) {
    if (await withCapability(user.capability, (scoped) => user.uses(scoped, id))) return user.name;
  }
  return undefined;
}

function attached(id: number, user: string, action: string): DomainRuleError {
  // Fineract GLAccountDisableException (for disabling); the other actions reuse its code [A].
  return new DomainRuleError('error.msg.glaccount.attached.to.product', `General Ledger Account ${id} is used by a ${user}; it cannot ${action}.`, id, user);
}

// ------------------------------------------------------------------------------------------- checks

const RESOURCE = 'GLAccount';

const inRange = (param: string, min: number, max: number) =>
  z
    .number()
    .int()
    .superRefine((value, ctx) => {
      if (value < min || value > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `The parameter \`${param}\` must be between ${min} and ${max}.`,
          params: { fineractCode: `validation.msg.${RESOURCE}.${param}.is.not.within.expected.range` }
        });
      }
    });

const fields = {
  name: text(200),
  glCode: text(45),
  parentId: entityId,
  type: inRange('type', 1, 5),
  usage: inRange('usage', 1, 2),
  manualEntriesAllowed: z.boolean(),
  disabled: z.boolean(),
  description: z.string().trim().max(500),
  tagId: entityId
};

/** The parent for an account of `type`, or why it cannot be one. */
async function checkParent(tx: TxHandle, parentId: number, type: GlAccountType, accountId?: number): Promise<GlAccount> {
  if (accountId !== undefined && parentId === accountId) {
    throw new DomainRuleError(
      'error.msg.glaccount.id.and.parentid.must.not.same',
      `parentId:${parentId}, id${accountId} should not be same`,
      accountId,
      parentId
    );
  }
  const parent = await findGlAccount(tx, parentId);
  if (!parent) throw glAccountNotFound(parentId);
  if (parent.usage !== GL_ACCOUNT_USAGES.HEADER) {
    throw new DomainRuleError(
      'error.msg.glaccount.parent.invalid',
      `Parent General Ledger Account with identifier ${parentId} is not a header level account`,
      parentId
    );
  }
  if (parent.type !== type) {
    // [A] Fineract does not check this; a tree that mixes types breaks the statements.
    throw new DomainRuleError(
      'error.msg.glaccount.parent.type.mismatch',
      `Parent General Ledger Account ${parentId} is ${typeName(parent.type)}; the account is ${typeName(type)}`,
      parentId
    );
  }
  if (accountId !== undefined) {
    const [cycle] = await tx.query(
      `WITH RECURSIVE up AS (SELECT id, parent_id FROM gl_account WHERE id = $1
         UNION SELECT g.id, g.parent_id FROM gl_account g JOIN up ON g.id = up.parent_id)
       SELECT 1 FROM up WHERE id = $2`,
      [parentId, accountId]
    );
    if (cycle) {
      throw new DomainRuleError(
        'error.msg.glaccount.parent.is.descendant',
        `General Ledger Account ${accountId} cannot move under its own sub-account ${parentId}`,
        accountId,
        parentId
      );
    } // [A] ours
  }
  return parent;
}

function tagNotFound(tagId: number): EntityNotFoundError {
  // [A] Fineract CodeValueNotFoundException; no code values exist until codes are built.
  return new EntityNotFoundError('error.msg.codevalue.id.invalid', `Code value with identifier ${tagId} does not exist`, tagId);
}

function integrityError(err: unknown, glCode: string): unknown {
  if (uniqueViolation(err) === 'gl_account_gl_code_unique') {
    return new DomainRuleError('error.msg.glaccount.glcode.duplicate', `General Ledger Account with GL code ${glCode} is already present`, glCode);
  }
  // The tree rules the commands check first; these only fire on a race.
  switch (checkViolation(err)) {
    case 'gl_account_parent_header':
      return new DomainRuleError('error.msg.glaccount.parent.invalid', 'The parent General Ledger Account is not a header level account');
    case 'gl_account_parent_type':
      return new DomainRuleError('error.msg.glaccount.parent.type.mismatch', 'The parent General Ledger Account is of another type');
    case 'gl_account_parent_cycle':
      return new DomainRuleError('error.msg.glaccount.parent.is.descendant', 'A General Ledger Account cannot move under its own sub-account');
    case 'gl_account_header_has_children':
      return new DomainRuleError('error.msg.glaccount.header.has.children', 'A header General Ledger Account with sub-accounts must stay a header');
    case 'gl_account_type_fixed':
      return new DomainRuleError('error.msg.glaccount.type.cannot.change.has.children', 'A General Ledger Account with sub-accounts cannot change type');
    default:
      return err;
  }
}

const hasChildren = async (tx: TxHandle, id: number) => Boolean((await tx.query('SELECT 1 FROM gl_account WHERE parent_id = $1 LIMIT 1', [id]))[0]);

// ------------------------------------------------------------------------------------------- commands

export const createGlAccount = defineCommand({
  type: 'CREATE_GLACCOUNT',
  permission: 'CREATE_GLACCOUNT',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      name: fields.name,
      glCode: fields.glCode,
      parentId: fields.parentId.nullable().optional(),
      type: fields.type,
      usage: fields.usage,
      manualEntriesAllowed: fields.manualEntriesAllowed,
      disabled: fields.disabled.optional(),
      description: fields.description.nullable().optional(),
      tagId: fields.tagId.nullable().optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    const type = payload.type as GlAccountType;
    if (payload.parentId) await checkParent(tx, payload.parentId, type);
    if (payload.tagId) throw tagNotFound(payload.tagId);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO gl_account (parent_id, hierarchy, gl_code, name, type, usage, manual_entries_allowed, disabled, description)
         VALUES ($1, '', $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [
          payload.parentId ?? null,
          payload.glCode,
          payload.name,
          type,
          payload.usage,
          payload.manualEntriesAllowed,
          payload.disabled ?? false,
          payload.description || null
        ]
      );
      id = idOf(row.id);
    } catch (err) {
      throw integrityError(err, payload.glCode);
    }
    audit({ entity: 'gl_account', entityId: id, after: await getGlAccount(tx, id) });
    return { result: { resourceId: id }, entity: 'gl_account', entityId: id };
  }
});

export const updateGlAccount = defineCommand({
  type: 'UPDATE_GLACCOUNT',
  permission: 'UPDATE_GLACCOUNT',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      glAccountId: entityId,
      name: fields.name.optional(),
      glCode: fields.glCode.optional(),
      parentId: fields.parentId.nullable().optional(),
      type: fields.type.optional(),
      usage: fields.usage.optional(),
      manualEntriesAllowed: fields.manualEntriesAllowed.optional(),
      disabled: fields.disabled.optional(),
      description: fields.description.nullable().optional(),
      tagId: fields.tagId.nullable().optional()
    })
    .strict()
    .superRefine(({ glAccountId: _id, ...patch }, ctx) => {
      if (Object.values(patch).every((v) => v === undefined)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [],
          message: 'No parameters passed for update.',
          params: { fineractCode: `validation.msg.${RESOURCE}.no.parameters.for.update` }
        });
      }
    }),
  async handle({ tx, payload, audit }) {
    const { glAccountId, tagId, ...patch } = payload;
    if ((await tx.lockForUpdate('gl_account', [glAccountId])).length === 0) throw glAccountNotFound(glAccountId);
    const before = await getGlAccount(tx, glAccountId);
    const current = {
      name: before.name,
      glCode: before.glCode,
      parentId: before.parentId ?? null,
      type: before.type as number,
      usage: before.usage as number,
      manualEntriesAllowed: before.manualEntriesAllowed,
      disabled: before.disabled,
      description: before.description ?? null
    };
    const changes: Record<string, unknown> = changedFields(current, { ...patch, ...(patch.description === '' ? { description: null } : {}) });
    if (tagId) throw tagNotFound(tagId);
    if (tagId === null && before.tagId !== undefined) changes.tagId = null;
    if (Object.keys(changes).length === 0) return { result: { resourceId: glAccountId }, entity: 'gl_account', entityId: glAccountId };

    const next = { ...current, ...changes } as typeof current;
    const type = next.type as GlAccountType;
    if ('parentId' in changes || 'type' in changes) {
      if (next.parentId !== null) await checkParent(tx, next.parentId, type, glAccountId);
    }
    if ('type' in changes && (await hasChildren(tx, glAccountId))) {
      throw new DomainRuleError(
        'error.msg.glaccount.type.cannot.change.has.children',
        `General Ledger Account ${glAccountId} has sub-accounts; its type cannot change`,
        glAccountId
      ); // [A] ours: Fineract lets the type change under its children.
    }
    if (changes.usage === GL_ACCOUNT_USAGES.DETAIL && (await hasChildren(tx, glAccountId))) {
      throw new DomainRuleError(
        'error.msg.glaccount.header.has.children',
        `General Ledger Account ${glAccountId} has sub-accounts; it must stay a header account`,
        glAccountId
      ); // [A] ours
    }
    if (('usage' in changes || 'type' in changes) && (await hasEntries(tx, glAccountId))) {
      // Fineract refuses the usage change; a type change would move posted amounts between statements.
      throw new DomainRuleError(
        'error.msg.glaccount.glcode.invalid.update.transactions.logged',
        `General Ledger Account ${glAccountId} already has transactions logged against it; its usage and type cannot change`,
        glAccountId
      );
    }
    if (changes.disabled === true && (await hasBalance(tx, glAccountId))) {
      throw new DomainRuleError(
        'error.msg.glaccount.invalid.disable.balance.not.zero',
        `General Ledger Account ${glAccountId} has a balance; it cannot be disabled`,
        glAccountId
      ); // [A] ours (BR-ACC-06): Fineract disables an account whatever its balance.
    }
    const action = changes.disabled === true ? 'be disabled' : 'type' in changes ? 'change type' : 'usage' in changes ? 'change usage' : undefined;
    if (action) {
      const user = await usedBy(tx, glAccountId);
      if (user) throw attached(glAccountId, user, action);
    }
    try {
      await tx.execute(
        `UPDATE gl_account SET name = $2, gl_code = $3, parent_id = $4, type = $5, usage = $6, manual_entries_allowed = $7,
           disabled = $8, description = $9, tag_id = CASE WHEN $10::boolean THEN NULL ELSE tag_id END WHERE id = $1`,
        [
          glAccountId,
          next.name,
          next.glCode,
          next.parentId,
          next.type,
          next.usage,
          next.manualEntriesAllowed,
          next.disabled,
          next.description,
          'tagId' in changes
        ]
      );
    } catch (err) {
      throw integrityError(err, next.glCode);
    }
    audit({ entity: 'gl_account', entityId: glAccountId, before, after: await getGlAccount(tx, glAccountId) });
    return { result: { resourceId: glAccountId, changes }, entity: 'gl_account', entityId: glAccountId };
  }
});

export const deleteGlAccount = defineCommand({
  type: 'DELETE_GLACCOUNT',
  permission: 'DELETE_GLACCOUNT',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ glAccountId: entityId }).strict(),
  async handle({ tx, payload, audit }) {
    const { glAccountId } = payload;
    if ((await tx.lockForUpdate('gl_account', [glAccountId])).length === 0) throw glAccountNotFound(glAccountId);
    const before = await getGlAccount(tx, glAccountId);
    if (await hasChildren(tx, glAccountId)) {
      throw new DomainRuleError(
        'error.msg.glaccount.glcode.invalid.delete.has.children',
        `General Ledger Account with identifier ${glAccountId} cannot be deleted as it has sub-accounts`,
        glAccountId
      );
    }
    if (await hasEntries(tx, glAccountId)) {
      throw new DomainRuleError(
        'error.msg.glaccount.glcode.invalid.delete.transactions.logged',
        'This GL Account cannot be deleted as it has transactions logged against it',
        glAccountId
      );
    }
    const user = await usedBy(tx, glAccountId);
    if (user) throw attached(glAccountId, user, 'be deleted');
    try {
      await tx.execute('DELETE FROM gl_account WHERE id = $1', [glAccountId]);
    } catch (err) {
      // A user that did not register (or a race) still cannot leave a dangling reference.
      if (foreignKeyViolation(err) !== undefined) throw attached(glAccountId, 'record', 'be deleted');
      throw err;
    }
    audit({ entity: 'gl_account', entityId: glAccountId, before });
    return { result: { resourceId: glAccountId }, entity: 'gl_account', entityId: glAccountId };
  }
});
