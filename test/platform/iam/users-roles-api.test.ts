/**
 * P1 `/users`, `/roles` and `/audits` over HTTP, in Fineract's shapes (platform-core §6), through the
 * command bus: role and user rules, password handling (never in the command log), the guards against
 * granting oneself power, and the audit trail over command_log.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { AUDIT_ROUTES } from '../../../src/api/fineract/audits.js';
import { MAKERCHECKER_ROUTES } from '../../../src/api/fineract/makercheckers.js';
import { OFFICE_ROUTES, STAFF_ROUTES } from '../../../src/api/fineract/organisation.js';
import { PERMISSION_ROUTES } from '../../../src/api/fineract/permissions.js';
import { ROLE_ROUTES } from '../../../src/api/fineract/roles.js';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { USER_ROUTES } from '../../../src/api/fineract/users.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { verifyPassword } from '../../../src/platform/iam/passwords.js';
import { invalidateGrants } from '../../../src/platform/iam/permissions.js';
import type { ActorType } from '../../../src/platform/iam/principal.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { withTenantTx } from '../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';
import { principal } from '../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const PASSWORD = 'Correct-Horse-9-battery';

describe('IAM /users, /roles and /audits (P1)', function () {
  /** `X-Test-Actor`, `X-Test-Actor-Type`, `X-Test-Permissions` and `X-Test-Roles` (role ids) say who calls. */
  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({
        actorId: req.get('X-Test-Actor') ?? 'admin',
        actorType: (req.get('X-Test-Actor-Type') as ActorType | undefined) ?? 'SERVICE',
        permissions: permissions.split(',').filter(Boolean),
        roles: (req.get('X-Test-Roles') ?? '')
          .split(',')
          .filter(Boolean)
          .map((id) => ({ id: Number(id), name: `role ${id}`, description: null }))
      });
    }
    next();
  }

  const app = express()
    .use(express.json())
    .use(
      '/fineract-provider',
      createFineractRouter({
        authenticator: testAuthenticator,
        resources: [
          { path: '/offices', routes: OFFICE_ROUTES },
          { path: '/staff', routes: STAFF_ROUTES },
          { path: '/users', routes: USER_ROUTES },
          { path: '/roles', routes: ROLE_ROUTES },
          { path: '/audits', routes: AUDIT_ROUTES },
          { path: '/permissions', routes: PERMISSION_ROUTES },
          { path: '/makercheckers', routes: MAKERCHECKER_ROUTES }
        ]
      })
    );

  interface Caller {
    actor?: string;
    actorType?: ActorType;
    roles?: number[];
    key?: string;
  }
  const as = (permissions: string, who: Caller = {}) => {
    const headers = (r: request.Test) => {
      r.set('X-Test-Permissions', permissions)
        .set('X-Test-Actor', who.actor ?? 'admin')
        .set('X-Test-Actor-Type', who.actorType ?? 'SERVICE')
        .set('X-Test-Roles', (who.roles ?? []).join(','));
      if (who.key) r.set('Idempotency-Key', who.key);
      return r;
    };
    return {
      get: (path: string) => headers(request(app).get(`${API}${path}`)),
      post: (path: string, body: object = {}) => headers(request(app).post(`${API}${path}`)).send(body),
      put: (path: string, body: object) => headers(request(app).put(`${API}${path}`)).send(body),
      delete: (path: string) => headers(request(app).delete(`${API}${path}`))
    };
  };
  const admin = as('ALL_FUNCTIONS');
  const reader = as('ALL_FUNCTIONS_READ');
  const firstError = (res: request.Response) =>
    (res.body as { errors: Array<{ userMessageGlobalisationCode: string; parameterName?: string }> }).errors?.[0] ?? res.body;

  const newUser = (overrides: object = {}) => ({
    username: 'ada',
    firstname: 'Ada',
    lastname: 'Okafor',
    email: 'ada@example.com',
    officeId: 1,
    roles: ['2'],
    password: PASSWORD,
    repeatPassword: PASSWORD,
    sendPasswordToEmail: false,
    ...overrides
  });

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('/roles', function () {
    it('lists the baseline roles in Fineract shape', async function () {
      const res = await reader.get('/roles').expect(200);
      expect(res.body.map((r: { name: string }) => r.name)).to.deep.equal(['TENANT_ADMIN', 'AUDITOR', 'SERVICE_LENDING']);
      expect(res.body[1]).to.deep.equal({ id: 2, name: 'AUDITOR', description: 'Reads everything, including the audit log; changes nothing', disabled: false });
    });

    it('creates, updates and refuses duplicates and missing descriptions', async function () {
      const created = await admin.post('/roles', { name: 'OPS_OFFICER', description: 'Operations maker' }).expect(200);
      expect(created.body).to.deep.equal({ resourceId: 4 });

      const duplicate = await admin.post('/roles', { name: 'OPS_OFFICER', description: 'Again' }).expect(403);
      expect(firstError(duplicate).userMessageGlobalisationCode).to.equal('error.msg.role.duplicate.name');

      const missing = await admin.post('/roles', { name: 'NO_DESCRIPTION' }).expect(400);
      expect(firstError(missing).parameterName).to.equal('description');

      const updated = await admin.put('/roles/4', { description: 'Operations maker (reversals, waivers)' }).expect(200);
      expect(updated.body).to.deep.equal({ resourceId: 4, changes: { description: 'Operations maker (reversals, waivers)' } });
      expect((await reader.get('/roles/4').expect(200)).body).to.deep.equal({
        id: 4,
        name: 'OPS_OFFICER',
        description: 'Operations maker (reversals, waivers)',
        disabled: false
      });
      await reader.get('/roles/99').expect(404);
      await reader.get('/roles/abc').expect(404);
    });

    it('serves and changes a role’s permissions', async function () {
      const changed = await admin.put('/roles/4/permissions', { permissions: { READ_CLIENT: true, UPDATE_CLIENT: true, DELETE_CLIENT: false } }).expect(200);
      expect(changed.body).to.deep.equal({ resourceId: 4, changes: { permissions: { READ_CLIENT: true, UPDATE_CLIENT: true } } });

      const res = await reader.get('/roles/4/permissions').expect(200);
      expect(res.body).to.include({ id: 4, name: 'OPS_OFFICER', disabled: false });
      const selected = res.body.permissionUsageData.filter((p: { selected: boolean }) => p.selected).map((p: { code: string }) => p.code);
      expect(selected).to.deep.equal(['READ_CLIENT', 'UPDATE_CLIENT']);
      expect(res.body.permissionUsageData.find((p: { code: string }) => p.code === 'UPDATE_CLIENT')).to.deep.equal({
        grouping: 'portfolio',
        code: 'UPDATE_CLIENT',
        entityName: 'CLIENT',
        actionName: 'UPDATE',
        selected: true
      });

      const unknown = await admin.put('/roles/4/permissions', { permissions: { FLY_CLIENT: true } }).expect(404);
      expect(firstError(unknown).userMessageGlobalisationCode).to.equal('error.msg.permission.code.invalid');
    });

    it('lets only holders grant the special codes, and nobody change a role they hold', async function () {
      const tenantAdmin = as('ALL_FUNCTIONS_READ,PERMISSIONS_ROLE', { roles: [1] });
      const special = await tenantAdmin.put('/roles/4/permissions', { permissions: { ALL_FUNCTIONS: true } }).expect(403);
      expect(firstError(special).userMessageGlobalisationCode).to.equal('error.msg.permission.not.held');
      // ALL_FUNCTIONS_READ is held, so it may be granted.
      await tenantAdmin.put('/roles/4/permissions', { permissions: { ALL_FUNCTIONS_READ: true } }).expect(200);

      const own = await tenantAdmin.put('/roles/1/permissions', { permissions: { CREATE_LOAN: true } }).expect(403);
      expect(firstError(own).userMessageGlobalisationCode).to.equal('error.msg.role.permissions.of.own.role');
    });

    it('enables and disables, but not a role somebody holds; deletes only unheld roles', async function () {
      await admin.post('/roles/4?command=disable').expect(200, { resourceId: 4 });
      expect((await reader.get('/roles/4').expect(200)).body.disabled).to.equal(true);
      await admin.post('/roles/4?command=enable').expect(200, { resourceId: 4 });
      const bad = await admin.post('/roles/4?command=archive').expect(400);
      expect(firstError(bad).userMessageGlobalisationCode).to.equal('validation.msg.role.command.is.not.one.of.expected.enumerations');

      await getPool().query("INSERT INTO t_alpha.principal_role VALUES ('SERVICE', 'svc-ops', 4)");
      const disable = await admin.post('/roles/4?command=disable').expect(403);
      expect(firstError(disable).userMessageGlobalisationCode).to.equal('error.msg.role.associated.with.users.disabled');
      const del = await admin.delete('/roles/4').expect(403);
      expect(firstError(del).userMessageGlobalisationCode).to.equal('error.msg.role.associated.with.users.deleted');
      await getPool().query("DELETE FROM t_alpha.principal_role WHERE principal_id = 'svc-ops'");

      await admin.post('/roles', { name: 'TEMP', description: 'Short-lived' }).expect(200, { resourceId: 5 });
      await admin.delete('/roles/5').expect(200, { resourceId: 5 });
      await reader.get('/roles/5').expect(404);
    });

    it('needs READ_ROLE to read and the command permission to write', async function () {
      await as('READ_CLIENT').get('/roles').expect(403);
      await as('READ_ROLE').post('/roles', { name: 'X', description: 'Y' }).expect(403);
    });
  });

  describe('/users', function () {
    let lagos: number;
    let lagosStaff: number;
    let headStaff: number;

    before(async function () {
      lagos = (await admin.post('/offices', { name: 'Lagos', parentId: 1, openingDate: '2027-01-04', dateFormat: 'yyyy-MM-dd', locale: 'en' }).expect(200)).body.resourceId;
      lagosStaff = (await admin.post('/staff', { officeId: lagos, firstname: 'Bola', lastname: 'Ade' }).expect(200)).body.resourceId;
      headStaff = (await admin.post('/staff', { officeId: 1, firstname: 'Chi', lastname: 'Eze' }).expect(200)).body.resourceId;
    });

    it('creates a user without the password ever reaching the command log', async function () {
      const res = await admin.post('/users', newUser({ staffId: headStaff })).expect(200);
      expect(res.body).to.deep.equal({ officeId: 1, resourceId: 1 });

      const user = await reader.get('/users/1').expect(200);
      expect(user.body).to.deep.equal({
        id: 1,
        username: 'ada',
        officeId: 1,
        officeName: 'Head Office',
        firstname: 'Ada',
        lastname: 'Okafor',
        email: 'ada@example.com',
        passwordNeverExpires: false,
        staff: {
          id: headStaff,
          firstname: 'Chi',
          lastname: 'Eze',
          displayName: 'Eze, Chi',
          officeId: 1,
          officeName: 'Head Office',
          isLoanOfficer: false,
          isActive: true
        },
        selectedRoles: [{ id: 2, name: 'AUDITOR', description: 'Reads everything, including the audit log; changes nothing', disabled: false }],
        availableRoles: (await reader.get('/roles').expect(200)).body.filter((r: { id: number }) => r.id !== 2),
        isSelfServiceUser: false
      });

      const { rows } = await getPool().query<{ payload: string; hash: string }>(
        "SELECT c.payload_canonical::text AS payload, u.password_hash AS hash FROM t_alpha.command_log c, t_alpha.app_user u WHERE c.type = 'CREATE_USER' AND u.id = 1"
      );
      expect(rows[0].payload).to.not.include(PASSWORD);
      expect(rows[0].payload).to.include('"passwordHash"');
      expect(await verifyPassword(PASSWORD, rows[0].hash)).to.equal(true);
      const roles = await getPool().query("SELECT role_id FROM t_alpha.principal_role WHERE principal_type = 'USER' AND principal_id = '1'");
      expect(roles.rows.map((r) => Number(r.role_id))).to.deep.equal([2]);
    });

    it('checks the password: present, repeated and meeting the policy; never sent as a hash', async function () {
      const mismatch = await admin.post('/users', newUser({ username: 'bo', repeatPassword: 'Other-Horse-9-battery' })).expect(400);
      expect(firstError(mismatch).userMessageGlobalisationCode).to.equal('validation.msg.user.password.not.equal.to.repeatPassword');
      const weak = await admin.post('/users', newUser({ username: 'bo', password: 'password', repeatPassword: 'password' })).expect(400);
      expect(firstError(weak).userMessageGlobalisationCode).to.equal('validation.msg.user.password.does.not.match.regexp');
      const containsName = await admin.post('/users', newUser({ username: 'horse', password: 'My-Horse-Is-9', repeatPassword: 'My-Horse-Is-9' })).expect(400);
      expect(firstError(containsName).userMessageGlobalisationCode).to.equal('validation.msg.user.password.does.not.match.regexp');
      const missing = await admin.post('/users', newUser({ username: 'bo', password: undefined, repeatPassword: undefined })).expect(400);
      expect(firstError(missing)).to.include({ userMessageGlobalisationCode: 'validation.msg.user.password.cannot.be.blank', parameterName: 'password' });
      const smuggled = await admin.post('/users', newUser({ username: 'bo', passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2g' })).expect(400);
      expect(firstError(smuggled).userMessageGlobalisationCode).to.equal('error.msg.parameter.unsupported');
    });

    it('creates a user with sendPasswordToEmail and no password, announcing it in the event', async function () {
      const res = await admin.post('/users', newUser({ username: 'Bola', password: undefined, repeatPassword: undefined, sendPasswordToEmail: true, officeId: lagos, staffId: lagosStaff })).expect(200);
      expect(res.body).to.deep.equal({ officeId: lagos, resourceId: 2 });
      const { rows } = await getPool().query("SELECT password_hash FROM t_alpha.app_user WHERE id = 2");
      expect(rows[0].password_hash).to.equal(null);
      const event = await getPool().query("SELECT payload FROM t_alpha.outbox_event WHERE type = 'user.created' ORDER BY id DESC LIMIT 1");
      expect(event.rows[0].payload).to.deep.equal({ userId: 2, officeId: lagos, sendPasswordToEmail: true });
    });

    it('refuses duplicate usernames (ignoring case), unknown offices and roles, and staff of another office', async function () {
      const dup = await admin.post('/users', newUser({ username: 'ADA' })).expect(403);
      expect(firstError(dup).userMessageGlobalisationCode).to.equal('error.msg.user.duplicate.username');
      const office = await admin.post('/users', newUser({ username: 'cy', officeId: 99 })).expect(404);
      expect(firstError(office).userMessageGlobalisationCode).to.equal('error.msg.office.id.invalid');
      const role = await admin.post('/users', newUser({ username: 'cy', roles: [99] })).expect(404);
      expect(firstError(role).userMessageGlobalisationCode).to.equal('error.msg.role.id.invalid');
      const staff = await admin.post('/users', newUser({ username: 'cy', staffId: lagosStaff })).expect(404);
      expect(firstError(staff).userMessageGlobalisationCode).to.equal('error.msg.staff.id.invalid');
      const noRoles = await admin.post('/users', newUser({ username: 'cy', roles: [] })).expect(400);
      expect(firstError(noRoles).parameterName).to.equal('roles');
      const selfService = await admin.post('/users', newUser({ username: 'cy', isSelfServiceUser: true })).expect(400);
      expect(firstError(selfService).parameterName).to.equal('isSelfServiceUser');
    });

    it('answers an idempotent retry that carries a password from the first run', async function () {
      const caller = as('ALL_FUNCTIONS', { key: 'create-dee-1' });
      const first = await caller.post('/users', newUser({ username: 'dee' })).expect(200);
      const again = await caller.post('/users', newUser({ username: 'dee' })).expect(200);
      expect(again.body).to.deep.equal(first.body);
      expect(again.get('x-served-from-cache')).to.equal('true');
    });

    it('updates fields, roles, staff and password, reporting the changes but never the password', async function () {
      const res = await admin.put('/users/1', { firstname: 'Adaeze', roles: ['1', '2'], staffId: null, password: 'New-Horse-77-battery', repeatPassword: 'New-Horse-77-battery' }).expect(200);
      expect(res.body).to.deep.equal({ officeId: 1, resourceId: 1, changes: { firstname: 'Adaeze', staffId: null, roles: ['1', '2'] } });
      const user = (await reader.get('/users/1').expect(200)).body;
      expect(user.firstname).to.equal('Adaeze');
      expect(user.staff).to.equal(undefined);
      expect(user.selectedRoles.map((r: { id: number }) => r.id)).to.deep.equal([1, 2]);
      const { rows } = await getPool().query('SELECT password_hash FROM t_alpha.app_user WHERE id = 1');
      expect(await verifyPassword('New-Horse-77-battery', rows[0].password_hash)).to.equal(true);

      const moved = await admin.put('/users/1', { officeId: lagos }).expect(200);
      expect(moved.body.changes).to.deep.equal({ officeId: lagos });
      const wrongStaff = await admin.put('/users/1', { staffId: headStaff }).expect(404);
      expect(firstError(wrongStaff).userMessageGlobalisationCode).to.equal('error.msg.staff.id.invalid');
      await admin.put('/users/99', { firstname: 'X' }).expect(404);
    });

    it('lets only holders give roles carrying special codes, and no user change its own roles or delete itself', async function () {
      await admin.put('/roles/3/permissions', { permissions: { CHECKER_SUPER_USER: true } }).expect(200);
      const tenantAdmin = as('ALL_FUNCTIONS_READ,UPDATE_USER,DELETE_USER');
      const special = await tenantAdmin.put('/users/2', { roles: ['2', '3'] }).expect(403);
      expect(firstError(special).userMessageGlobalisationCode).to.equal('error.msg.permission.not.held');

      const self = as('ALL_FUNCTIONS', { actor: '2', actorType: 'USER' });
      const roles = await self.put('/users/2', { roles: ['1'] }).expect(403);
      expect(firstError(roles).userMessageGlobalisationCode).to.equal('error.msg.user.roles.of.self');
      await self.put('/users/2', { firstname: 'Bolanle' }).expect(200);
      const del = await self.delete('/users/2').expect(403);
      expect(firstError(del).userMessageGlobalisationCode).to.equal('error.msg.user.delete.self');
    });

    it('lists users and serves the template', async function () {
      const list = await reader.get('/users').expect(200);
      expect(list.body.map((u: { username: string }) => u.username)).to.deep.equal(['ada', 'Bola', 'dee']);
      expect(list.body[1]).to.include({ officeId: lagos, officeName: 'Lagos' });
      expect(list.body[1].staff).to.include({ id: lagosStaff, displayName: 'Ade, Bola' });

      const template = await reader.get('/users/template').expect(200);
      expect(template.body.availableOffices.map((o: { name: string }) => o.name)).to.have.members(['Head Office', 'Lagos']);
      expect(template.body.availableRoles.map((r: { name: string }) => r.name)).to.include('AUDITOR');
      expect(template.body.selfServiceRoles).to.deep.equal([]);
    });

    it('deletes softly: the user disappears, loses its roles and frees its username', async function () {
      await admin.delete('/users/3').expect(200, { officeId: 1, resourceId: 3 });
      await reader.get('/users/3').expect(404);
      const { rows } = await getPool().query("SELECT status FROM t_alpha.app_user WHERE id = 3");
      expect(rows[0].status).to.equal('DELETED');
      const held = await getPool().query("SELECT 1 FROM t_alpha.principal_role WHERE principal_type = 'USER' AND principal_id = '3'");
      expect(held.rowCount).to.equal(0);
      await admin.post('/users', newUser({ username: 'DEE' })).expect(200, { officeId: 1, resourceId: 4 });
      // The tenant role may not remove user rows: deletion is always soft.
      let refused: unknown;
      try {
        await withTenantTx('alpha', (tx) => tx.execute('DELETE FROM app_user WHERE id = 3'));
      } catch (err) {
        refused = err;
      }
      expect(String(refused)).to.match(/permission denied/);
    });

    it('needs READ_USER to read', async function () {
      await as('READ_ROLE').get('/users').expect(403);
      await as('READ_ROLE').get('/users/template').expect(403);
    });
  });

  describe('/audits', function () {
    it('lists the command log newest first, with Fineract’s fields and secrets redacted', async function () {
      const res = await reader.get('/audits?actionName=create&entityName=user&processingResult=1').expect(200);
      const created = res.body as Array<Record<string, unknown>>;
      expect(created.map((a) => a.resourceId)).to.deep.equal([4, 3, 2, 1]);
      const first = created[created.length - 1];
      expect(first).to.include({ actionName: 'CREATE', entityName: 'USER', resourceId: 1, maker: 'admin', processingResult: 'Processed' });
      expect(first.madeOnDate).to.match(/^\d{4}-\d{2}-\d{2}T/);
      const input = JSON.parse(first.commandAsJson as string);
      expect(input).to.include({ username: 'ada', passwordHash: '********' });
      expect(first.commandAsJson).to.not.include('argon2');
    });

    it('pages, filters and sorts', async function () {
      const page = await reader.get('/audits?paged=true&limit=2&offset=0&entityName=ROLE&orderBy=id&sortOrder=ASC').expect(200);
      expect(page.body.totalFilteredRecords).to.be.greaterThan(2);
      expect(page.body.pageItems).to.have.length(2);
      expect(page.body.pageItems[0].actionName).to.equal('CREATE');

      const refused = await reader.get('/audits?processingResult=5&entityName=ROLE').expect(200);
      expect(refused.body.length).to.be.greaterThan(0);
      expect(refused.body.every((a: { processingResult: string }) => a.processingResult === 'Error')).to.equal(true);

      const byResource = await reader.get('/audits?entityName=ROLE&resourceId=4').expect(200);
      expect(byResource.body.every((a: { resourceId: number }) => a.resourceId === 4)).to.equal(true);

      const bad = await reader.get('/audits?processingResult=9').expect(400);
      expect(firstError(bad).userMessageGlobalisationCode).to.equal('validation.msg.audit.processingResult.is.not.one.of.expected.enumerations');
      await reader.get('/audits?limit=5000').expect(400);
      await reader.get('/audits?orderBy=password').expect(400);
      await reader.get('/audits?makerDateTimeFrom=yesterday').expect(400);
    });

    it('shows one entry with its entity changes and its error', async function () {
      const list = await reader.get('/audits?actionName=UPDATE&entityName=USER&resourceId=1&processingResult=1&sortOrder=ASC').expect(200);
      const detail = await reader.get(`/audits/${list.body[0].id}`).expect(200);
      expect(detail.body.changes).to.have.length(1);
      expect(detail.body.changes[0]).to.include({ entity: 'app_user', entityId: 1 });
      expect(detail.body.changes[0].before).to.include({ firstname: 'Ada', hasPassword: true });
      expect(detail.body.changes[0].after).to.include({ firstname: 'Adaeze' });
      expect(JSON.stringify(detail.body)).to.not.include('argon2');

      const failed = await reader.get('/audits?processingResult=5&actionName=CREATE&entityName=ROLE').expect(200);
      const failure = await reader.get(`/audits/${failed.body[0].id}`).expect(200);
      expect(failure.body.processingResult).to.equal('Error');
      expect(failure.body.error).to.be.an('object');

      await reader.get('/audits/999999').expect(404);
    });

    it('serves the search template with users and processing results', async function () {
      const res = await reader.get('/audits/searchtemplate').expect(200);
      expect(res.body.appUsers.map((u: { username: string }) => u.username)).to.deep.equal(['ada', 'Bola', 'DEE']);
      expect(res.body.actionNames).to.include.members(['CREATE', 'PERMISSIONS', 'DISABLE']);
      expect(res.body.actionNames).to.not.include('READ');
      expect(res.body.entityNames).to.include.members(['USER', 'ROLE']);
      expect(res.body.processingResults[0]).to.deep.equal({ id: 1, code: 'processingResultType.processed', value: 'Processed' });
    });

    it('records maker-checker decisions with maker and checker', async function () {
      // Approval runs as the maker with the maker's own grants, so the maker needs a real role.
      const { rows } = await getPool().query<{ id: string }>("INSERT INTO t_alpha.role (name) VALUES ('ROLE_MAKERS') RETURNING id");
      await getPool().query("INSERT INTO t_alpha.role_permission VALUES ($1, 'CREATE_ROLE')", [rows[0].id]);
      await getPool().query("INSERT INTO t_alpha.principal_role VALUES ('SERVICE', 'maker', $1)", [rows[0].id]);
      invalidateGrants();
      await admin.put('/permissions', { permissions: { CREATE_ROLE: true } }).expect(200);
      const held = await as('CREATE_ROLE', { actor: 'maker' }).post('/roles', { name: 'HELD', description: 'Needs a checker' }).expect(200);
      const auditId = held.body.commandId as number;
      const pending = await reader.get(`/audits/${auditId}`).expect(200);
      expect(pending.body).to.include({ processingResult: 'Awaiting Approval', maker: 'maker' });

      await as('CREATE_ROLE_CHECKER', { actor: 'checker' }).post(`/makercheckers/${auditId}?command=approve`).expect(200);
      const decided = await reader.get('/audits?actionName=CREATE&entityName=ROLE&sortOrder=DESC&limit=1').expect(200);
      expect(decided.body[0]).to.include({ maker: 'maker', checker: 'checker', processingResult: 'Processed', heldAuditId: auditId });
      expect(decided.body[0].checkedOnDate).to.match(/^\d{4}-\d{2}-\d{2}T/);
      await admin.put('/permissions', { permissions: { CREATE_ROLE: false } }).expect(200);
    });

    it('needs READ_AUDIT', async function () {
      await as('READ_USER').get('/audits').expect(403);
      await as('READ_AUDIT').get('/audits?limit=1').expect(200);
    });
  });
});
