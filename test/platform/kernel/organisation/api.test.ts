/**
 * Organisation over HTTP (05-modules/organisation.md, P1): offices, staff, currencies, payment types,
 * holidays and working days, in Fineract's shapes, through the command bus and the kernel role.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import {
  CURRENCY_ROUTES,
  HOLIDAY_ROUTES,
  OFFICE_ROUTES,
  PAYMENT_TYPE_ROUTES,
  STAFF_ROUTES,
  WORKING_DAYS_ROUTES
} from '../../../../src/api/fineract/organisation.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { adjustDueDate, readCalendar } from '../../../../src/kernel/organisation/contract.js';
import { readBusinessDates } from '../../../../src/platform/business-date/store.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { withCapability, withTenantTx } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';

describe('kernel/organisation over HTTP (P1)', function () {
  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) req.principal = principal({ actorId: 'admin', permissions: permissions.split(',').filter(Boolean) });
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
          { path: '/currencies', routes: CURRENCY_ROUTES },
          { path: '/paymenttypes', routes: PAYMENT_TYPE_ROUTES },
          { path: '/holidays', routes: HOLIDAY_ROUTES },
          { path: '/workingdays', routes: WORKING_DAYS_ROUTES }
        ]
      })
    );

  const as = (permissions: string) => ({
    get: (path: string) => request(app).get(`${API}${path}`).set('X-Test-Permissions', permissions),
    post: (path: string, body: object = {}) => request(app).post(`${API}${path}`).set('X-Test-Permissions', permissions).send(body),
    put: (path: string, body: object) => request(app).put(`${API}${path}`).set('X-Test-Permissions', permissions).send(body),
    delete: (path: string) => request(app).delete(`${API}${path}`).set('X-Test-Permissions', permissions)
  });
  const admin = as('ALL_FUNCTIONS');
  const reader = as('ALL_FUNCTIONS_READ');
  const dated = { dateFormat: 'dd MMMM yyyy', locale: 'en' };
  let kanoId: number;
  const firstError = (res: request.Response) => (res.body as { errors: Array<{ userMessageGlobalisationCode: string; parameterName?: string }> }).errors[0];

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

  describe('/offices', function () {
    it('seeds the head office at provisioning (FR-ORG-01)', async function () {
      const res = await reader.get('/offices').expect(200);
      expect(res.body).to.deep.equal([{ id: 1, name: 'Head Office', nameDecorated: 'Head Office', openingDate: [2009, 1, 1], hierarchy: '.' }]);
    });

    it('creates child offices with their hierarchy path and decorated name (BR-ORG-02)', async function () {
      const lagos = await admin.post('/offices', { name: 'Lagos', parentId: 1, openingDate: '04 January 2027', externalId: 'LAG', ...dated }).expect(200);
      expect(lagos.body).to.deep.equal({ officeId: 2, resourceId: 2 });
      await admin.post('/offices', { name: 'Ikeja', parentId: 2, openingDate: '05 January 2027', ...dated }).expect(200);

      const ikeja = await reader.get('/offices/3').expect(200);
      expect(ikeja.body).to.deep.equal({
        id: 3,
        name: 'Ikeja',
        nameDecorated: '........Ikeja',
        openingDate: [2027, 1, 5],
        hierarchy: '.2.3.',
        parentId: 2,
        parentName: 'Lagos'
      });
      const names = (await reader.get('/offices?orderBy=name&sortOrder=DESC').expect(200)).body.map((o: { name: string }) => o.name);
      expect(names).to.deep.equal(['Lagos', 'Ikeja', 'Head Office']);
    });

    it('serves the templates: today and the parents an office may have', async function () {
      const dates = await withTenantTx('alpha', (tx) => readBusinessDates(tx));
      const template = await reader.get('/offices/template').expect(200);
      expect(template.body.openingDate).to.deep.equal(dates.business.split('-').map(Number));
      expect(template.body.allowedParents.map((o: { id: number }) => o.id)).to.have.members([1, 2, 3]);
      // Lagos cannot sit under itself or under Ikeja, which is below it.
      const lagos = await reader.get('/offices/2?template=true').expect(200);
      expect(lagos.body.allowedParents).to.deep.equal([{ id: 1, name: 'Head Office', nameDecorated: 'Head Office' }]);
    });

    it('refuses invalid bodies as Fineract does', async function () {
      const missing = await admin.post('/offices', { parentId: 1, ...dated }).expect(400);
      expect(missing.body.errors.map((e: { userMessageGlobalisationCode: string }) => e.userMessageGlobalisationCode)).to.have.members([
        'validation.msg.office.name.cannot.be.blank',
        'validation.msg.office.openingDate.cannot.be.blank'
      ]);
      const unsupported = await admin.post('/offices', { name: 'X', parentId: 1, openingDate: '04 January 2027', colour: 'red', ...dated }).expect(400);
      expect(firstError(unsupported)).to.include({ userMessageGlobalisationCode: 'error.msg.parameter.unsupported', parameterName: 'colour' });
      const badDate = await admin.post('/offices', { name: 'X', parentId: 1, openingDate: '2027-01-04', ...dated }).expect(400);
      expect(firstError(badDate).userMessageGlobalisationCode).to.equal('validation.msg.invalid.dateFormat.format');
      const tooLong = await admin.post('/offices', { name: 'x'.repeat(51), parentId: 1, openingDate: '04 January 2027', ...dated }).expect(400);
      expect(firstError(tooLong).userMessageGlobalisationCode).to.equal('validation.msg.office.name.exceeds.max.length');
    });

    it('reports a missing parent or office as 404 and a duplicate name as 403 data integrity', async function () {
      const noParent = await admin.post('/offices', { name: 'Abuja', parentId: 99, openingDate: '04 January 2027', ...dated }).expect(404);
      expect(firstError(noParent).userMessageGlobalisationCode).to.equal('error.msg.office.id.invalid');
      await reader.get('/offices/99').expect(404);
      await reader.get('/offices/abc').expect(404);
      const dup = await admin.post('/offices', { name: 'Lagos', parentId: 1, openingDate: '04 January 2027', ...dated }).expect(403);
      expect(dup.body.userMessageGlobalisationCode).to.equal('error.msg.office.duplicate.name');
      expect(firstError(dup).parameterName).to.equal('name');
      const dupExt = await admin.post('/offices', { name: 'Kano', parentId: 1, openingDate: '04 January 2027', externalId: 'LAG', ...dated }).expect(403);
      expect(dupExt.body.userMessageGlobalisationCode).to.equal('error.msg.office.duplicate.externalId');
    });

    it('updates an office and lists what changed', async function () {
      const res = await admin.put('/offices/2', { name: 'Lagos Island', openingDate: '06 January 2027', externalId: 'LAG', ...dated }).expect(200);
      expect(res.body).to.deep.equal({
        officeId: 2,
        resourceId: 2,
        changes: { name: 'Lagos Island', openingDate: '2027-01-06', dateFormat: 'yyyy-MM-dd', locale: 'en' }
      });
      const same = await admin.put('/offices/2', { name: 'Lagos Island' }).expect(200);
      expect(same.body).to.deep.equal({ officeId: 2, resourceId: 2 });
    });

    it('moves an office only while nothing hangs below it, and never the head office', async function () {
      const root = await admin.put('/offices/1', { parentId: 2 }).expect(403);
      expect(firstError(root).userMessageGlobalisationCode).to.equal('error.msg.office.cannot.update.parent.office.of.root.office');
      const withChild = await admin.put('/offices/2', { parentId: 1 }).expect(200); // unchanged parent: no move
      expect(withChild.body.changes).to.equal(undefined);
      // Failed inserts above used up sequence values, as in any PostgreSQL table: take the id returned.
      kanoId = (await admin.post('/offices', { name: 'Kano', parentId: 1, openingDate: '04 January 2027', ...dated }).expect(200)).body.officeId;
      const busy = await admin.put('/offices/2', { parentId: kanoId }).expect(403);
      expect(firstError(busy).userMessageGlobalisationCode).to.equal('error.msg.office.hierarchy.cannot.change');
      // Ikeja has nothing below it: it may move under Kano, and its path follows.
      await admin.put('/offices/3', { parentId: kanoId }).expect(200);
      expect((await reader.get('/offices/3').expect(200)).body).to.include({ hierarchy: `.${kanoId}.3.`, parentName: 'Kano' });
    });
  });

  describe('/staff', function () {
    it('creates, reads and lists staff (FR-ORG-02)', async function () {
      const res = await admin
        .post('/staff', { officeId: 2, firstname: 'Ada', lastname: 'Okafor', isLoanOfficer: true, mobileNo: '08030000000', joiningDate: '04 January 2027', ...dated })
        .expect(200);
      expect(res.body).to.deep.equal({ officeId: 2, resourceId: 1 });
      await admin.post('/staff', { officeId: 1, firstname: 'Bayo', lastname: 'Adeyemi' }).expect(200);

      const ada = await reader.get('/staff/1').expect(200);
      expect(ada.body).to.deep.equal({
        id: 1,
        firstname: 'Ada',
        lastname: 'Okafor',
        displayName: 'Okafor, Ada',
        officeId: 2,
        officeName: 'Lagos Island',
        isLoanOfficer: true,
        mobileNo: '08030000000',
        isActive: true,
        joiningDate: [2027, 1, 4]
      });
      expect((await reader.get('/staff?loanOfficersOnly=true').expect(200)).body.map((s: { id: number }) => s.id)).to.deep.equal([1]);
      expect((await reader.get('/staff?officeId=1').expect(200)).body.map((s: { id: number }) => s.id)).to.deep.equal([2]);
      expect((await reader.get('/staff/1?template=true').expect(200)).body.allowedOffices).to.have.length(4);
    });

    it('lists the staff of an office hierarchy, and deactivated staff only on request', async function () {
      expect((await reader.get('/staff?officeId=1&staffInOfficeHierarchy=true').expect(200)).body).to.have.length(2);
      const res = await admin.put('/staff/2', { isActive: false }).expect(200);
      expect(res.body).to.deep.equal({ officeId: 1, resourceId: 2, changes: { isActive: false } });
      expect((await reader.get('/staff').expect(200)).body.map((s: { id: number }) => s.id)).to.deep.equal([1]);
      expect((await reader.get('/staff?status=inactive').expect(200)).body.map((s: { id: number }) => s.id)).to.deep.equal([2]);
      expect((await reader.get('/staff?status=all').expect(200)).body).to.have.length(2);
      await reader.get('/staff?status=gone').expect(400);
    });

    it('refuses a duplicate display name, an unknown office and an unknown member', async function () {
      const dup = await admin.post('/staff', { officeId: 1, firstname: 'Ada', lastname: 'Okafor' }).expect(403);
      expect(dup.body.userMessageGlobalisationCode).to.equal('error.msg.staff.duplicate.displayName');
      const noOffice = await admin.post('/staff', { officeId: 99, firstname: 'C', lastname: 'D' }).expect(404);
      expect(firstError(noOffice).userMessageGlobalisationCode).to.equal('error.msg.office.id.invalid');
      const noStaff = await admin.put('/staff/99', { firstname: 'X' }).expect(404);
      expect(firstError(noStaff).userMessageGlobalisationCode).to.equal('error.msg.staff.id.invalid');
    });
  });

  describe('/currencies', function () {
    it('enables NGN and the base currency at provisioning, and sets the enabled list exactly (FR-ORG-03)', async function () {
      const before = await reader.get('/currencies').expect(200);
      expect(before.body.selectedCurrencyOptions).to.deep.equal([
        { code: 'NGN', name: 'Nigerian Naira', decimalPlaces: 2, displaySymbol: '₦', nameCode: 'currency.NGN', displayLabel: 'Nigerian Naira (₦)' }
      ]);
      expect(before.body.currencyOptions.length).to.be.greaterThan(30);

      const res = await admin.put('/currencies', { currencies: ['usd', 'NGN'] }).expect(200);
      expect(res.body).to.deep.equal({ changes: { currencies: ['NGN', 'USD'] } });
      const after = await reader.get('/currencies').expect(200);
      expect(after.body.selectedCurrencyOptions.map((c: { code: string }) => c.code)).to.deep.equal(['NGN', 'USD']);
    });

    it('keeps the base currency, and refuses unknown codes (BR-ORG-05)', async function () {
      const base = await admin.put('/currencies', { currencies: ['USD'] }).expect(403);
      expect(firstError(base).userMessageGlobalisationCode).to.equal('error.msg.currency.currencyCode.inUse');
      const unknown = await admin.put('/currencies', { currencies: ['NGN', 'XYZ'] }).expect(404);
      expect(firstError(unknown).userMessageGlobalisationCode).to.equal('error.msg.currency.currencyCode.invalid');
      await admin.put('/currencies', { currencies: [] }).expect(400);
    });
  });

  describe('/paymenttypes', function () {
    it('seeds the rails with stable ids, MANUAL first (FR-ORG-04)', async function () {
      const res = await reader.get('/paymenttypes').expect(200);
      expect(res.body.map((p: { codeName: string }) => p.codeName)).to.deep.equal([
        'MANUAL', 'GIRO', 'REMITA', 'IPPIS', 'PAYSTACK', 'FLUTTERWAVE', 'CORALPAY', 'CGATE', 'ONEPIPE', 'VIDA', 'INSURANCE', 'MIGRATION'
      ]);
      expect((await reader.get('/paymenttypes/1').expect(200)).body).to.deep.equal({
        id: 1,
        name: 'Manual',
        isCashPayment: false,
        position: 1,
        codeName: 'MANUAL',
        isSystemDefined: true,
        isActive: true
      });
    });

    it('creates a type with a code from its name, updates and deletes it', async function () {
      const created = await admin.post('/paymenttypes', { name: 'Bank Transfer', description: 'NIP', isCashPayment: false }).expect(200);
      const id = created.body.resourceId as number;
      expect((await reader.get(`/paymenttypes/${id}`).expect(200)).body).to.include({ codeName: 'BANK_TRANSFER', position: 13, isSystemDefined: false });
      const updated = await admin.put(`/paymenttypes/${id}`, { position: 20, codeName: 'NIP' }).expect(200);
      expect(updated.body).to.deep.equal({ resourceId: id, changes: { position: 20, codeName: 'NIP' } });
      await admin.delete(`/paymenttypes/${id}`).expect(200);
      await reader.get(`/paymenttypes/${id}`).expect(404);
    });

    it('keeps system-defined rails: no delete, no code change, but they can be deactivated', async function () {
      const del = await admin.delete('/paymenttypes/3').expect(403);
      expect(firstError(del).userMessageGlobalisationCode).to.equal('error.msg.paymenttype.system.defined.cannot.be.deleted');
      const code = await admin.put('/paymenttypes/3', { codeName: 'REMITA2' }).expect(403);
      expect(firstError(code).userMessageGlobalisationCode).to.equal('error.msg.paymenttype.system.defined.code.cannot.change');
      await admin.put('/paymenttypes/9', { isActive: false }).expect(200);
      expect((await reader.get('/paymenttypes/9').expect(200)).body.isActive).to.equal(false);
      const dup = await admin.post('/paymenttypes', { name: 'Remita', codeName: 'REMITA_NEW' }).expect(403);
      expect(dup.body.userMessageGlobalisationCode).to.equal('error.msg.paymenttype.duplicate.name');
    });
  });

  describe('/holidays', function () {
    let holidayId: number;

    it('creates a pending holiday for offices and lists it by office (FR-ORG-05)', async function () {
      const res = await admin
        .post('/holidays', {
          name: 'New Year',
          fromDate: '01 January 2027',
          toDate: '01 January 2027',
          reschedulingType: 2,
          repaymentsRescheduledTo: '31 December 2026',
          offices: [{ officeId: 1 }, { officeId: 2 }],
          ...dated
        })
        .expect(200);
      holidayId = res.body.resourceId;
      const one = await reader.get(`/holidays/${holidayId}`).expect(200);
      expect(one.body).to.deep.equal({
        id: holidayId,
        name: 'New Year',
        fromDate: [2027, 1, 1],
        toDate: [2027, 1, 1],
        repaymentsRescheduledTo: [2026, 12, 31],
        status: { id: 100, code: 'holidayStatusType.pending.for.activation', value: 'Pending for activation' },
        reschedulingType: 2,
        offices: [
          { id: 1, name: 'Head Office', nameDecorated: 'Head Office' },
          { id: 2, name: 'Lagos Island', nameDecorated: '....Lagos Island' }
        ]
      });
      expect((await reader.get('/holidays?officeId=2').expect(200)).body.map((h: { officeId: number }) => h.officeId)).to.deep.equal([2]);
      expect((await reader.get(`/holidays?officeId=${kanoId}`).expect(200)).body).to.deep.equal([]);
      const ranged = await reader.get('/holidays?fromDate=02 January 2027&dateFormat=dd MMMM yyyy&locale=en').expect(200);
      expect(ranged.body).to.deep.equal([]);
      expect((await reader.get('/holidays/template').expect(200)).body.map((o: { id: number }) => o.id)).to.deep.equal([1, 2]);
    });

    it('refuses a reschedule date inside the holiday, and unknown offices', async function () {
      const inside = await admin
        .post('/holidays', {
          name: 'Easter',
          fromDate: '26 March 2027',
          toDate: '29 March 2027',
          repaymentsRescheduledTo: '27 March 2027',
          offices: [{ officeId: 1 }],
          ...dated
        })
        .expect(403);
      expect(firstError(inside).userMessageGlobalisationCode).to.equal('error.msg.holiday.repaymentsRescheduledTo.within.holiday');
      const office = await admin
        .post('/holidays', { name: 'Easter', fromDate: '26 March 2027', toDate: '29 March 2027', repaymentsRescheduledTo: '30 March 2027', offices: [{ officeId: 99 }], ...dated })
        .expect(404);
      expect(firstError(office).userMessageGlobalisationCode).to.equal('error.msg.office.id.invalid');
      await admin.post('/holidays', { name: 'Easter', fromDate: '26 March 2027', toDate: '29 March 2027', offices: [], ...dated }).expect(400);
    });

    it('activates a holiday once; then only its name and description change', async function () {
      await admin.post(`/holidays/${holidayId}?command=approve`).expect(400);
      expect((await admin.post(`/holidays/${holidayId}?command=activate`).expect(200)).body).to.deep.equal({ resourceId: holidayId });
      const again = await admin.post(`/holidays/${holidayId}?command=activate`).expect(403);
      expect(firstError(again).userMessageGlobalisationCode).to.equal('error.msg.holiday.already.active');

      const dates = await admin.put(`/holidays/${holidayId}`, { toDate: '02 January 2027', ...dated }).expect(403);
      expect(firstError(dates).userMessageGlobalisationCode).to.equal('error.msg.holiday.active.cannot.change');
      const renamed = await admin.put(`/holidays/${holidayId}`, { name: "New Year's Day", description: 'Public holiday' }).expect(200);
      expect(renamed.body).to.deep.equal({ resourceId: holidayId, changes: { name: "New Year's Day", description: 'Public holiday' } });
    });

    it('feeds the office calendar: the due-date adjustment sees the active holiday (FR-ORG-06)', async function () {
      const lagos = await readCalendar('alpha', 2);
      expect(adjustDueDate('2027-01-01', lagos)).to.equal('2026-12-31');
      const kano = await readCalendar('alpha', kanoId);
      expect(adjustDueDate('2027-01-01', kano)).to.equal('2027-01-01');
    });

    it('deletes a holiday by status', async function () {
      await admin.delete(`/holidays/${holidayId}`).expect(200);
      expect((await reader.get('/holidays').expect(200)).body).to.deep.equal([]);
      expect((await reader.get(`/holidays/${holidayId}`).expect(200)).body.status.id).to.equal(600);
      await admin.delete(`/holidays/${holidayId}`).expect(404);
      expect(adjustDueDate('2027-01-01', await readCalendar('alpha', 2))).to.equal('2027-01-01');
    });
  });

  describe('/workingdays', function () {
    it("starts on Fineract's default and takes a weekday rule and reschedule type (FR-ORG-05)", async function () {
      const before = await reader.get('/workingdays').expect(200);
      expect(before.body).to.deep.equal({
        id: 1,
        recurrence: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR,SA,SU',
        repaymentRescheduleType: { id: 1, code: 'RepaymentRescheduleType.same.day', value: 'same day' },
        extendTermForDailyRepayments: false,
        extendTermForRepaymentsOnHolidays: false
      });
      const res = await admin.put('/workingdays', { recurrence: 'FREQ=WEEKLY;BYDAY=FR,MO,TU,WE,TH', repaymentRescheduleType: 2, locale: 'en' }).expect(200);
      expect(res.body).to.deep.equal({
        resourceId: 1,
        changes: { recurrence: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR', repaymentRescheduleType: 2 }
      });
      expect(adjustDueDate('2027-01-02', await readCalendar('alpha', 1))).to.equal('2027-01-04');
      expect((await reader.get('/workingdays/template').expect(200)).body.repaymentRescheduleOptions).to.have.length(4);
    });

    it('refuses a rule that is not a weekly list of weekdays', async function () {
      const res = await admin.put('/workingdays', { recurrence: 'FREQ=DAILY' }).expect(400);
      expect(firstError(res).userMessageGlobalisationCode).to.equal('validation.msg.workingdays.recurrence.invalid');
      await admin.put('/workingdays', { repaymentRescheduleType: 7 }).expect(400);
    });
  });

  describe('authorisation and the kernel boundary', function () {
    it('needs the write permission: a reader is refused every Organisation command', async function () {
      await reader.post('/offices', { name: 'X', parentId: 1, openingDate: '04 January 2027', ...dated }).expect(403);
      await reader.put('/currencies', { currencies: ['NGN'] }).expect(403);
      await reader.delete('/paymenttypes/1').expect(403);
      await as('READ_OFFICE').get('/staff').expect(403);
    });

    it('records each command with its entity audit', async function () {
      const { rows } = await getPool().query<{ type: string; n: string }>(
        `SELECT c.type, count(a.*) AS n FROM t_alpha.command_log c JOIN t_alpha.entity_audit a ON a.command_id = c.id
          WHERE c.type = 'CREATE_OFFICE' AND c.status = 'SUCCEEDED' GROUP BY c.type`
      );
      expect(rows).to.deep.equal([{ type: 'CREATE_OFFICE', n: '3' }]);
    });

    it('the kernel role cannot delete offices, add currencies or remove the working-days row', async function () {
      for (const sql of [`DELETE FROM office WHERE id = ${kanoId}`, "INSERT INTO currency (code, name, digits_after_decimal) VALUES ('ZZZ', 'Z', 2)", 'DELETE FROM working_days']) {
        const err = await withTenantTx({ tenant: 'alpha', assumeRole: true }, () => withCapability('kernel', (tx) => tx.query(sql))).catch((e: unknown) => e);
        expect(err, sql).to.be.instanceOf(Error);
        expect(String((err as Error).message), sql).to.match(/permission denied/);
      }
    });
  });
});
