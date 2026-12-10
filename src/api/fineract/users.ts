/**
 * `/users` (Fineract [V] `UsersApiResource`; platform-core §6).
 *
 *   GET    /users               AppUserData[] (deleted users are not listed)
 *   GET    /users/template      { availableOffices, availableRoles, selfServiceRoles }
 *   GET    /users/{userId}      AppUserData, plus availableRoles (the roles it does not hold)
 *   POST   /users               CREATE_USER → { officeId, resourceId }
 *   PUT    /users/{userId}      UPDATE_USER → { officeId, resourceId, changes }
 *   DELETE /users/{userId}      DELETE_USER → { officeId, resourceId }
 *
 * - `password` and `repeatPassword` are checked against the policy and hashed here, so the command, the
 *   command log and the maker-checker inbox only ever see `passwordHash` (src/platform/iam/passwords.ts).
 *   A body cannot send `passwordHash` itself (400 unsupported parameter).
 * - Reads need READ_USER. Offices and staff are read through the kernel's contract.
 * - Not served: self-service users (`isSelfServiceUser` must be false; `clients` is unsupported) and
 *   Fineract 1.9's `POST /users/{id}/pwd` [A version]: PUT with `password` changes a password.
 * - Users cannot sign in yet: that waits for the IdP decision (platform-core §14).
 */

import type { Request } from 'express';
import '../../platform/iam/register.js';
import { readOffices, readStaffList, type Office, type Staff } from '../../kernel/organisation/contract.js';
import { hashPassword, passwordPolicyIssue } from '../../platform/iam/passwords.js';
import { listRoles, type Role } from '../../platform/iam/roles.js';
import { findUser, listUsers, type AppUser } from '../../platform/iam/users.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { commandRoute } from './commands.js';
import { IDEMPOTENCY_KEY_HEADER } from './error-handler.js';
import { notFound, parameterError, unAuthenticated, validationErrors, type ApiParameterError } from './errors.js';
import { commandInput, idParam, tenantKeyOf } from './inputs.js';
import { officeLookup, type OfficeLookup } from './organisation.js';
import { roleData, type RoleData } from './roles.js';

export interface AppUserStaffData {
  id: number;
  firstname: string;
  lastname: string;
  displayName: string;
  officeId: number;
  officeName: string;
  isLoanOfficer: boolean;
  isActive: boolean;
}

export interface AppUserData {
  id: number;
  username: string;
  officeId: number;
  officeName: string;
  firstname: string;
  lastname: string;
  email?: string;
  passwordNeverExpires: boolean;
  staff?: AppUserStaffData;
  selectedRoles: RoleData[];
  availableRoles?: RoleData[];
  isSelfServiceUser: boolean;
}

interface Lookups {
  offices: Map<number, Office>;
  staff: Map<number, Staff>;
  roles: Map<number, Role>;
}

async function lookups(tenantKey: string): Promise<Lookups> {
  const [offices, staff, roles] = await Promise.all([
    readOffices(tenantKey),
    readStaffList(tenantKey, { status: 'all' }),
    withTenantTx(tenantKey, listRoles)
  ]);
  return {
    offices: new Map(offices.map((o) => [o.id, o])),
    staff: new Map(staff.map((s) => [s.id, s])),
    roles: new Map(roles.map((r) => [r.id, r]))
  };
}

export function appUserData(u: AppUser, l: Lookups): AppUserData {
  const staff = u.staffId !== undefined ? l.staff.get(u.staffId) : undefined;
  return {
    id: u.id,
    username: u.username,
    officeId: u.officeId,
    officeName: l.offices.get(u.officeId)?.name ?? '',
    firstname: u.firstname,
    lastname: u.lastname,
    ...(u.email ? { email: u.email } : {}),
    passwordNeverExpires: u.passwordNeverExpires,
    ...(staff
      ? {
          staff: {
            id: staff.id,
            firstname: staff.firstname,
            lastname: staff.lastname,
            displayName: staff.displayName,
            officeId: staff.officeId,
            officeName: staff.officeName,
            isLoanOfficer: staff.isLoanOfficer,
            isActive: staff.isActive
          }
        }
      : {}),
    selectedRoles: u.roleIds.flatMap((id) => {
      const role = l.roles.get(id);
      return role ? [roleData(role)] : [];
    }),
    isSelfServiceUser: false
  };
}

const userNotFound = (id: string | number) => notFound('error.msg.user.id.invalid', `User with identifier ${id} does not exist`, id);
const userIdOf = (req: Request) => idParam(req, 'userId', userNotFound);

const USER_FIELDS = [
  'username',
  'firstname',
  'lastname',
  'email',
  'officeId',
  'staffId',
  'roles',
  'password',
  'repeatPassword',
  'sendPasswordToEmail',
  'passwordNeverExpires',
  'isSelfServiceUser'
];

const present = (v: unknown): v is string => typeof v === 'string' && v !== '';

/**
 * Check `password` + `repeatPassword` and put `passwordHash` in their place. `username` is the user's
 * (new or current) username, for the policy's "must not contain the username" rule.
 */
async function withPasswordHash(req: Request, input: Record<string, unknown>, username: string | undefined): Promise<Record<string, unknown>> {
  const { password, repeatPassword, ...rest } = input;
  if (!present(password) && !present(repeatPassword)) return rest;
  const errors: ApiParameterError[] = [];
  if (typeof password !== 'string' || typeof repeatPassword !== 'string' || password !== repeatPassword) {
    errors.push(
      parameterError('validation.msg.user.password.not.equal.to.repeatPassword', 'The parameter `password` must be equal to `repeatPassword`.', 'password')
    );
  } else {
    const issue = passwordPolicyIssue(password, username);
    if (issue) errors.push(parameterError(issue.code, issue.message, 'password'));
  }
  if (errors.length) throw validationErrors(errors);
  const principal = req.principal;
  if (!principal) throw unAuthenticated();
  const passwordHash = await hashPassword(password as string, {
    tenantKey: tenantKeyOf(req),
    username: username ?? '',
    caller: `${principal.actorType}:${principal.actorId}`,
    idempotencyKey: req.get(IDEMPOTENCY_KEY_HEADER)
  });
  return { ...rest, passwordHash };
}

async function createInput(req: Request): Promise<Record<string, unknown>> {
  const input = commandInput(req, { supported: USER_FIELDS });
  return withPasswordHash(req, input, typeof input.username === 'string' ? input.username.trim() : undefined);
}

async function updateInput(req: Request): Promise<Record<string, unknown>> {
  const userId = userIdOf(req);
  const input = commandInput(req, { supported: USER_FIELDS, extra: { userId } });
  let username = typeof input.username === 'string' ? input.username.trim() : undefined;
  if (username === undefined && (present(input.password) || present(input.repeatPassword))) {
    username = (await withTenantTx(tenantKeyOf(req), (tx) => findUser(tx, userId)))?.username;
  }
  return withPasswordHash(req, input, username);
}

export const USER_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_USER' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const [users, l] = await Promise.all([withTenantTx(tenantKey, listUsers), lookups(tenantKey)]);
      res.json(users.map((u) => appUserData(u, l)));
    }
  },
  {
    method: 'get',
    path: '/template',
    access: { permission: 'READ_USER' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const [offices, roles] = await Promise.all([readOffices(tenantKey), withTenantTx(tenantKey, listRoles)]);
      const body: { availableOffices: OfficeLookup[]; availableRoles: RoleData[]; selfServiceRoles: RoleData[] } = {
        availableOffices: offices.map(officeLookup),
        availableRoles: roles.filter((r) => !r.disabled).map(roleData),
        selfServiceRoles: []
      };
      res.json(body);
    }
  },
  {
    method: 'get',
    path: '/:userId',
    access: { permission: 'READ_USER' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const id = userIdOf(req);
      const [found, l] = await Promise.all([withTenantTx(tenantKey, (tx) => findUser(tx, id)), lookups(tenantKey)]);
      if (!found) throw userNotFound(id);
      const data = appUserData(found, l);
      data.availableRoles = [...l.roles.values()].filter((r) => !r.disabled && !found.roleIds.includes(r.id)).map(roleData);
      res.json(data);
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_USER', input: createInput }),
  commandRoute({ method: 'put', path: '/:userId', command: 'UPDATE_USER', input: updateInput }),
  commandRoute({ method: 'delete', path: '/:userId', command: 'DELETE_USER', input: (req) => ({ userId: userIdOf(req) }) })
];

/** Users for templates (maker-checker and audit search): id and username. */
export async function userLookups(tenantKey: string): Promise<Array<{ id: number; username: string }>> {
  return (await withTenantTx(tenantKey, listUsers)).map((u) => ({ id: u.id, username: u.username }));
}
