/**
 * /datatables over HTTP (05-modules/extensibility-datatables.md, P1): the seeded userdata and loandata,
 * veend-tenant's `PUT /datatables/userdata/{id}`, tenant-defined datatables with typed columns, schema
 * versions, the guards that keep stored values valid (BR-EXT-02), search (FR-EXT-03) and the size cap.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { CLIENT_ROUTES } from '../../../../src/api/fineract/clients.js';
import { DATATABLE_ROUTES } from '../../../../src/api/fineract/datatables.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { entitySchema } from '../../../../src/kernel/attributes/schema.js';
import type { Datatable } from '../../../../src/kernel/attributes/model.js';
import { readBusinessDates } from '../../../../src/platform/business-date/store.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { withTenantTx } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const K = 't_alpha__kernel';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const human = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`;
};

describe('kernel/attributes /datatables over HTTP (P1)', function () {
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
    .use(express.json({ limit: '1mb' }))
    .use(
      '/fineract-provider',
      createFineractRouter({
        authenticator: testAuthenticator,
        resources: [
          { path: '/clients', routes: CLIENT_ROUTES },
          { path: '/datatables', routes: DATATABLE_ROUTES }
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
      put: (path: string, body: object) => h(request(app).put(`${API}${path}`)).send(body),
      delete: (path: string) => h(request(app).delete(`${API}${path}`))
    };
  };
  const admin = as('ALL_FUNCTIONS');
  const lender = as('ALL_FUNCTIONS_READ,CREATE_CLIENT,UPDATE_CLIENT', { 'X-Test-Via': 'BASIC', 'X-Test-Actor': 'veendlender' });
  const reader = as('READ_CLIENT');
  const dated = { dateFormat: 'dd MMMM yyyy', locale: 'en' };
  const firstCode = (res: request.Response) =>
    (res.body as { errors?: Array<{ userMessageGlobalisationCode: string }>; userMessageGlobalisationCode: string }).errors?.[0]?.userMessageGlobalisationCode ??
    res.body.userMessageGlobalisationCode;

  let today = '';
  const schemaVersion = async (entity: string) =>
    (await getPool().query(`SELECT version FROM ${K}.attribute_schema WHERE entity = $1 AND active`, [entity])).rows[0].version as number;
  const attributesOf = async (id: number) => (await getPool().query(`SELECT attributes FROM ${K}.client WHERE id = $1`, [id])).rows[0].attributes;
  const newClient = async (mobile: string, extra: object = {}) =>
    (
      await admin
        .post('/clients', { officeId: 1, active: true, activationDate: human(today), firstname: 'A', lastname: mobile, mobileNo: mobile, ...dated, ...extra })
        .expect(200)
    ).body.clientId as number;

  let ada: number;

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    today = (await withTenantTx('alpha', (tx) => readBusinessDates(tx))).business;
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('seeds (FR-EXT-05)', function () {
    it('registers userdata on clients and loandata on loans', async function () {
      const list = await admin.get('/datatables').expect(200);
      expect(list.body.map((d: { registeredTableName: string }) => d.registeredTableName)).to.deep.equal(['loandata', 'userdata']);
      const userdata = await admin.get('/datatables/userdata').expect(200);
      expect(userdata.body).to.deep.equal({
        applicationTableName: 'm_client',
        registeredTableName: 'userdata',
        columnHeaderData: [
          {
            columnName: 'client_id',
            columnType: 'BIGINT',
            columnLength: 0,
            columnDisplayType: 'INTEGER',
            isColumnNullable: false,
            isColumnPrimaryKey: true,
            isColumnUnique: true,
            isColumnIndexed: true,
            columnValues: []
          },
          {
            columnName: 'email',
            columnType: 'VARCHAR',
            columnLength: 100,
            columnDisplayType: 'STRING',
            isColumnNullable: true,
            isColumnPrimaryKey: false,
            isColumnUnique: false,
            isColumnIndexed: false,
            columnValues: []
          }
        ]
      });
      expect((await admin.get('/datatables?apptable=m_loan').expect(200)).body.map((d: { registeredTableName: string }) => d.registeredTableName)).to.deep.equal([
        'loandata'
      ]);
      await admin.get('/datatables/nothing').expect(404);
    });

    it('seeds each entity schema exactly as the application builds it', async function () {
      const { rows } = await getPool().query<{ apptable: string; name: string; columns: Datatable['columns'] }>(`SELECT apptable, name, columns FROM ${K}.datatable`);
      const schemas = await getPool().query<{ entity: string; schema: object }>(`SELECT entity, schema FROM ${K}.attribute_schema WHERE active`);
      const byEntity = Object.fromEntries(schemas.rows.map((r) => [r.entity, r.schema]));
      const defs = (apptable: string) => rows.filter((r) => r.apptable === apptable);
      expect(byEntity.client).to.deep.equal(entitySchema(defs('m_client')));
      expect(byEntity.loan).to.deep.equal(entitySchema(defs('m_loan')));
      expect(byEntity.loan_product).to.deep.equal(entitySchema(defs('m_product_loan')));
    });

    it('needs READ_DATATABLE to read definitions', async function () {
      await reader.get('/datatables').expect(403);
      await as('READ_DATATABLE').get('/datatables/userdata').expect(200);
    });
  });

  describe("userdata: veend-tenant's email (FR-EXT-04)", function () {
    it('reads the row created with POST /clients, plain and as a generic result set', async function () {
      const res = await lender
        .post('/clients', {
          officeId: 1,
          active: true,
          activationDate: human(today),
          firstname: 'Ada',
          lastname: 'Okafor',
          mobileNo: '08031234567',
          ...dated,
          datatables: [{ registeredTableName: 'userdata', data: { email: 'ada@example.com' } }]
        })
        .expect(200);
      ada = res.body.clientId;
      expect((await lender.get(`/datatables/userdata/${ada}`).expect(200)).body).to.deep.equal([{ client_id: ada, email: 'ada@example.com' }]);
      const generic = await lender.get(`/datatables/userdata/${ada}?genericResultSet=true`).expect(200);
      expect(generic.body.columnHeaders.map((h: { columnName: string }) => h.columnName)).to.deep.equal(['client_id', 'email']);
      expect(generic.body.data).to.deep.equal([{ row: [ada, 'ada@example.com'] }]);
    });

    it("updates it with veend-tenant's PUT, which changes the client's email", async function () {
      const res = await lender.put(`/datatables/userdata/${ada}?genericResultSet=true`, { email: 'ada@new.example' }).expect(200);
      expect(res.body).to.deep.equal({ officeId: 1, clientId: ada, resourceId: ada, changes: { email: 'ada@new.example' } });
      expect((await lender.get(`/clients/${ada}`).expect(200)).body.emailAddress).to.equal('ada@new.example');
      expect((await lender.put(`/datatables/userdata/${ada}`, { email: 'ada@new.example' }).expect(200)).body).to.deep.equal({
        officeId: 1,
        clientId: ada,
        resourceId: ada
      });
    });

    it('keeps unknown keys under _legacy for Basic callers, and refuses them for OAuth2 callers asking strict', async function () {
      await lender.put(`/datatables/userdata/${ada}?strict=true`, { email: 'ada@new.example', employer: 'IPPIS' }).expect(200);
      expect(await attributesOf(ada)).to.deep.equal({ userdata: {}, _legacy: { userdata: { employer: 'IPPIS' } } });
      const strict = await admin.put(`/datatables/userdata/${ada}?strict=true`, { nickname: 'Ada' }).expect(400);
      expect(firstCode(strict)).to.equal('error.msg.parameter.unsupported');
    });

    it('answers 404 for a client without a row, an unknown client, and an unknown loan', async function () {
      const bare = await newClient('08030000001');
      const missing = await lender.put(`/datatables/userdata/${bare}`, { email: 'x@y.z' }).expect(404);
      expect(firstCode(missing)).to.equal('error.msg.datatable.entry.not.found');
      expect((await lender.get(`/datatables/userdata/${bare}`).expect(200)).body).to.deep.equal([]);
      expect(firstCode(await lender.get('/datatables/userdata/999').expect(404))).to.equal('error.msg.client.id.invalid');
      expect(firstCode(await admin.put('/datatables/loandata/5', { channel: 'web' }).expect(404))).to.equal('error.msg.loan.id.invalid');
      // A loan's row needs UPDATE_LOAN, checked before the loan is looked up.
      await lender.put('/datatables/loandata/5', { channel: 'web' }).expect(403);
    });

    it('needs READ_CLIENT to read and UPDATE_CLIENT to write', async function () {
      await as('READ_LOAN').get(`/datatables/userdata/${ada}`).expect(403);
      await reader.put(`/datatables/userdata/${ada}`, { email: 'no@no.no' }).expect(403);
    });
  });

  describe('tenant datatables (FR-EXT-01/02)', function () {
    const kyc = {
      datatableName: 'kyc_extra',
      apptableName: 'm_client',
      columns: [
        { name: 'employer', type: 'string', length: 20, mandatory: true },
        { name: 'salary', type: 'Decimal' },
        { name: 'startDate', type: 'Date' },
        { name: 'verified', type: 'Boolean' },
        { name: 'staffNo', type: 'Number', unique: true, indexed: true },
        { name: 'notes', type: 'Text' }
      ]
    };

    it('creates a definition and publishes a new schema version', async function () {
      const before = await schemaVersion('client');
      expect((await admin.post('/datatables', kyc).expect(200)).body).to.deep.equal({ resourceIdentifier: 'kyc_extra' });
      expect(await schemaVersion('client')).to.equal(before + 1);
      expect(await schemaVersion('loan')).to.equal(1);
      const def = (await admin.get('/datatables/kyc_extra').expect(200)).body;
      expect(def.columnHeaderData.map((h: { columnName: string; columnDisplayType: string }) => `${h.columnName}:${h.columnDisplayType}`)).to.deep.equal([
        'client_id:INTEGER',
        'employer:STRING',
        'salary:DECIMAL',
        'startDate:DATE',
        'verified:BOOLEAN',
        'staffNo:INTEGER',
        'notes:TEXT'
      ]);
      expect(firstCode(await admin.post('/datatables', kyc).expect(403))).to.equal('error.msg.datatable.duplicate');
    });

    it('refuses definitions it cannot honour', async function () {
      const bad = async (body: object) => firstCode(await admin.post('/datatables', { datatableName: 'bad', apptableName: 'm_client', ...body }).expect(400));
      expect(await bad({ columns: [{ name: 'a', type: 'Dropdown', code: 'Gender' }] })).to.equal('validation.msg.datatable.column.type.dropdown.not.supported');
      expect(await bad({ columns: [{ name: 'a', type: 'String' }] })).to.equal('validation.msg.datatable.column.length.must.be.provided.when.type.is.string');
      expect(await bad({ columns: [{ name: 'a', type: 'Number', length: 5 }] })).to.equal('validation.msg.datatable.column.length.not.supported.for.type');
      expect(await bad({ multiRow: true, columns: [{ name: 'a', type: 'Text' }] })).to.equal('validation.msg.datatable.multiRow.not.supported');
      expect(await bad({ columns: [{ name: 'client_id', type: 'Text' }] })).to.equal('validation.msg.datatable.column.name.reserved');
      expect(await bad({ columns: [{ name: 'a', type: 'Text' }, { name: 'A', type: 'Text' }] })).to.equal('validation.msg.datatable.column.name.duplicate');
      expect(await bad({ columns: [] })).to.match(/columns/);
      expect(firstCode(await admin.post('/datatables', { datatableName: 'm_x', apptableName: 'm_client', columns: [{ name: 'a', type: 'Text' }] }).expect(400))).to.equal(
        'validation.msg.datatable.datatableName.cannot.start.with.m_'
      );
      await admin.post('/datatables', { datatableName: 'off', apptableName: 'm_office', columns: [{ name: 'a', type: 'Text' }] }).expect(400);
      await lender.post('/datatables', { ...kyc, datatableName: 'nope' }).expect(403);
    });

    it('creates, reads, updates and deletes a typed row', async function () {
      const body = { employer: 'IPPIS', salary: '150,000.50', startDate: '04 January 2027', verified: 'true', staffNo: 1001, ...dated };
      expect((await lender.post(`/datatables/kyc_extra/${ada}`, body).expect(200)).body).to.deep.equal({ officeId: 1, clientId: ada, resourceId: ada });
      expect((await lender.get(`/datatables/kyc_extra/${ada}`).expect(200)).body).to.deep.equal([
        { client_id: ada, employer: 'IPPIS', salary: 150000.5, startDate: [2027, 1, 4], verified: true, staffNo: 1001, notes: null }
      ]);
      expect((await attributesOf(ada)).kyc_extra).to.deep.equal({ employer: 'IPPIS', salary: '150000.50', startDate: '2027-01-04', verified: true, staffNo: 1001 });
      expect(firstCode(await lender.post(`/datatables/kyc_extra/${ada}`, body).expect(403))).to.equal('error.msg.datatable.entry.duplicate');

      const upd = await lender.put(`/datatables/kyc_extra/${ada}`, { salary: null, notes: 'checked' }).expect(200);
      expect(upd.body.changes).to.deep.equal({ salary: null, notes: 'checked' });
    });

    it("refuses values that do not fit their columns, with Fineract's codes", async function () {
      const other = await newClient('08030000002');
      expect(firstCode(await lender.post(`/datatables/kyc_extra/${other}`, { salary: '5' }).expect(400))).to.equal('validation.msg.kyc_extra.employer.cannot.be.blank');
      expect(firstCode(await lender.post(`/datatables/kyc_extra/${other}`, { employer: 'x'.repeat(21) }).expect(400))).to.equal(
        'validation.msg.kyc_extra.employer.exceeds.max.length'
      );
      expect(firstCode(await lender.post(`/datatables/kyc_extra/${other}`, { employer: 'A', staffNo: 'ten' }).expect(400))).to.equal(
        'validation.msg.kyc_extra.staffNo.not.a.number'
      );
      expect(firstCode(await lender.post(`/datatables/kyc_extra/${other}`, { employer: 'A', startDate: '31 February 2027', ...dated }).expect(400))).to.equal(
        'validation.msg.invalid.dateFormat.format'
      );
      const dup = await lender.post(`/datatables/kyc_extra/${other}`, { employer: 'A', staffNo: 1001 }).expect(403);
      expect(firstCode(dup)).to.equal('error.msg.kyc_extra.staffNo.duplicate');
    });

    it('takes rows in the datatables array of POST /clients, with their own dateFormat', async function () {
      const id = await newClient('08030000003', {
        datatables: [{ registeredTableName: 'kyc_extra', data: { employer: 'Acme', startDate: '05/01/2027', dateFormat: 'dd/MM/yyyy', locale: 'en' } }]
      });
      expect((await attributesOf(id)).kyc_extra).to.deep.equal({ employer: 'Acme', startDate: '2027-01-05' });
    });

    it('searches indexed columns only (FR-EXT-03)', async function () {
      const res = await reader.get('/datatables/kyc_extra/query?columnFilter=staffNo&valueFilter=1001&resultColumns=client_id,employer').expect(200);
      expect(res.body).to.deep.equal([{ client_id: ada, employer: 'IPPIS' }]);
      expect(firstCode(await reader.get('/datatables/kyc_extra/query?columnFilter=employer&valueFilter=IPPIS').expect(400))).to.equal(
        'validation.msg.datatable.columnFilter.not.searchable'
      );
      await reader.get('/datatables/kyc_extra/query?columnFilter=staffNo&valueFilter=1001&resultColumns=salaryx').expect(400);
    });

    it('caps a client’s custom fields at 16 KB (BR-EXT-04)', async function () {
      const res = await lender.put(`/datatables/kyc_extra/${ada}`, { notes: 'x'.repeat(17000) }).expect(413);
      expect(res.body.userMessageGlobalisationCode).to.equal('error.msg.attributes.too.large');
    });

    it('emits client.updated naming the datatable, without its values', async function () {
      const { rows } = await getPool().query<{ payload: Record<string, unknown> }>(
        "SELECT payload FROM t_alpha.outbox_event WHERE type = 'client.updated' ORDER BY id DESC LIMIT 1"
      );
      expect(rows[0].payload).to.include({ datatable: 'kyc_extra' });
      expect(JSON.stringify(rows[0].payload)).to.not.contain('IPPIS');
    });
  });

  describe('changing definitions without losing values (BR-EXT-02)', function () {
    it('adds columns, but not a mandatory one once rows exist', async function () {
      const v = await schemaVersion('client');
      await admin.put('/datatables/kyc_extra', { addColumns: [{ name: 'grade', type: 'String', length: 5 }] }).expect(200);
      expect(await schemaVersion('client')).to.equal(v + 1);
      const res = await admin.put('/datatables/kyc_extra', { addColumns: [{ name: 'tin', type: 'String', length: 20, mandatory: true }] }).expect(403);
      expect(firstCode(res)).to.equal('error.msg.datatable.column.mandatory.on.non.empty.datatable');
    });

    it('drops or renames only columns without values, and only grows strings', async function () {
      expect(firstCode(await admin.put('/datatables/kyc_extra', { dropColumns: [{ name: 'employer' }] }).expect(403))).to.equal(
        'error.msg.datatable.column.has.data.cannot.be.dropped'
      );
      expect(firstCode(await admin.put('/datatables/kyc_extra', { changeColumns: [{ name: 'employer', newName: 'company' }] }).expect(403))).to.equal(
        'error.msg.datatable.column.has.data.cannot.be.renamed'
      );
      expect(firstCode(await admin.put('/datatables/kyc_extra', { changeColumns: [{ name: 'employer', length: 10 }] }).expect(403))).to.equal(
        'error.msg.datatable.column.length.cannot.shrink'
      );
      await admin.put('/datatables/kyc_extra', { changeColumns: [{ name: 'employer', length: 40 }, { name: 'grade', newName: 'band' }] }).expect(200);
      await admin.put('/datatables/kyc_extra', { dropColumns: [{ name: 'band' }] }).expect(200);
      const def = (await admin.get('/datatables/kyc_extra').expect(200)).body;
      expect(def.columnHeaderData.find((h: { columnName: string }) => h.columnName === 'employer').columnLength).to.equal(40);
      expect(def.columnHeaderData.map((h: { columnName: string }) => h.columnName)).to.not.include.members(['band', 'grade']);
    });

    it('makes a column mandatory or unique only when the rows allow it', async function () {
      expect(firstCode(await admin.put('/datatables/kyc_extra', { changeColumns: [{ name: 'verified', mandatory: true }] }).expect(403))).to.equal(
        'error.msg.datatable.column.has.empty.rows.cannot.be.mandatory'
      );
      await admin.put('/datatables/kyc_extra', { changeColumns: [{ name: 'employer', unique: true }] }).expect(200);
    });

    it('protects the seeded datatables and their columns', async function () {
      expect(firstCode(await admin.put('/datatables/userdata', { changeColumns: [{ name: 'email', length: 200 }] }).expect(403))).to.equal(
        'error.msg.datatable.system.defined.column.cannot.be.changed'
      );
      await admin.put('/datatables/userdata', { addColumns: [{ name: 'occupation', type: 'String', length: 50 }] }).expect(200);
      expect(firstCode(await admin.delete('/datatables/userdata').expect(403))).to.equal('error.msg.datatable.system.defined.cannot.be.deleted');
      await admin.post('/datatables/deregister/loandata').expect(403);
    });
  });

  describe('register, deregister and delete', function () {
    it('hides a deregistered datatable and keeps its values until it is registered again', async function () {
      await admin.post('/datatables/deregister/kyc_extra').expect(200);
      await admin.get('/datatables/kyc_extra').expect(404);
      await lender.get(`/datatables/kyc_extra/${ada}`).expect(404);
      expect((await attributesOf(ada)).kyc_extra).to.include({ employer: 'IPPIS' });
      await admin.post('/datatables/register/kyc_extra/m_client').expect(200);
      expect((await lender.get(`/datatables/kyc_extra/${ada}`).expect(200)).body[0]).to.include({ employer: 'IPPIS' });
    });

    it('deletes a datatable only when no row holds values', async function () {
      expect(firstCode(await admin.delete('/datatables/kyc_extra').expect(403))).to.equal('error.msg.non.empty.datatable.cannot.be.deleted');
      const { rows } = await getPool().query<{ id: string }>(`SELECT id FROM ${K}.client WHERE jsonb_exists(attributes, 'kyc_extra')`);
      for (const { id } of rows) await lender.delete(`/datatables/kyc_extra/${id}`).expect(200);
      const v = await schemaVersion('client');
      expect((await admin.delete('/datatables/kyc_extra').expect(200)).body).to.deep.equal({ resourceIdentifier: 'kyc_extra' });
      expect(await schemaVersion('client')).to.equal(v + 1);
    });

    it('keeps rows of a sub-typed datatable to clients of that legal form', async function () {
      await admin.post('/datatables', { datatableName: 'company', apptableName: 'm_client', entitySubType: 'ENTITY', columns: [{ name: 'rcNumber', type: 'String', length: 20 }] }).expect(200);
      const res = await lender.post(`/datatables/company/${ada}`, { rcNumber: 'RC1' }).expect(403);
      expect(firstCode(res)).to.equal('error.msg.datatable.entity.subtype.mismatch');
    });
  });
});
