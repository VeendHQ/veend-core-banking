/**
 * Users: the built-in user store (Fineract `UsersApiResource`, m_appuser; platform-core §5, §6).
 *
 *   CREATE_USER  { username, firstname, lastname, email, officeId, staffId?, roles: [id], passwordHash?,
 *                  sendPasswordToEmail?, passwordNeverExpires? }                → { officeId, resourceId }
 *   UPDATE_USER  { userId, ...the same fields, each optional; staffId null unlinks }
 *                                                                              → { officeId, resourceId, changes }
 *   DELETE_USER  { userId }                                                    → { officeId, resourceId }
 *
 * - The API layer turns Fineract's `password` + `repeatPassword` into `passwordHash` (./passwords.ts);
 *   a caller cannot send `passwordHash` itself. `sendPasswordToEmail: true` creates the user without a
 *   password and says so in the `user.created` event, for the notification service to send a
 *   set-password link. Passwords are never emailed (decided 2026-12-10; Fineract emails a generated one).
 * - The office must exist, and a linked staff member must belong to the user's office (Fineract's
 *   `findByOfficeWithNotFoundDetection`): both 404 otherwise. Every role must exist (404).
 * - Usernames are unique, ignoring case, among users that are not deleted: 403 data integrity.
 * - Delete is soft, as in Fineract: the user keeps its row (for the audit trail), loses its roles, and its
 *   username is free again.
 * - Guards [Extension] (decided 2026-12-10), 403 domain rules: a user cannot change its own roles or delete itself, and a role
 *   holding a special code (ALL_FUNCTIONS, ALL_FUNCTIONS_READ, CHECKER_SUPER_USER) can be given only by
 *   a caller that holds that code (as for role permissions, ./roles.ts).
 * - Sign-in for users waits for the IdP decision (platform-core §14). Self-service users are not served.
 * [A version] Fineract's codes and responses here are not verified against the pinned version (D12).
 */

import { z } from 'zod';
import { defineCommand, type CommandContext } from '../commands/define.js';
import { DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../commands/errors.js';
import { uniqueViolation } from '../tx/errors.js';
import type { TxHandle } from '../tx/index.js';
import { lookupOffice, lookupStaff } from './organisation-directory.js';
import { hasPermission, invalidateGrants } from './permissions.js';
import type { Principal } from './principal.js';
import { roleNotFound } from './roles.js';

export interface AppUser {
  id: number;
  username: string;
  firstname: string;
  lastname: string;
  email?: string;
  officeId: number;
  staffId?: number;
  passwordNeverExpires: boolean;
  /** Whether a password is set (never the hash). */
  hasPassword: boolean;
  roleIds: number[];
}

interface UserRow {
  id: string;
  username: string;
  firstname: string;
  lastname: string;
  email: string | null;
  office_id: string;
  staff_id: string | null;
  password_never_expires: boolean;
  has_password: boolean;
  role_ids: string[];
}

const SELECT_USER = `
  SELECT u.id, u.username, u.firstname, u.lastname, u.email, u.office_id, u.staff_id, u.password_never_expires,
         u.password_hash IS NOT NULL AS has_password,
         ARRAY(SELECT pr.role_id FROM principal_role pr
                WHERE pr.principal_type = 'USER' AND pr.principal_id = u.id::text ORDER BY pr.role_id) AS role_ids
    FROM app_user u
   WHERE u.status = 'ACTIVE'`;

function user(row: UserRow): AppUser {
  return {
    id: Number(row.id),
    username: row.username,
    firstname: row.firstname,
    lastname: row.lastname,
    ...(row.email ? { email: row.email } : {}),
    officeId: Number(row.office_id),
    ...(row.staff_id ? { staffId: Number(row.staff_id) } : {}),
    passwordNeverExpires: row.password_never_expires,
    hasPassword: row.has_password,
    roleIds: row.role_ids.map(Number)
  };
}

/** Users that are not deleted, by id. */
export async function listUsers(tx: TxHandle): Promise<AppUser[]> {
  return (await tx.query<UserRow>(`${SELECT_USER} ORDER BY u.id`)).map(user);
}

export async function findUser(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<AppUser | undefined> {
  const [row] = await tx.query<UserRow>(`${SELECT_USER} AND u.id = $1${options.lock ? ' FOR UPDATE OF u' : ''}`, [id]);
  return row ? user(row) : undefined;
}

export function userNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.user.id.invalid', `User with identifier ${id} does not exist`, id);
}

const officeNotFound = (id: number) => new EntityNotFoundError('error.msg.office.id.invalid', `Office with identifier ${id} does not exist`, id);
const staffNotFound = (id: number) => new EntityNotFoundError('error.msg.staff.id.invalid', `Staff with identifier ${id} does not exist`, id);

const usernameTaken = (username: string) =>
  new DataIntegrityViolationError('error.msg.user.duplicate.username', `User with username ${username} already exists.`, 'username', username);

function duplicateUsername(err: unknown, username: string): unknown {
  return uniqueViolation(err) === 'app_user_username_unique' ? usernameTaken(username) : err;
}

/** Refuse a username another user (not deleted) has, ignoring case; the unique index backs it under races. */
async function checkUsernameFree(tx: TxHandle, username: string, exceptId?: number): Promise<void> {
  const [row] = await tx.query(
    "SELECT 1 FROM app_user WHERE lower(username) = lower($1) AND status <> 'DELETED' AND ($2::bigint IS NULL OR id <> $2)",
    [username, exceptId ?? null]
  );
  if (row) throw usernameTaken(username);
}

/** The office exists, and the staff member (if any) belongs to it. */
async function checkPlacement(officeId: number, staffId: number | undefined): Promise<void> {
  if (!(await lookupOffice(officeId))) throw officeNotFound(officeId);
  if (staffId === undefined) return;
  const staff = await lookupStaff(staffId);
  if (!staff || staff.officeId !== officeId) throw staffNotFound(staffId);
}

/** Every role exists, and the caller may hand out the special codes the newly given roles carry. */
async function checkRoles(tx: TxHandle, principal: Principal, roleIds: readonly number[], given: readonly number[] = roleIds): Promise<void> {
  const rows = await tx.query<{ id: string; special: string[] }>(
    `SELECT r.id, ARRAY(SELECT rp.permission_code FROM role_permission rp JOIN permission p ON p.code = rp.permission_code
                         WHERE rp.role_id = r.id AND p."grouping" = 'special') AS special
       FROM role r WHERE r.id = ANY($1::bigint[])`,
    [[...roleIds]]
  );
  const found = new Map(rows.map((r) => [Number(r.id), r.special]));
  for (const id of roleIds) {
    const special = found.get(id);
    if (!special) throw roleNotFound(id);
    if (!given.includes(id)) continue;
    const missing = special.find((code) => !hasPermission(principal.permissions, code));
    if (missing) throw new DomainRuleError('error.msg.permission.not.held', `Only a caller holding ${missing} may grant it`, missing);
  }
}

async function setRoles(tx: TxHandle, userId: number, roleIds: readonly number[]): Promise<void> {
  await tx.execute("DELETE FROM principal_role WHERE principal_type = 'USER' AND principal_id = $1", [String(userId)]);
  if (roleIds.length) {
    await tx.execute(
      "INSERT INTO principal_role (principal_type, principal_id, role_id) SELECT 'USER', $1, unnest($2::bigint[])",
      [String(userId), [...roleIds]]
    );
  }
  invalidateGrants();
}

const isSelf = (principal: Principal, userId: number) => principal.actorType === 'USER' && principal.actorId === String(userId);

// ---------------------------------------------------------------------------------------------- schemas

const id = z.number().int().positive();
const text = (max: number) => z.string().trim().min(1).max(max);
/** Fineract sends role ids as strings ("1") or numbers. */
const roleIdInput = z.union([id, z.string().regex(/^[1-9]\d{0,15}$/).transform(Number)]);
const roles = z
  .array(roleIdInput)
  .min(1)
  .transform((ids) => [...new Set(ids)].sort((a, b) => a - b));
const ARGON2ID = /^\$argon2id\$v=\d+\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/;

const fields = {
  username: z.string().trim().min(1).max(100).regex(/^\S+$/, { message: 'Usernames cannot contain spaces' }),
  firstname: text(100),
  lastname: text(100),
  email: z.string().trim().email().max(100),
  officeId: id,
  staffId: id,
  roles,
  passwordHash: z.string().regex(ARGON2ID),
  passwordNeverExpires: z.boolean(),
  sendPasswordToEmail: z.boolean(),
  /** Self-service users are not served: only false is accepted. */
  isSelfServiceUser: z.literal(false)
};

const passwordMissing = (ctx: z.RefinementCtx) =>
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ['password'],
    message: 'The parameter `password` is mandatory.',
    params: { fineractCode: 'validation.msg.user.password.cannot.be.blank' }
  });

// ---------------------------------------------------------------------------------------------- commands

const auditView = (u: AppUser) => ({
  username: u.username,
  firstname: u.firstname,
  lastname: u.lastname,
  email: u.email ?? null,
  officeId: u.officeId,
  staffId: u.staffId ?? null,
  roles: u.roleIds,
  passwordNeverExpires: u.passwordNeverExpires,
  hasPassword: u.hasPassword
});

function userEvent(ctx: CommandContext<unknown>, type: string, userId: number, data: Record<string, unknown> = {}): void {
  ctx.emit({ type, aggregate: { type: 'user', id: userId }, data: { userId, ...data } });
}

export const createUser = defineCommand({
  type: 'CREATE_USER',
  permission: 'CREATE_USER',
  resource: 'user',
  idempotency: 'optional',
  schema: z
    .object({
      username: fields.username,
      firstname: fields.firstname,
      lastname: fields.lastname,
      email: fields.email,
      officeId: fields.officeId,
      staffId: fields.staffId.nullable().optional(),
      roles: fields.roles,
      passwordHash: fields.passwordHash.optional(),
      sendPasswordToEmail: fields.sendPasswordToEmail.optional(),
      passwordNeverExpires: fields.passwordNeverExpires.optional(),
      isSelfServiceUser: fields.isSelfServiceUser.optional()
    })
    .strict()
    .superRefine((v, ctx) => {
      if (!v.passwordHash && !v.sendPasswordToEmail) passwordMissing(ctx);
    }),
  async handle(ctx) {
    const { tx, payload, audit, principal } = ctx;
    const staffId = payload.staffId ?? undefined;
    await checkPlacement(payload.officeId, staffId);
    await checkRoles(tx, principal, payload.roles);
    await checkUsernameFree(tx, payload.username);
    // With sendPasswordToEmail the user gets no password here: a set-password link follows the event.
    const passwordHash = payload.sendPasswordToEmail ? null : (payload.passwordHash ?? null);
    let userId: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO app_user (username, firstname, lastname, email, office_id, staff_id, password_hash, password_updated_at,
                               password_never_expires)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7::text IS NULL THEN NULL ELSE now() END, $8)
         RETURNING id`,
        [payload.username, payload.firstname, payload.lastname, payload.email, payload.officeId, staffId ?? null, passwordHash, payload.passwordNeverExpires ?? false]
      );
      userId = Number(row.id);
    } catch (err) {
      throw duplicateUsername(err, payload.username);
    }
    await setRoles(tx, userId, payload.roles);
    const created = await findUser(tx, userId);
    audit({ entity: 'app_user', entityId: userId, after: created ? auditView(created) : undefined });
    userEvent(ctx, 'user.created', userId, { officeId: payload.officeId, ...(payload.sendPasswordToEmail ? { sendPasswordToEmail: true } : {}) });
    return { result: { officeId: payload.officeId, resourceId: userId }, entity: 'app_user', entityId: userId };
  }
});

export const updateUser = defineCommand({
  type: 'UPDATE_USER',
  permission: 'UPDATE_USER',
  resource: 'user',
  idempotency: 'optional',
  schema: z
    .object({
      userId: id,
      username: fields.username.optional(),
      firstname: fields.firstname.optional(),
      lastname: fields.lastname.optional(),
      email: fields.email.optional(),
      officeId: fields.officeId.optional(),
      staffId: fields.staffId.nullable().optional(),
      roles: fields.roles.optional(),
      passwordHash: fields.passwordHash.optional(),
      passwordNeverExpires: fields.passwordNeverExpires.optional(),
      sendPasswordToEmail: fields.sendPasswordToEmail.optional(),
      isSelfServiceUser: fields.isSelfServiceUser.optional()
    })
    .strict(),
  async handle(ctx) {
    const { tx, payload, audit, principal } = ctx;
    const before = await findUser(tx, payload.userId, { lock: true });
    if (!before) throw userNotFound(payload.userId);

    const changes: Record<string, unknown> = {};
    for (const key of ['username', 'firstname', 'lastname', 'email', 'officeId', 'passwordNeverExpires'] as const) {
      const value = payload[key];
      if (value !== undefined && value !== (before[key] ?? null)) changes[key] = value;
    }
    const staffId = payload.staffId === undefined ? before.staffId : (payload.staffId ?? undefined);
    if (staffId !== before.staffId) changes.staffId = staffId ?? null;
    const officeId = payload.officeId ?? before.officeId;
    if ('username' in changes) await checkUsernameFree(tx, payload.username!, before.id);
    if ('officeId' in changes || 'staffId' in changes) await checkPlacement(officeId, staffId);

    const rolesChanged = payload.roles !== undefined && payload.roles.join(',') !== before.roleIds.join(',');
    if (rolesChanged) {
      if (isSelf(principal, before.id)) throw new DomainRuleError('error.msg.user.roles.of.self', 'A user cannot change its own roles', before.id);
      const added = payload.roles!.filter((r) => !before.roleIds.includes(r));
      await checkRoles(tx, principal, payload.roles!, added);
      changes.roles = payload.roles!.map(String);
    }
    const passwordChanged = payload.passwordHash !== undefined;

    if (Object.keys(changes).some((k) => k !== 'roles') || passwordChanged) {
      try {
        await tx.execute(
          `UPDATE app_user
              SET username = $2, firstname = $3, lastname = $4, email = $5, office_id = $6, staff_id = $7,
                  password_never_expires = $8,
                  password_hash = COALESCE($9, password_hash),
                  password_updated_at = CASE WHEN $9::text IS NULL THEN password_updated_at ELSE now() END,
                  updated_at = now()
            WHERE id = $1`,
          [
            before.id,
            payload.username ?? before.username,
            payload.firstname ?? before.firstname,
            payload.lastname ?? before.lastname,
            payload.email ?? before.email ?? null,
            officeId,
            staffId ?? null,
            payload.passwordNeverExpires ?? before.passwordNeverExpires,
            payload.passwordHash ?? null
          ]
        );
      } catch (err) {
        throw duplicateUsername(err, payload.username ?? before.username);
      }
    }
    if (rolesChanged) await setRoles(tx, before.id, payload.roles!);

    if (Object.keys(changes).length || passwordChanged) {
      const after = await findUser(tx, before.id);
      audit({ entity: 'app_user', entityId: before.id, before: auditView(before), after: after ? auditView(after) : undefined });
      userEvent(ctx, 'user.updated', before.id, {
        changed: [...Object.keys(changes), ...(passwordChanged ? ['password'] : [])].sort()
      });
    }
    return { result: { officeId, resourceId: before.id, changes }, entity: 'app_user', entityId: before.id };
  }
});

export const deleteUser = defineCommand({
  type: 'DELETE_USER',
  permission: 'DELETE_USER',
  resource: 'user',
  idempotency: 'optional',
  schema: z.object({ userId: id }).strict(),
  async handle(ctx) {
    const { tx, payload, audit, principal } = ctx;
    const before = await findUser(tx, payload.userId, { lock: true });
    if (!before) throw userNotFound(payload.userId);
    if (isSelf(principal, before.id)) throw new DomainRuleError('error.msg.user.delete.self', 'A user cannot delete itself', before.id);
    await tx.execute("UPDATE app_user SET status = 'DELETED', deleted_at = now(), updated_at = now() WHERE id = $1", [before.id]);
    await setRoles(tx, before.id, []);
    audit({ entity: 'app_user', entityId: before.id, before: auditView(before) });
    userEvent(ctx, 'user.deleted', before.id);
    return { result: { officeId: before.officeId, resourceId: before.id }, entity: 'app_user', entityId: before.id };
  }
});

export const USER_COMMANDS = [createUser, updateUser, deleteUser];
