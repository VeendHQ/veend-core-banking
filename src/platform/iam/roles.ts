/**
 * Roles (Fineract `RolesApiResource`; platform-core §6, security-tenancy §2).
 *
 *   CREATE_ROLE        { name, description }                       → { resourceId }
 *   UPDATE_ROLE        { roleId, name?, description? }             → { resourceId, changes }
 *   DELETE_ROLE        { roleId }                                  → { resourceId }
 *   ENABLE_ROLE        { roleId }  DISABLE_ROLE { roleId }         → { resourceId }
 *   PERMISSIONS_ROLE   { roleId, permissions: { CODE: boolean } }  → { resourceId, changes: { permissions } }
 *
 * - As in Fineract, a role held by anyone (users or service clients) cannot be deleted or disabled.
 * - Guards against granting oneself power [Extension] (decided 2026-12-10), each a 403 domain rule:
 *   - a caller may not change the permissions of a role it holds (`error.msg.role.permissions.of.own.role`);
 *   - the special codes (ALL_FUNCTIONS, ALL_FUNCTIONS_READ, CHECKER_SUPER_USER) can be granted only by a
 *     caller that holds them (`error.msg.permission.not.held`).
 * - Permission changes reach callers within the grants cache TTL (30 s, ./permissions.ts); this process's
 *   cache is cleared at once.
 * [A version] Fineract's codes for the refusals and its exact responses are not verified (D12).
 */

import { z } from 'zod';
import { defineCommand, type CommandContext } from '../commands/define.js';
import { DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../commands/errors.js';
import { uniqueViolation } from '../tx/errors.js';
import type { TxHandle } from '../tx/index.js';
import { hasPermission, invalidateGrants } from './permissions.js';

export interface Role {
  id: number;
  name: string;
  description: string | null;
  disabled: boolean;
}

export interface PermissionUsage {
  grouping: string;
  code: string;
  entityName: string | null;
  actionName: string | null;
  selected: boolean;
}

interface RoleRow {
  id: string;
  name: string;
  description: string | null;
  disabled: boolean;
}

const role = (row: RoleRow): Role => ({ id: Number(row.id), name: row.name, description: row.description, disabled: row.disabled });

export async function listRoles(tx: TxHandle): Promise<Role[]> {
  return (await tx.query<RoleRow>('SELECT id, name, description, disabled FROM role ORDER BY id')).map(role);
}

export async function findRole(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<Role | undefined> {
  const [row] = await tx.query<RoleRow>(`SELECT id, name, description, disabled FROM role WHERE id = $1${options.lock ? ' FOR UPDATE' : ''}`, [id]);
  return row ? role(row) : undefined;
}

export function roleNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.role.id.invalid', `Role with identifier ${id} does not exist`, id);
}

async function getRole(tx: TxHandle, id: number, lock = false): Promise<Role> {
  const found = await findRole(tx, id, { lock });
  if (!found) throw roleNotFound(id);
  return found;
}

/** Every permission in the catalogue, marked when the role holds it (Fineract's `permissionUsageData`). */
export async function rolePermissions(tx: TxHandle, id: number): Promise<PermissionUsage[]> {
  const rows = await tx.query<{ grouping: string; code: string; entity: string | null; action: string | null; selected: boolean }>(
    `SELECT p."grouping" AS grouping, p.code, p.entity, p.action, rp.role_id IS NOT NULL AS selected
       FROM permission p
       LEFT JOIN role_permission rp ON rp.permission_code = p.code AND rp.role_id = $1
      ORDER BY p."grouping", p.code`,
    [id]
  );
  return rows.map((r) => ({ grouping: r.grouping, code: r.code, entityName: r.entity, actionName: r.action, selected: r.selected }));
}

/** The number of principals (users and service clients) holding the role. */
async function holders(tx: TxHandle, id: number): Promise<number> {
  const [row] = await tx.query<{ n: string }>(
    `SELECT count(*) AS n FROM principal_role pr
      WHERE pr.role_id = $1
        AND (pr.principal_type <> 'USER' OR EXISTS (SELECT 1 FROM app_user u WHERE u.id::text = pr.principal_id AND u.status = 'ACTIVE'))`,
    [id]
  );
  return Number(row?.n ?? 0);
}

const nameTaken = (name: string) => new DataIntegrityViolationError('error.msg.role.duplicate.name', `Role with name \`${name}\` already exists`, 'name', name);

function duplicateName(err: unknown, name: string): unknown {
  return uniqueViolation(err) === 'role_name_key' ? nameTaken(name) : err;
}

/** Refuse a name another role has; the unique constraint backs it under races. */
async function checkNameFree(tx: TxHandle, name: string, exceptId?: number): Promise<void> {
  const [row] = await tx.query('SELECT 1 FROM role WHERE name = $1 AND ($2::bigint IS NULL OR id <> $2)', [name, exceptId ?? null]);
  if (row) throw nameTaken(name);
}

const roleName = z.string().trim().min(1).max(100);
const roleDescription = z.string().trim().min(1).max(500);
const roleId = z.number().int().positive();

const view = (r: Role) => ({ name: r.name, description: r.description, disabled: r.disabled });

function roleEvent(ctx: CommandContext<unknown>, type: string, id: number, data: Record<string, unknown> = {}): void {
  ctx.emit({ type, aggregate: { type: 'role', id }, data: { roleId: id, ...data } });
}

export const createRole = defineCommand({
  type: 'CREATE_ROLE',
  permission: 'CREATE_ROLE',
  resource: 'role',
  idempotency: 'optional',
  schema: z.object({ name: roleName, description: roleDescription }).strict(),
  async handle(ctx) {
    const { tx, payload, audit } = ctx;
    await checkNameFree(tx, payload.name);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>('INSERT INTO role (name, description) VALUES ($1, $2) RETURNING id', [payload.name, payload.description]);
      id = Number(row.id);
    } catch (err) {
      throw duplicateName(err, payload.name);
    }
    audit({ entity: 'role', entityId: id, after: { name: payload.name, description: payload.description, disabled: false } });
    roleEvent(ctx, 'role.created', id);
    return { result: { resourceId: id }, entity: 'role', entityId: id };
  }
});

export const updateRole = defineCommand({
  type: 'UPDATE_ROLE',
  permission: 'UPDATE_ROLE',
  resource: 'role',
  idempotency: 'optional',
  schema: z.object({ roleId, name: roleName.optional(), description: roleDescription.optional() }).strict(),
  async handle(ctx) {
    const { tx, payload, audit } = ctx;
    const before = await getRole(tx, payload.roleId, true);
    const changes: Record<string, string> = {};
    if (payload.name !== undefined && payload.name !== before.name) changes.name = payload.name;
    if (payload.description !== undefined && payload.description !== before.description) changes.description = payload.description;
    if (Object.keys(changes).length) {
      if (changes.name !== undefined) await checkNameFree(tx, changes.name, before.id);
      try {
        await tx.execute('UPDATE role SET name = $2, description = $3 WHERE id = $1', [
          before.id,
          changes.name ?? before.name,
          changes.description ?? before.description
        ]);
      } catch (err) {
        throw duplicateName(err, changes.name ?? before.name);
      }
      audit({ entity: 'role', entityId: before.id, before: view(before), after: view({ ...before, ...changes }) });
      roleEvent(ctx, 'role.updated', before.id);
    }
    return { result: { resourceId: before.id, changes }, entity: 'role', entityId: before.id };
  }
});

export const deleteRole = defineCommand({
  type: 'DELETE_ROLE',
  permission: 'DELETE_ROLE',
  resource: 'role',
  idempotency: 'optional',
  schema: z.object({ roleId }).strict(),
  async handle(ctx) {
    const { tx, payload, audit } = ctx;
    const before = await getRole(tx, payload.roleId, true);
    if ((await holders(tx, before.id)) > 0) {
      throw new DomainRuleError('error.msg.role.associated.with.users.deleted', `Role with identifier ${before.id} is held by users and cannot be deleted`, before.id);
    }
    const permissions = (await rolePermissions(tx, before.id)).filter((p) => p.selected).map((p) => p.code);
    // role_permission, transaction_limit and any principal_role rows go with it (ON DELETE CASCADE).
    await tx.execute('DELETE FROM role WHERE id = $1', [before.id]);
    audit({ entity: 'role', entityId: before.id, before: { ...view(before), permissions } });
    roleEvent(ctx, 'role.deleted', before.id);
    invalidateGrants();
    return { result: { resourceId: before.id }, entity: 'role', entityId: before.id };
  }
});

function toggleRole(disable: boolean) {
  const action = disable ? 'DISABLE' : 'ENABLE';
  return defineCommand({
    type: `${action}_ROLE`,
    permission: `${action}_ROLE`,
    resource: 'role',
    idempotency: 'optional',
    schema: z.object({ roleId }).strict(),
    async handle(ctx) {
      const { tx, payload, audit } = ctx;
      const before = await getRole(tx, payload.roleId, true);
      if (disable && (await holders(tx, before.id)) > 0) {
        throw new DomainRuleError(
          'error.msg.role.associated.with.users.disabled',
          `Role with identifier ${before.id} is held by users and cannot be disabled`,
          before.id
        );
      }
      if (before.disabled !== disable) {
        await tx.execute('UPDATE role SET disabled = $2 WHERE id = $1', [before.id, disable]);
        audit({ entity: 'role', entityId: before.id, before: view(before), after: view({ ...before, disabled: disable }) });
        roleEvent(ctx, disable ? 'role.disabled' : 'role.enabled', before.id);
        invalidateGrants();
      }
      return { result: { resourceId: before.id }, entity: 'role', entityId: before.id };
    }
  });
}

export const enableRole = toggleRole(false);
export const disableRole = toggleRole(true);

export const updateRolePermissions = defineCommand({
  type: 'PERMISSIONS_ROLE',
  permission: 'PERMISSIONS_ROLE',
  resource: 'role',
  idempotency: 'optional',
  schema: z
    .object({
      roleId,
      permissions: z.record(z.string(), z.boolean()).refine((p) => Object.keys(p).length > 0, { message: 'The parameter `permissions` is mandatory.' })
    })
    .strict(),
  async handle(ctx) {
    const { tx, payload, audit, principal } = ctx;
    const target = await getRole(tx, payload.roleId, true);
    if (principal.roles?.some((r) => r.id === target.id)) {
      throw new DomainRuleError('error.msg.role.permissions.of.own.role', 'A caller cannot change the permissions of a role it holds', target.id);
    }
    const codes = Object.keys(payload.permissions).sort();
    const catalogue = new Map(
      (await tx.query<{ code: string; grouping: string }>('SELECT code, "grouping" AS grouping FROM permission WHERE code = ANY($1::text[])', [codes])).map((r) => [
        r.code,
        r.grouping
      ])
    );
    for (const code of codes) {
      if (!catalogue.has(code)) throw new EntityNotFoundError('error.msg.permission.code.invalid', `Permission with Code ${code} does not exist`, code);
      if (payload.permissions[code] && catalogue.get(code) === 'special' && !hasPermission(principal.permissions, code)) {
        throw new DomainRuleError('error.msg.permission.not.held', `Only a caller holding ${code} may grant it`, code);
      }
    }
    const held = new Set((await rolePermissions(tx, target.id)).filter((p) => p.selected).map((p) => p.code));
    const changed: Record<string, boolean> = {};
    for (const code of codes) {
      const want = payload.permissions[code];
      if (want === held.has(code)) continue;
      if (want) await tx.execute('INSERT INTO role_permission (role_id, permission_code) VALUES ($1, $2)', [target.id, code]);
      else await tx.execute('DELETE FROM role_permission WHERE role_id = $1 AND permission_code = $2', [target.id, code]);
      changed[code] = want;
    }
    if (Object.keys(changed).length) {
      const after = new Set(held);
      for (const [code, want] of Object.entries(changed)) {
        if (want) after.add(code);
        else after.delete(code);
      }
      audit({ entity: 'role_permission', entityId: target.id, before: { permissions: [...held].sort() }, after: { permissions: [...after].sort() } });
      roleEvent(ctx, 'role.permissions_changed', target.id, { permissions: changed });
      invalidateGrants();
    }
    return {
      result: { resourceId: target.id, changes: Object.keys(changed).length ? { permissions: changed } : {} },
      entity: 'role',
      entityId: target.id
    };
  }
});

export const ROLE_COMMANDS = [createRole, updateRole, deleteRole, enableRole, disableRole, updateRolePermissions];
