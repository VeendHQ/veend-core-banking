/**
 * Clients over HTTP (05-modules/clients.md, P1): the compat calls C1-C4 in Fineract's shapes, de-duplication
 * (BR-CLI-02) including under concurrency, sealed BVN/NIN that never reach logs, the command log, audit or
 * events, the lifecycle, and the list.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import { Writable } from 'node:stream';
import request from 'supertest';
import winston from 'winston';
import { CLIENT_ROUTES, SEARCH_ROUTES } from '../../../../src/api/fineract/clients.js';
import { MAKERCHECKER_ROUTES } from '../../../../src/api/fineract/makercheckers.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { readBusinessDates } from '../../../../src/platform/business-date/store.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { withTenantTx } from '../../../../src/platform/tx/index.js';
import { invalidateGrants } from '../../../../src/platform/iam/permissions.js';
import log from '../../../../src/services/logger/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const BVN = '22212345678';
const BVN2 = '22298765432';
const NIN = '70011122233';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const human = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`;
};
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('kernel/clients over HTTP (P1)', function () {
  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({
        actorId: req.get('X-Test-Actor') ?? 'svc',
        permissions: permissions.split(',').filter(Boolean),
        via: req.get('X-Test-Via') === 'BASIC' ? 'BASIC' : 'BEARER'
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
          { path: '/clients', routes: CLIENT_ROUTES },
          { path: '/search', routes: SEARCH_ROUTES },
          { path: '/makercheckers', routes: MAKERCHECKER_ROUTES }
        ]
      })
    );

  const as = (permissions: string, extra: Record<string, string> = {}) => {
    const h = (r: request.Test) => {
      r.set('X-Test-Permissions', permissions);
      for (const [k, v] of Object.entries(extra)) r.set(k, v);
      return r;
    };
    return {
      get: (path: string) => h(request(app).get(`${API}${path}`)),
      post: (path: string, body: object = {}) => h(request(app).post(`${API}${path}`)).send(body),
      put: (path: string, body: object) => h(request(app).put(`${API}${path}`)).send(body)
    };
  };
  const admin = as('ALL_FUNCTIONS');
  const lender = as('ALL_FUNCTIONS_READ,CREATE_CLIENT,UPDATE_CLIENT', { 'X-Test-Via': 'BASIC', 'X-Test-Actor': 'veendlender' });
  const reader = as('ALL_FUNCTIONS_READ');
  /** Not held by maker-checker (UPDATE_CLIENTIDENTIFIER is held by default, FR-CLI-04). */
  const superuser = as('ALL_FUNCTIONS,CHECKER_SUPER_USER', { 'X-Test-Actor': 'super' });
  const dated = { dateFormat: 'dd MMMM yyyy', locale: 'en' };
  const firstCode = (res: request.Response) => (res.body as { errors: Array<{ userMessageGlobalisationCode: string }> }).errors[0].userMessageGlobalisationCode;

  let today = '';
  const lines: string[] = [];
  const capture = new winston.transports.Stream({
    stream: new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString());
        done();
      }
    }),
    level: 'debug'
  });

  /** veend-tenant's createBorrower body (C2). */
  const borrower = (mobileNo: string, firstname = 'Ada', lastname = 'Okafor', email = 'ada@example.com') => ({
    mobileNo,
    firstname,
    lastname,
    officeId: 1,
    active: true,
    activationDate: human(today),
    legalFormId: 1,
    datatables: [{ registeredTableName: 'userdata', data: { email } }],
    ...dated
  });

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    today = (await withTenantTx('alpha', (tx) => readBusinessDates(tx))).business;
    await getPool().query(
      "INSERT INTO t_alpha__kernel.staff (office_id, firstname, lastname, is_loan_officer) VALUES (1, 'Lola', 'Officer', true), (1, 'Gone', 'Away', false)"
    );
    await getPool().query("UPDATE t_alpha__kernel.staff SET active = false WHERE firstname = 'Gone'");
    log.add(capture);
  });

  after(async function () {
    log.remove(capture);
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('C2 create and C3 read', function () {
    it("creates veend-tenant's borrower and serves it in Fineract's shape", async function () {
      const res = await lender.post('/clients', borrower('0803 123 4567')).expect(200);
      expect(res.body).to.deep.equal({ officeId: 1, clientId: 1, resourceId: 1 });

      const c = await lender.get('/clients/1').expect(200);
      const [y, m, d] = today.split('-').map(Number);
      expect(c.body).to.deep.equal({
        id: 1,
        accountNo: '000000001',
        status: { id: 300, code: 'clientStatusType.active', value: 'Active' },
        active: true,
        activationDate: [y, m, d],
        firstname: 'Ada',
        lastname: 'Okafor',
        displayName: 'Ada Okafor',
        mobileNo: '+2348031234567',
        emailAddress: 'ada@example.com',
        isStaff: false,
        officeId: 1,
        officeName: 'Head Office',
        timeline: { submittedOnDate: [y, m, d], submittedByUsername: 'veendlender', activatedOnDate: [y, m, d], activatedByUsername: 'veendlender' },
        legalForm: { id: 1, code: 'legalFormType.person', value: 'PERSON' }
      });
      expect((await lender.get('/clients/1/accounts').expect(200)).body).to.deep.equal({});
      await lender.get('/clients/99').expect(404);
      await lender.get('/clients/x').expect(404);
    });

    it('returns the existing active client for the same mobile number, marked deduplicated (BR-CLI-02)', async function () {
      const again = await lender.post('/clients', borrower('+234 803 123 4567', 'Someone', 'Else')).expect(200);
      expect(again.body).to.deep.equal({ officeId: 1, clientId: 1, resourceId: 1, deduplicated: true });
      // Basic callers cannot opt out; OAuth2 callers can, and get 409.
      await as('CREATE_CLIENT', { 'X-Test-Via': 'BASIC' }).post('/clients?strictCreate=true', borrower('08031234567')).expect(200);
      const strict = await admin.post('/clients?strictCreate=true', borrower('08031234567')).expect(409);
      expect(strict.body.userMessageGlobalisationCode).to.equal('error.msg.client.duplicate');
      const { rows } = await getPool().query('SELECT count(*)::int AS n FROM t_alpha__kernel.client');
      expect(rows[0].n).to.equal(1);
    });

    it('creates one client for ten concurrent requests with the same new number', async function () {
      const results = await Promise.all(Array.from({ length: 10 }, () => lender.post('/clients', borrower('08051112222', 'Bola', 'Ade', 'b@x.io'))));
      const ids = new Set(results.map((r) => (r.status === 200 ? r.body.clientId : `status ${r.status}`)));
      expect([...ids]).to.have.length(1);
      expect(results.filter((r) => r.body.deduplicated === true)).to.have.length(9);
    });

    it('refuses invalid bodies as Fineract does', async function () {
      const names = await admin.post('/clients', { officeId: 1, active: false }).expect(400);
      expect(names.body.errors.map((e: { userMessageGlobalisationCode: string }) => e.userMessageGlobalisationCode)).to.have.members([
        'validation.msg.client.firstname.cannot.be.blank',
        'validation.msg.client.lastname.cannot.be.blank'
      ]);
      const both = await admin.post('/clients', { officeId: 1, active: false, fullname: 'Acme Ltd', firstname: 'A' }).expect(400);
      expect(firstCode(both)).to.equal('validation.msg.client.firstname.cannot.also.be.provided.when.fullname.is.populated');
      const entity = await admin.post('/clients', { officeId: 1, active: false, legalFormId: 2, firstname: 'A', lastname: 'B' }).expect(400);
      expect(firstCode(entity)).to.equal('validation.msg.client.fullname.cannot.be.blank');
      const noDate = await admin.post('/clients', { officeId: 1, active: true, firstname: 'A', lastname: 'B' }).expect(400);
      expect(firstCode(noDate)).to.equal('validation.msg.client.activationDate.cannot.be.blank');
      const phone = await admin.post('/clients', { ...borrower('12345'), firstname: 'P' }).expect(400);
      expect(firstCode(phone)).to.equal('validation.msg.client.mobileNo.invalid.format');
      const extra = await admin.post('/clients', { ...borrower('08060000001'), savingsProductId: 3 }).expect(400);
      expect(firstCode(extra)).to.equal('error.msg.parameter.unsupported');
      const future = await admin.post('/clients', { ...borrower('08060000002'), activationDate: human(addDays(today, 1)) }).expect(403);
      expect(firstCode(future)).to.equal('error.msg.client.activationDate.in.the.future');
      const table = await admin
        .post('/clients', { ...borrower('08060000003'), datatables: [{ registeredTableName: 'loandata', data: {} }] })
        .expect(404);
      expect(firstCode(table)).to.equal('error.msg.datatable.not.found');
      const office = await admin.post('/clients', { ...borrower('08060000004'), officeId: 9 }).expect(404);
      expect(firstCode(office)).to.equal('error.msg.office.id.invalid');
    });

    it('keeps the other userdata keys under attributes._legacy (BR-EXT-01)', async function () {
      const res = await lender
        .post('/clients', { ...borrower('08070000001', 'Chi', 'Obi'), datatables: [{ registeredTableName: 'userdata', data: { email: 'c@x.io', employer: 'IPPIS' } }] })
        .expect(200);
      const { rows } = await getPool().query('SELECT email, attributes FROM t_alpha__kernel.client WHERE id = $1', [res.body.clientId]);
      // The userdata row exists (its email is the client's email column); the unknown key waits under _legacy.
      expect(rows[0]).to.deep.equal({ email: 'c@x.io', attributes: { userdata: {}, _legacy: { userdata: { employer: 'IPPIS' } } } });
    });
  });

  describe('C1 search', function () {
    it("finds veend-tenant's borrower by the phone number it stores", async function () {
      const res = await lender.get('/search?exactMatch=false&resource=clients,clientIdentifiers,groups&query=08031234567').expect(200);
      expect(res.body).to.deep.equal([
        {
          entityId: 1,
          entityAccountNo: '000000001',
          entityName: 'Ada Okafor',
          entityType: 'CLIENT',
          parentId: 1,
          parentName: 'Head Office',
          entityMobileNo: '+2348031234567',
          entityStatus: { id: 300, code: 'clientStatusType.active', value: 'Active' }
        }
      ]);
    });

    it('matches names and account numbers, exactly on request, and only for client searches', async function () {
      expect((await reader.get('/search?query=okaf').expect(200)).body.map((s: { entityId: number }) => s.entityId)).to.deep.equal([1]);
      expect((await reader.get('/search?query=okaf&exactMatch=true').expect(200)).body).to.deep.equal([]);
      expect((await reader.get('/search?query=000000001&exactMatch=true').expect(200)).body).to.have.length(1);
      expect((await reader.get('/search?query=okaf&resource=groups').expect(200)).body).to.deep.equal([]);
      expect(firstCode(await reader.get('/search').expect(400))).to.equal('validation.msg.search.query.cannot.be.blank');
    });
  });

  describe('C4 update', function () {
    it('changes names and the mobile number, and lists the changes', async function () {
      const res = await lender.put('/clients/1', { mobileNo: '08031234500', firstname: 'Adaeze', lastname: 'Okafor' }).expect(200);
      expect(res.body).to.deep.equal({ officeId: 1, clientId: 1, resourceId: 1, changes: { mobileNo: '+2348031234500', firstname: 'Adaeze' } });
      expect((await lender.put('/clients/1', { firstname: 'Adaeze' }).expect(200)).body).to.deep.equal({ officeId: 1, clientId: 1, resourceId: 1 });
    });

    it("refuses another active client's mobile number and an unknown client", async function () {
      const dup = await lender.put('/clients/1', { mobileNo: '08051112222' }).expect(403);
      expect(dup.body.userMessageGlobalisationCode).to.equal('error.msg.client.duplicate.mobileNo');
      expect(firstCode(await lender.put('/clients/99', { firstname: 'X' }).expect(404))).to.equal('error.msg.client.id.invalid');
    });
  });

  describe('BVN and NIN (FR-CLI-02, FR-CLI-04)', function () {
    let withBvn: number;

    it('stores them sealed, and shows them only to READ_CLIENT_PII callers', async function () {
      const res = await admin.post('/clients', { ...borrower('08090000001', 'Emeka', 'Eze'), bvn: BVN, nin: NIN }).expect(200);
      withBvn = res.body.clientId;
      const { rows } = await getPool().query('SELECT bvn_enc, bvn_hash, nin_enc FROM t_alpha__kernel.client WHERE id = $1', [withBvn]);
      expect(rows[0].bvn_enc.toString('latin1')).to.not.contain(BVN);
      expect(rows[0].bvn_hash).to.match(/^[0-9a-f]{64}$/);

      const full = await as('READ_CLIENT,READ_CLIENT_PII').get(`/clients/${withBvn}`).expect(200);
      expect(full.body).to.include({ bvn: BVN, nin: NIN });
      const plain = await reader.get(`/clients/${withBvn}`).expect(200);
      expect(plain.body).to.not.have.any.keys('bvn', 'nin');
      expect(lines.some((l) => l.includes('client PII disclosed') && l.includes(`"clientId":${withBvn}`))).to.equal(true);
    });

    it('de-duplicates by BVN and lists clients by BVN', async function () {
      const again = await admin.post('/clients', { ...borrower('08090000002', 'Other', 'Phone'), bvn: BVN }).expect(200);
      expect(again.body).to.include({ clientId: withBvn, deduplicated: true });
      const list = await reader.get(`/clients?bvn=${BVN}`).expect(200);
      expect(list.body.pageItems.map((c: { id: number }) => c.id)).to.deep.equal([withBvn]);
      expect(firstCode(await reader.get('/clients?bvn=123').expect(400))).to.equal('validation.msg.client.bvn.invalid.format');
    });

    it('holds a change for a checker by default, and applies it on approval (FR-CLI-04)', async function () {
      // Approval re-checks the maker's grants, so the maker needs a real role.
      const { rows } = await getPool().query<{ id: string }>("INSERT INTO t_alpha.role (name) VALUES ('KYC') RETURNING id");
      await getPool().query("INSERT INTO t_alpha.role_permission VALUES ($1, 'UPDATE_CLIENTIDENTIFIER')", [rows[0].id]);
      await getPool().query("INSERT INTO t_alpha.principal_role VALUES ('SERVICE', 'kyc', $1)", [rows[0].id]);
      invalidateGrants();
      const held = await as('UPDATE_CLIENTIDENTIFIER', { 'X-Test-Actor': 'kyc' }).put(`/clients/${withBvn}`, { bvn: BVN2 }).expect(200);
      expect(held.body).to.have.keys('commandId');
      const stillOld = await as('READ_CLIENT,READ_CLIENT_PII').get(`/clients/${withBvn}`).expect(200);
      expect(stillOld.body.bvn).to.equal(BVN);
      const inbox = await superuser.get('/makercheckers').expect(200);
      const entry = (inbox.body as Array<{ id: number; commandAsJson: string }>).find((e) => e.id === held.body.commandId);
      expect(entry?.commandAsJson).to.not.contain(BVN2);
      await as('ALL_FUNCTIONS', { 'X-Test-Actor': 'checker' }).post(`/makercheckers/${held.body.commandId}?command=approve`).expect(200);
      expect((await as('READ_CLIENT,READ_CLIENT_PII').get(`/clients/${withBvn}`).expect(200)).body.bvn).to.equal(BVN2);
    });

    it('changes them only on their own, under UPDATE_CLIENTIDENTIFIER', async function () {
      const mixed = await superuser.put(`/clients/${withBvn}`, { bvn: BVN, firstname: 'X' }).expect(400);
      expect(firstCode(mixed)).to.equal('validation.msg.client.identity.update.must.be.alone');
      await lender.put(`/clients/${withBvn}`, { bvn: BVN }).expect(403);
      const res = await superuser.put(`/clients/${withBvn}`, { bvn: BVN }).expect(200);
      expect(res.body.changes).to.deep.equal({ bvn: 'changed' });
      expect((await superuser.put(`/clients/${withBvn}`, { bvn: BVN }).expect(200)).body.changes).to.equal(undefined);
      const dup = await superuser.put('/clients/1', { bvn: BVN }).expect(403);
      expect(dup.body.userMessageGlobalisationCode).to.equal('error.msg.client.duplicate.bvn');
      expect((await superuser.put(`/clients/${withBvn}`, { nin: null }).expect(200)).body.changes).to.deep.equal({ nin: 'removed' });
      expect(firstCode(await superuser.put(`/clients/${withBvn}`, { bvn: '12-34' }).expect(400))).to.equal('validation.msg.client.bvn.invalid.format');
    });
  });

  describe('lifecycle (FR-CLI-05)', function () {
    let pending: number;

    it('activates, closes, reactivates and activates again', async function () {
      pending = (await admin.post('/clients', { officeId: 1, active: false, firstname: 'Pat', lastname: 'Pending', mobileNo: '08011110000' }).expect(200))
        .body.clientId;
      expect((await admin.get(`/clients/${pending}`).expect(200)).body.status.id).to.equal(100);
      const go = await admin.post(`/clients/${pending}?command=activate`, { activationDate: human(today), ...dated }).expect(200);
      expect(go.body).to.deep.equal({ officeId: 1, clientId: pending, resourceId: pending });
      const again = await admin.post(`/clients/${pending}?command=activate`, { activationDate: human(today), ...dated }).expect(403);
      expect(firstCode(again)).to.equal('error.msg.client.activation.is.already.active');

      await admin.post(`/clients/${pending}?command=close`, { closureDate: human(today), closureReasonId: 17, ...dated }).expect(200);
      const closed = await admin.get(`/clients/${pending}`).expect(200);
      expect(closed.body.status.id).to.equal(600);
      expect(closed.body.timeline).to.have.property('closedOnDate');
      await admin.post(`/clients/${pending}?command=reactivate`, { reactivationDate: human(today), ...dated }).expect(200);
      expect((await admin.get(`/clients/${pending}`).expect(200)).body.status.id).to.equal(100);
      await admin.post(`/clients/${pending}?command=activate`, { activationDate: human(today), ...dated }).expect(200);
    });

    it('rejects and withdraws pending clients, and undoes both', async function () {
      const a = (await admin.post('/clients', { officeId: 1, active: false, fullname: 'Acme Ltd', legalFormId: 2 }).expect(200)).body.clientId;
      await admin.post(`/clients/${a}?command=reject`, { rejectionDate: human(today), ...dated }).expect(200);
      expect((await admin.get(`/clients/${a}`).expect(200)).body).to.include({ displayName: 'Acme Ltd' }).and.have.nested.property('status.id', 700);
      await admin.post(`/clients/${a}?command=undoRejection`, { reopenedDate: human(today), ...dated }).expect(200);
      await admin.post(`/clients/${a}?command=withdraw`, { withdrawalDate: human(today), ...dated }).expect(200);
      const wrong = await admin.post(`/clients/${a}?command=close`, { closureDate: human(today), ...dated }).expect(403);
      expect(firstCode(wrong)).to.equal('error.msg.client.close.is.not.active');
      await admin.post(`/clients/${a}?command=undoWithdrawal`, { reopenedDate: human(today), ...dated }).expect(200);
      expect((await admin.get(`/clients/${a}`).expect(200)).body.status.id).to.equal(100);
    });

    it('refuses to activate a client whose number an active client took in the meantime', async function () {
      const twin = (await admin.post('/clients', { officeId: 1, active: false, firstname: 'Twin', lastname: 'Number', mobileNo: '08022223333' }).expect(200))
        .body.clientId;
      // A pending client does not block a new active one with the same number...
      const other = (await admin.post('/clients', borrower('08022223333', 'Other', 'Holder', 'o@x.io')).expect(200)).body;
      expect(other.clientId).to.not.equal(twin);
      expect(other).to.not.have.property('deduplicated');
      // ...but it cannot then become a second active client with it.
      const res = await admin.post(`/clients/${twin}?command=activate`, { activationDate: human(today), ...dated }).expect(403);
      expect(res.body.userMessageGlobalisationCode).to.equal('error.msg.client.duplicate.mobileNo');
    });

    it('de-duplicates a new pending client against an active one too', async function () {
      const res = await admin.post('/clients', { officeId: 1, active: false, firstname: 'Late', lastname: 'Comer', mobileNo: '08051112222' }).expect(200);
      expect(res.body).to.include({ deduplicated: true });
    });

    it('checks dates, verbs and permissions', async function () {
      const early = await admin.post(`/clients/${pending}?command=close`, { closureDate: human(addDays(today, -1)), ...dated }).expect(403);
      expect(firstCode(early)).to.equal('error.msg.client.closureDate.before.activationDate');
      const missing = await admin.post(`/clients/${pending}?command=close`, {}).expect(400);
      expect(firstCode(missing)).to.equal('validation.msg.client.closureDate.cannot.be.blank');
      await admin.post(`/clients/${pending}?command=explode`, {}).expect(400);
      await admin.post(`/clients/${pending}`, {}).expect(400);
      await lender.post(`/clients/${pending}?command=close`, { closureDate: human(today), ...dated }).expect(403);
    });

    it('assigns and unassigns an active staff member of the office hierarchy', async function () {
      const res = await admin.post(`/clients/${pending}?command=assignStaff`, { staffId: 1 }).expect(200);
      expect(res.body.changes).to.deep.equal({ staffId: 1 });
      expect((await admin.get(`/clients/${pending}`).expect(200)).body).to.include({ staffId: 1, staffName: 'Officer, Lola' });
      expect(firstCode(await admin.post(`/clients/${pending}?command=assignStaff`, { staffId: 2 }).expect(403))).to.equal('error.msg.client.staff.inactive');
      expect(firstCode(await admin.post(`/clients/${pending}?command=unassignStaff`, { staffId: 2 }).expect(403))).to.equal(
        'error.msg.client.not.assigned.to.staff'
      );
      expect((await admin.post(`/clients/${pending}?command=unassignStaff`, { staffId: 1 }).expect(200)).body.changes).to.deep.equal({ staffId: null });
    });
  });

  describe('list and external id', function () {
    it("pages with Fineract's envelope and filters", async function () {
      const page = await reader.get('/clients?limit=2&offset=1&orderBy=id').expect(200);
      expect(page.body.pageItems.map((c: { id: number }) => c.id)).to.deep.equal([2, 3]);
      expect(page.body.totalFilteredRecords).to.be.greaterThan(5);
      expect((await reader.get('/clients?displayName=okaf').expect(200)).body.pageItems.map((c: { id: number }) => c.id)).to.deep.equal([1]);
      const pendings = (await reader.get('/clients?status=pending').expect(200)).body.pageItems;
      expect(pendings.every((c: { status: { id: number } }) => c.status.id === 100)).to.equal(true);
      expect((await reader.get('/clients?mobileNo=08031234500').expect(200)).body.totalFilteredRecords).to.equal(1);
      await reader.get('/clients?status=sleeping').expect(400);
      await reader.get('/clients?limit=-1').expect(400);
    });

    it('finds a client by external id, and refuses a duplicate one', async function () {
      await admin.post('/clients', { ...borrower('08099990000', 'Ext', 'Ernal'), externalId: 'veend-user-1' }).expect(200);
      const found = await reader.get('/clients/external-id/veend-user-1').expect(200);
      expect(found.body).to.include({ externalId: 'veend-user-1', displayName: 'Ext Ernal' });
      await reader.get('/clients/external-id/nobody').expect(404);
      const dup = await admin.post('/clients', { ...borrower('08099990001', 'Ext', 'Two'), externalId: 'veend-user-1' }).expect(403);
      expect(dup.body.userMessageGlobalisationCode).to.equal('error.msg.client.duplicate.externalId');
    });
  });

  describe('PII never leaves sealed', function () {
    it('no BVN or NIN in the command log, entity audit, events, stored responses or logs', async function () {
      const tables = [
        't_alpha.command_log',
        't_alpha.entity_audit',
        't_alpha.outbox_event',
        't_alpha.idempotency_key',
        't_alpha.maker_checker_request'
      ];
      for (const table of tables) {
        const exists = (await getPool().query('SELECT to_regclass($1) AS t', [table])).rows[0].t;
        if (!exists) continue;
        const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM ${table} t WHERE t::text LIKE ANY ($1)`, [[`%${BVN}%`, `%${BVN2}%`, `%${NIN}%`]]);
        expect(rows[0].n, table).to.equal(0);
      }
      for (const secret of [BVN, BVN2, NIN]) expect(lines.filter((l) => l.includes(secret)), secret).to.deep.equal([]);
    });

    it('events carry ids and figures, never contact details', async function () {
      const { rows } = await getPool().query<{ type: string; payload: unknown }>(
        "SELECT type, payload FROM t_alpha.outbox_event WHERE type LIKE 'client.%' ORDER BY id LIMIT 1"
      );
      expect(rows[0].type).to.equal('client.created');
      expect(JSON.stringify(rows[0].payload)).to.not.match(/\+234|Okafor|example\.com/);
    });
  });
});
