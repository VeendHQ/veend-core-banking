/**
 * The chart of accounts over HTTP (05-modules/accounting.md FR-ACC-01/02, P3): the default template,
 * GET/POST/PUT/DELETE /glaccounts and the template, in Fineract's shapes, through the command bus and the
 * kernel role. Product mappings' use of accounts is tested with loan products (capabilities/lending).
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { GL_ACCOUNT_ROUTES } from '../../../../src/api/fineract/glaccounts.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { provisionTenant, tenantInputProblems } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';

type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string; parameterName?: string }> };

describe('kernel/accounting chart of accounts over HTTP (P3)', function () {
  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({ actorId: 'admin', tenantKey: req.get('X-Test-Tenant') ?? 'alpha', permissions: permissions.split(',').filter(Boolean) });
    }
    next();
  }

  const app = express()
    .use(express.json())
    .use('/fineract-provider', createFineractRouter({ authenticator: testAuthenticator, resources: [{ path: '/glaccounts', routes: GL_ACCOUNT_ROUTES }] }));

  const as = (permissions: string, tenant = 'alpha') => ({
    get: (path: string) => request(app).get(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Tenant', tenant).set('Fineract-Platform-TenantId', tenant),
    post: (path: string, body: object = {}) =>
      request(app).post(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Tenant', tenant).set('Fineract-Platform-TenantId', tenant).send(body),
    put: (path: string, body: object) =>
      request(app).put(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Tenant', tenant).set('Fineract-Platform-TenantId', tenant).send(body),
    delete: (path: string) => request(app).delete(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Tenant', tenant).set('Fineract-Platform-TenantId', tenant)
  });
  const admin = as('ALL_FUNCTIONS');
  const reader = as('READ_GLACCOUNT');
  const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode;

  /** A detail account under a header, as a Fineract client sends it. */
  const account = (overrides: object = {}) => ({ name: 'Bank: collections', glCode: '11300', parentId: 2, type: 1, usage: 1, manualEntriesAllowed: true, ...overrides });

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    await provisionTenant({ key: 'migrated', name: 'Migrated', coaTemplate: 'none' });
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('the default template (FR-ACC-02)', function () {
    it('seeds a detail account of the right type at each GL id veend-tenant maps products to', async function () {
      const accounts = (await reader.get('/glaccounts').expect(200)).body as Array<{ id: number; type: { value: string }; usage: { value: string } }>;
      const byId = new Map(accounts.map((a) => [a.id, a]));
      const expected: Record<number, string> = { 5: 'ASSET', 6: 'ASSET', 7: 'ASSET', 8: 'ASSET', 9: 'ASSET', 10: 'ASSET', 19: 'LIABILITY', 24: 'EXPENSE', 30: 'INCOME', 31: 'INCOME', 32: 'INCOME', 33: 'INCOME' };
      for (const [id, type] of Object.entries(expected)) {
        expect(byId.get(Number(id))?.type.value, `GL ${id}`).to.equal(type);
        expect(byId.get(Number(id))?.usage.value, `GL ${id}`).to.equal('DETAIL');
      }
    });

    it('gives a tenant provisioned with coaTemplate none an empty chart', async function () {
      expect((await as('READ_GLACCOUNT', 'migrated').get('/glaccounts').expect(200)).body).to.deep.equal([]);
    });

    it('refuses templates it does not know', function () {
      expect(tenantInputProblems({ key: 'beta', name: 'Beta', coaTemplate: 'mfb-standard' }).map((p) => `${p.parameter}.${p.code}`)).to.deep.equal([
        'coaTemplate.is.not.one.of.expected.enumerations'
      ]);
    });
  });

  describe('reads', function () {
    it('serves an account in Fineract\'s shape, decorated by depth', async function () {
      const a = (await reader.get('/glaccounts/9').expect(200)).body;
      expect(a).to.deep.equal({
        id: 9,
        name: 'Loan portfolio',
        parentId: 3,
        glCode: '12100',
        disabled: false,
        manualEntriesAllowed: false,
        type: { id: 1, code: 'accountType.asset', value: 'ASSET' },
        usage: { id: 1, code: 'accountUsage.detail', value: 'DETAIL' },
        nameDecorated: '........Loan portfolio',
        tagId: { id: 0 }
      });
      expect((await reader.get('/glaccounts/1').expect(200)).body).to.include({ nameDecorated: 'Assets' });
      expect((await reader.get('/glaccounts/9?fetchRunningBalance=true').expect(200)).body).to.include({ organizationRunningBalance: 0 });
    });

    it('filters by type, usage, search text and flags, ordered by GL code', async function () {
      const income = (await reader.get('/glaccounts?type=4&usage=1').expect(200)).body as Array<{ glCode: string }>;
      expect(income.map((a) => a.glCode)).to.deep.equal(['41000', '42000', '43000', '44000', '45000']);
      const found = (await reader.get('/glaccounts?searchParam=receiv').expect(200)).body as Array<{ id: number }>;
      expect(found.map((a) => a.id)).to.deep.equal([6, 7, 10]);
      const headers = (await reader.get('/glaccounts?usage=2&manualEntriesAllowed=false').expect(200)).body as unknown[];
      expect(headers.length).to.be.greaterThan(4);
      expect(firstCode(await reader.get('/glaccounts?type=9').expect(403))).to.equal('error.msg.glaccount.usage.invalid');
    });

    it('serves the template with header options per type, and with an account on ?template=true', async function () {
      const t = (await reader.get('/glaccounts/template?type=4').expect(200)).body;
      expect(t).to.include({ disabled: false, manualEntriesAllowed: true });
      expect(t.type).to.include({ id: 4, value: 'INCOME' });
      expect(t.usage).to.include({ id: 1, value: 'DETAIL' });
      expect(t.accountTypeOptions).to.have.length(5);
      expect(t.usageOptions).to.have.length(2);
      expect(t.incomeHeaderAccountOptions.map((o: { id: number }) => o.id)).to.deep.equal([29]);
      expect(t.allowedIncomeTagOptions).to.deep.equal([]);
      const withTemplate = (await reader.get('/glaccounts/9?template=true').expect(200)).body;
      expect(withTemplate).to.include({ id: 9 });
      expect(withTemplate.assetHeaderAccountOptions.map((o: { id: number }) => o.id)).to.include.members([1, 2, 3, 4]);
    });

    it('answers 404 for an unknown account and 403 without READ_GLACCOUNT', async function () {
      expect(firstCode(await reader.get('/glaccounts/999').expect(404))).to.equal('error.msg.glaccount.id.invalid');
      await as('READ_LOANPRODUCT').get('/glaccounts').expect(403);
    });
  });

  describe('writes', function () {
    it('creates an account under a header and reads it back', async function () {
      const res = await admin.post('/glaccounts', account({ description: 'Collections bank account' })).expect(200);
      const created = (await reader.get(`/glaccounts/${res.body.resourceId}`).expect(200)).body;
      expect(created).to.include({ name: 'Bank: collections', glCode: '11300', parentId: 2, description: 'Collections bank account', nameDecorated: '........Bank: collections' });
      expect(res.body.resourceId).to.be.greaterThan(35);
    });

    it('refuses missing fields, a duplicate GL code and an out-of-range type with Fineract\'s codes', async function () {
      const blank = await admin.post('/glaccounts', { type: 1 }).expect(400);
      expect((blank.body as ErrorBody).errors!.map((e) => e.userMessageGlobalisationCode)).to.include.members([
        'validation.msg.GLAccount.name.cannot.be.blank',
        'validation.msg.GLAccount.glCode.cannot.be.blank',
        'validation.msg.GLAccount.usage.cannot.be.blank',
        'validation.msg.GLAccount.manualEntriesAllowed.cannot.be.blank'
      ]);
      expect(firstCode(await admin.post('/glaccounts', account({ glCode: '12100' })).expect(403))).to.equal('error.msg.glaccount.glcode.duplicate');
      expect(firstCode(await admin.post('/glaccounts', account({ glCode: '11301', type: 7 })).expect(400))).to.equal('validation.msg.GLAccount.type.is.not.within.expected.range');
      expect(firstCode(await admin.post('/glaccounts', account({ glCode: '11301', unknown: 1 })).expect(400))).to.equal('error.msg.parameter.unsupported');
    });

    it('keeps the tree sound: a header parent of the same type, no cycles', async function () {
      expect(firstCode(await admin.post('/glaccounts', account({ glCode: '11302', parentId: 5 })).expect(403))).to.equal('error.msg.glaccount.parent.invalid');
      expect(firstCode(await admin.post('/glaccounts', account({ glCode: '11303', parentId: 14 })).expect(403))).to.equal('error.msg.glaccount.parent.type.mismatch');
      expect(firstCode(await admin.post('/glaccounts', account({ glCode: '11304', parentId: 999 })).expect(404))).to.equal('error.msg.glaccount.id.invalid');
      expect(firstCode(await admin.put('/glaccounts/2', { parentId: 2 }).expect(403))).to.equal('error.msg.glaccount.id.and.parentid.must.not.same');
      // Assets (1) under its own sub-header Cash and bank balances (2).
      expect(firstCode(await admin.put('/glaccounts/1', { parentId: 2 }).expect(403))).to.equal('error.msg.glaccount.parent.is.descendant');
      expect(firstCode(await admin.put('/glaccounts/2', { usage: 1 }).expect(403))).to.equal('error.msg.glaccount.header.has.children');
      expect(firstCode(await admin.put('/glaccounts/2', { type: 2 }).expect(403))).to.equal('error.msg.glaccount.parent.type.mismatch');
      expect(firstCode(await admin.put('/glaccounts/14', { type: 1 }).expect(403))).to.equal('error.msg.glaccount.type.cannot.change.has.children');
      expect(firstCode(await admin.post('/glaccounts', account({ glCode: '11305', tagId: 3 })).expect(404))).to.equal('error.msg.codevalue.id.invalid');
    });

    it('moves a header with its sub-accounts, recomputing their paths', async function () {
      const header = (await admin.post('/glaccounts', { name: 'Short-term investments', glCode: '14000', parentId: 1, type: 1, usage: 2, manualEntriesAllowed: false }).expect(200)).body.resourceId;
      const detail = (await admin.post('/glaccounts', account({ name: 'Treasury bills', glCode: '14100', parentId: header })).expect(200)).body.resourceId;
      expect((await reader.get(`/glaccounts/${detail}`).expect(200)).body.nameDecorated).to.equal('........Treasury bills');
      const moved = await admin.put(`/glaccounts/${header}`, { parentId: 4 }).expect(200);
      expect(moved.body.changes).to.deep.equal({ parentId: 4 });
      expect((await reader.get(`/glaccounts/${detail}`).expect(200)).body.nameDecorated).to.equal('............Treasury bills');
      await admin.put(`/glaccounts/${header}`, { parentId: null }).expect(200);
      expect((await reader.get(`/glaccounts/${header}`).expect(200)).body).to.not.have.property('parentId');
      expect((await reader.get(`/glaccounts/${detail}`).expect(200)).body.nameDecorated).to.equal('....Treasury bills');
    });

    it('updates only what changed and reports it', async function () {
      const res = await admin.put('/glaccounts/34', { name: 'Other income', description: 'Sundry income', manualEntriesAllowed: true }).expect(200);
      expect(res.body.changes).to.deep.equal({ description: 'Sundry income' });
      expect(firstCode(await admin.put('/glaccounts/34', {}).expect(400))).to.equal('validation.msg.GLAccount.no.parameters.for.update');
      const disabled = await admin.put('/glaccounts/34', { disabled: true }).expect(200);
      expect(disabled.body.changes).to.deep.equal({ disabled: true });
      expect(((await reader.get('/glaccounts?disabled=true').expect(200)).body as Array<{ id: number }>).map((a) => a.id)).to.deep.equal([34]);
    });

    it('deletes a leaf account, never a header with sub-accounts', async function () {
      const id = (await admin.post('/glaccounts', account({ name: 'Petty cash', glCode: '11400' })).expect(200)).body.resourceId;
      await admin.delete(`/glaccounts/${id}`).expect(200);
      await reader.get(`/glaccounts/${id}`).expect(404);
      expect(firstCode(await admin.delete('/glaccounts/2').expect(403))).to.equal('error.msg.glaccount.glcode.invalid.delete.has.children');
    });

    it('needs CREATE/UPDATE/DELETE_GLACCOUNT', async function () {
      await reader.post('/glaccounts', account({ glCode: '11500' })).expect(403);
      await as('CREATE_GLACCOUNT').post('/glaccounts', account({ glCode: '11500' })).expect(200);
      await reader.put('/glaccounts/34', { name: 'x' }).expect(403);
      await reader.delete('/glaccounts/34').expect(403);
    });
  });
});
