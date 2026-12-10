/**
 * P1 maker-checker over HTTP: Fineract's `/permissions` (maker-checker configuration) and `/makercheckers`
 * (the checker inbox), in Fineract's shapes (ADR-012; platform-core §6).
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { commandRoute } from '../../../src/api/fineract/commands.js';
import { makerCheckerRoutes } from '../../../src/api/fineract/makercheckers.js';
import { PERMISSION_ROUTES } from '../../../src/api/fineract/permissions.js';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { CommandBus } from '../../../src/platform/commands/index.js';
import { invalidateGrants } from '../../../src/platform/iam/permissions.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';
import { createWidgetTable, principal, widgetRegistry, type Probe } from '../commands/fixtures.js';

const API = '/fineract-provider/api/v1';

describe('api/fineract /permissions and /makercheckers (P1)', function () {
  const probe: Probe = { runs: 0 };
  const registry = widgetRegistry(probe);
  const bus = new CommandBus(registry);

  /** Stand-in authenticator: `X-Test-Actor` and `X-Test-Permissions` say who calls. */
  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({ actorId: req.get('X-Test-Actor') ?? 'svc', permissions: permissions.split(',').filter(Boolean) });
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
          { path: '/widgets', routes: [commandRoute({ method: 'post', path: '/', command: 'CREATE_WIDGET', registry, bus })] },
          { path: '/permissions', routes: PERMISSION_ROUTES },
          { path: '/makercheckers', routes: makerCheckerRoutes({ bus }) }
        ]
      })
    );

  const as = (actor: string, permissions: string) => ({
    get: (path: string) => request(app).get(`${API}${path}`).set('X-Test-Actor', actor).set('X-Test-Permissions', permissions),
    post: (path: string, body: object = {}) => request(app).post(`${API}${path}`).set('X-Test-Actor', actor).set('X-Test-Permissions', permissions).send(body),
    put: (path: string, body: object) => request(app).put(`${API}${path}`).set('X-Test-Actor', actor).set('X-Test-Permissions', permissions).send(body),
    delete: (path: string) => request(app).delete(`${API}${path}`).set('X-Test-Actor', actor).set('X-Test-Permissions', permissions)
  });
  const admin = as('admin', 'ALL_FUNCTIONS');
  const maker = as('maker', 'CREATE_CLIENT');
  const checker = as('checker', 'CREATE_CLIENT_CHECKER');

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    await createWidgetTable(getPool());
    const { rows } = await getPool().query<{ id: string }>("INSERT INTO t_alpha.role (name) VALUES ('MAKERS') RETURNING id");
    await getPool().query("INSERT INTO t_alpha.role_permission VALUES ($1, 'CREATE_CLIENT')", [rows[0].id]);
    await getPool().query("INSERT INTO t_alpha.principal_role VALUES ('SERVICE', 'maker', $1)", [rows[0].id]);
    invalidateGrants();
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('/permissions', function () {
    it('lists permissions without the checker codes, and the maker-checkable ones with their setting', async function () {
      const all = await admin.get('/permissions').expect(200);
      const codes = (all.body as Array<{ code: string; selected: boolean }>).map((p) => p.code);
      expect(codes).to.include.members(['READ_CLIENT', 'CREATE_CLIENT', 'ALL_FUNCTIONS']);
      expect(codes.filter((c) => c.endsWith('_CHECKER'))).to.deep.equal([]);
      expect(all.body[0]).to.have.keys(['grouping', 'code', 'entityName', 'actionName', 'selected'].filter((k) => k in all.body[0]));

      const mc = await admin.get('/permissions?makerCheckerable=true').expect(200);
      const entry = (mc.body as Array<Record<string, unknown>>).find((p) => p.code === 'CREATE_CLIENT');
      expect(entry).to.deep.equal({ grouping: 'portfolio', code: 'CREATE_CLIENT', entityName: 'CLIENT', actionName: 'CREATE', selected: false });
      const mcCodes = (mc.body as Array<{ code: string }>).map((p) => p.code);
      expect(mcCodes).to.include('UPDATE_PERMISSION').and.not.include.members(['READ_CLIENT', 'CREATE_CLIENT_CHECKER', 'ALL_FUNCTIONS']);
    });

    it('needs READ_PERMISSION to read and UPDATE_PERMISSION to change', async function () {
      await maker.get('/permissions').expect(403);
      await as('reader', 'READ_PERMISSION').put('/permissions', { permissions: { CREATE_CLIENT: true } }).expect(403);
    });

    it('enables and disables maker-checker, and sets thresholds [Extension], answering with what changed', async function () {
      const on = await admin
        .put('/permissions', { permissions: { CREATE_CLIENT: true, REPAYMENT_LOAN: true }, makerCheckerThresholds: { REPAYMENT_LOAN: { amount: 50000.5, currency: 'NGN' } } })
        .expect(200);
      expect(on.body).to.deep.equal({
        changes: { permissions: { CREATE_CLIENT: true, REPAYMENT_LOAN: true }, makerCheckerThresholds: { REPAYMENT_LOAN: { amount: 50000.5, currency: 'NGN' } } }
      });
      const same = await admin.put('/permissions', { permissions: { CREATE_CLIENT: true } }).expect(200);
      expect(same.body).to.deep.equal({});

      const mc = await admin.get('/permissions?makerCheckerable=true').expect(200);
      const repayment = (mc.body as Array<Record<string, unknown>>).find((p) => p.code === 'REPAYMENT_LOAN');
      expect(repayment).to.include({ selected: true }).and.to.have.deep.property('makerCheckerThreshold', { amount: 50000.5, currency: 'NGN' });

      const off = await admin.put('/permissions', { permissions: { REPAYMENT_LOAN: false }, makerCheckerThresholds: { REPAYMENT_LOAN: null } }).expect(200);
      expect(off.body).to.deep.equal({ changes: { permissions: { REPAYMENT_LOAN: false }, makerCheckerThresholds: { REPAYMENT_LOAN: null } } });
    });

    it('refuses codes that cannot be held (403), unknown codes (404) and bad thresholds (400)', async function () {
      const read = await admin.put('/permissions', { permissions: { READ_CLIENT: true } }).expect(403);
      expect(read.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.permission.code.not.makercheckerable');
      const unknown = await admin.put('/permissions', { permissions: { FLY_KITE: true } }).expect(404);
      expect(unknown.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.permission.code.invalid');
      await admin.put('/permissions', { makerCheckerThresholds: { REPAYMENT_LOAN: { amount: 1.234, currency: 'NGN' } } }).expect(400);
      await admin.put('/permissions', { makerCheckerThresholds: { REPAYMENT_LOAN: { amount: 1, currency: 'XQQ' } } }).expect(400);
      await admin.put('/permissions', {}).expect(400);
    });
  });

  describe('/makercheckers', function () {
    let held: number;

    before(async function () {
      await admin.put('/permissions', { permissions: { CREATE_CLIENT: true } }).expect(200);
    });

    it('holds a command: 200 with its audit id, and the checker sees it in the inbox', async function () {
      const res = await maker.post('/widgets', { name: 'http-held' }).expect(200);
      held = res.body.commandId as number;
      expect(res.body).to.deep.equal({ commandId: held });

      const inbox = await checker.get('/makercheckers').expect(200);
      const entry = (inbox.body as Array<Record<string, unknown>>).find((e) => e.id === held);
      expect(entry).to.include({ id: held, actionName: 'CREATE', entityName: 'CLIENT', maker: 'maker', processingResult: 'Awaiting Approval' });
      expect(entry?.commandAsJson).to.equal('{"name":"http-held"}');
      expect(new Date(entry?.madeOnDate as string).getTime()).to.be.closeTo(Date.now(), 60_000);
      expect(entry).to.have.property('expiresOnDate');

      expect((await as('other', 'READ_CLIENT').get('/makercheckers').expect(200)).body).to.deep.equal([]);
      expect((await checker.get('/makercheckers?entityName=LOAN').expect(200)).body).to.deep.equal([]);
      await checker.get('/makercheckers?makerDateTimeFrom=yesterday').expect(400);
      expect((await checker.get('/makercheckers?makerDateTimeFrom=2000-01-01%2000:00:00').expect(200)).body).to.not.deep.equal([]);
    });

    it('offers a search template of the action and entity names', async function () {
      const res = await checker.get('/makercheckers/searchtemplate').expect(200);
      expect(res.body.appUsers).to.deep.equal([]);
      expect(res.body.actionNames).to.include.members(['CREATE', 'REPAYMENT']);
      expect(res.body.entityNames).to.include.members(['CLIENT', 'LOAN']);
    });

    it('approves: the maker cannot, a checker can, once', async function () {
      const self = await as('maker', 'ALL_FUNCTIONS').post(`/makercheckers/${held}?command=approve`).expect(403);
      expect(self.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.maker.checker.same.user');
      await as('other', 'CREATE_CLIENT').post(`/makercheckers/${held}?command=approve`).expect(403);

      const ok = await checker.post(`/makercheckers/${held}?command=approve`).expect(200);
      expect(ok.body.commandId).to.equal(held);
      expect(ok.body.resourceId).to.be.a('number');
      const again = await checker.post(`/makercheckers/${held}?command=approve`).expect(403);
      expect(again.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.command.id.not.awaiting.approval');
    });

    it('rejects with DELETE ?command=reject (or POST), and withdraws with a plain DELETE', async function () {
      const one = (await maker.post('/widgets', { name: 'http-reject' }).expect(200)).body.commandId as number;
      expect((await checker.delete(`/makercheckers/${one}?command=reject`).expect(200)).body).to.deep.equal({ auditId: one });
      const two = (await maker.post('/widgets', { name: 'http-reject-2' }).expect(200)).body.commandId as number;
      expect((await checker.post(`/makercheckers/${two}?command=reject`).expect(200)).body).to.deep.equal({ auditId: two });
      const three = (await maker.post('/widgets', { name: 'http-withdraw' }).expect(200)).body.commandId as number;
      expect((await maker.delete(`/makercheckers/${three}`).expect(200)).body).to.deep.equal({ auditId: three });
      expect((await checker.get('/makercheckers').expect(200)).body.map((e: { id: number }) => e.id)).to.not.include.members([one, two, three]);
    });

    it('answers unknown entries with 404 and unknown commands with 400', async function () {
      const missing = await checker.post('/makercheckers/987654?command=approve').expect(404);
      expect(missing.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.command.id.invalid');
      await checker.post('/makercheckers/abc?command=approve').expect(404);
      await checker.post(`/makercheckers/${held}?command=launch`).expect(400);
      await checker.post(`/makercheckers/${held}`).expect(400);
      await checker.delete(`/makercheckers/${held}?command=approve`).expect(400);
      await request(app).get(`${API}/makercheckers`).expect(401);
    });
  });
});
