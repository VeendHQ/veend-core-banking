/**
 * `/roles` (Fineract [V] `RolesApiResource`; platform-core §6, security-tenancy §2).
 *
 *   GET    /roles                          RoleData[]
 *   GET    /roles/{roleId}                 RoleData
 *   GET    /roles/{roleId}/permissions     RoleData + permissionUsageData (every code, `selected` when held)
 *   POST   /roles                          CREATE_ROLE { name, description }
 *   PUT    /roles/{roleId}                 UPDATE_ROLE { name?, description? }
 *   PUT    /roles/{roleId}/permissions     PERMISSIONS_ROLE { permissions: { CODE: boolean } }
 *   POST   /roles/{roleId}?command=enable|disable
 *   DELETE /roles/{roleId}                 DELETE_ROLE
 *
 * Reads need READ_ROLE. The rules behind the commands are in src/platform/iam/roles.ts.
 */

import type { Request } from 'express';
import '../../platform/iam/register.js';
import { findRole, listRoles, rolePermissions, type PermissionUsage, type Role } from '../../platform/iam/roles.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { commandDispatchRoute, commandRoute } from './commands.js';
import { notFound } from './errors.js';
import { commandInput, idParam, tenantKeyOf } from './inputs.js';

export interface RoleData {
  id: number;
  name: string;
  description?: string;
  disabled: boolean;
}

export const roleData = (r: Role): RoleData => ({ id: r.id, name: r.name, ...(r.description ? { description: r.description } : {}), disabled: r.disabled });

const roleNotFound = (id: string | number) => notFound('error.msg.role.id.invalid', `Role with identifier ${id} does not exist`, id);
const roleIdOf = (req: Request) => idParam(req, 'roleId', roleNotFound);

async function readRole(req: Request): Promise<Role> {
  const id = roleIdOf(req);
  const found = await withTenantTx(tenantKeyOf(req), (tx) => findRole(tx, id));
  if (!found) throw roleNotFound(id);
  return found;
}

export const ROLE_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_ROLE' },
    handler: async (req, res) => {
      res.json((await withTenantTx(tenantKeyOf(req), listRoles)).map(roleData));
    }
  },
  {
    method: 'get',
    path: '/:roleId',
    access: { permission: 'READ_ROLE' },
    handler: async (req, res) => {
      res.json(roleData(await readRole(req)));
    }
  },
  {
    method: 'get',
    path: '/:roleId/permissions',
    access: { permission: 'READ_ROLE' },
    handler: async (req, res) => {
      const role = await readRole(req);
      const permissions: PermissionUsage[] = await withTenantTx(tenantKeyOf(req), (tx) => rolePermissions(tx, role.id));
      res.json({ ...roleData(role), permissionUsageData: permissions });
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_ROLE', input: (req) => commandInput(req, { supported: ['name', 'description'] }) }),
  commandRoute({
    method: 'put',
    path: '/:roleId',
    command: 'UPDATE_ROLE',
    input: (req) => commandInput(req, { supported: ['name', 'description'], extra: { roleId: roleIdOf(req) } })
  }),
  commandRoute({
    method: 'put',
    path: '/:roleId/permissions',
    command: 'PERMISSIONS_ROLE',
    input: (req) => commandInput(req, { supported: ['permissions'], extra: { roleId: roleIdOf(req) } })
  }),
  commandDispatchRoute({
    method: 'post',
    path: '/:roleId',
    resource: 'role',
    verbs: {
      enable: { command: 'ENABLE_ROLE', input: (req) => ({ roleId: roleIdOf(req) }) },
      disable: { command: 'DISABLE_ROLE', input: (req) => ({ roleId: roleIdOf(req) }) }
    }
  }),
  commandRoute({ method: 'delete', path: '/:roleId', command: 'DELETE_ROLE', input: (req) => ({ roleId: roleIdOf(req) }) })
];
