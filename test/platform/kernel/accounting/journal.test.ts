/**
 * The posting desk over HTTP (05-modules/accounting.md FR-ACC-04, FR-ACC-05, FR-ACC-07):
 * - `POST /journalentries`: a manual entry, always held for a checker (maker-checker mandatory) unless the
 *   maker holds CHECKER_SUPER_USER; refused with Fineract's codes when it breaks a ledger rule.
 * - `POST /journalentries/{transactionId}?command=reverse`: mirrors a manual entry, once.
 * - `GET /runreports/TrialBalance`: debits equal credits, as of a date, per office and currency.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { GL_ACCOUNT_ROUTES } from '../../../../src/api/fineract/glaccounts.js';
import { GL_CLOSURE_ROUTES } from '../../../../src/api/fineract/glclosures.js';
import { JOURNAL_ENTRY_ROUTES } from '../../../../src/api/fineract/journalentries.js';
import { MAKERCHECKER_ROUTES } from '../../../../src/api/fineract/makercheckers.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { RUNREPORT_ROUTES } from '../../../../src/api/fineract/runreports.js';
import { addDays, readBusinessDate } from '../../../../src/platform/business-date/index.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { withCapability, withTenantTx, type TxHandle } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const TENANT = 'desk';
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };

type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string; parameterName?: string }> };
interface JournalLine {
  glAccountId: number;
  entryType: { value: 'DEBIT' | 'CREDIT' };
  amount: number;
  transactionId: string;
  manualEntry: boolean;
  reversed: boolean;
  comments?: string;
  referenceNumber?: string;
}
interface TrialBalanceAnswer {
  columnHeaders: Array<{ columnName: string }>;
  data: Array<{ row: [number, string, string, string, string, number, number] }>;
}

describe('kernel/accounting posting desk over HTTP (P3)', function () {
  this.timeout(120000);

  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({ tenantKey: TENANT, actorType: 'SERVICE', actorId: req.get('X-Test-Actor') ?? 'admin', permissions: permissions.split(',').filter(Boolean) });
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
          { path: '/glaccounts', routes: GL_ACCOUNT_ROUTES },
          { path: '/glclosures', routes: GL_CLOSURE_ROUTES },
          { path: '/journalentries', routes: JOURNAL_ENTRY_ROUTES },
          { path: '/makercheckers', routes: MAKERCHECKER_ROUTES },
          { path: '/runreports', routes: RUNREPORT_ROUTES }
        ]
      })
    );

  const as = (permissions: string, actor = 'admin') => {
    const set = (r: request.Test) => r.set('X-Test-Permissions', permissions).set('X-Test-Actor', actor).set('Fineract-Platform-TenantId', TENANT);
    return {
      get: (path: string) => set(request(app).get(`${API}${path}`)),
      post: (path: string, body: object = {}) => set(request(app).post(`${API}${path}`)).send(body),
      put: (path: string, body: object) => set(request(app).put(`${API}${path}`)).send(body)
    };
  };
  const admin = as('ALL_FUNCTIONS');
  /** Finance staff: their stored role is what a held entry runs with once approved. */
  const finance = as('CREATE_JOURNALENTRY,REVERSE_JOURNALENTRY,READ_JOURNALENTRY', 'finance');
  const checker = as('CREATE_JOURNALENTRY_CHECKER,READ_JOURNALENTRY', 'checker');
  /** A financial controller, whose entries are never held. */
  const controller = as('CHECKER_SUPER_USER,CREATE_JOURNALENTRY,REVERSE_JOURNALENTRY,READ_JOURNALENTRY', 'controller');
  const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode ?? (res.body as ErrorBody).userMessageGlobalisationCode;

  let businessDate: string;
  /** A manual entry as a Fineract client sends it: Dr bank charges, Cr the operating account. */
  const entry = (overrides: object = {}) => ({
    officeId: 1,
    currencyCode: 'NGN',
    transactionDate: businessDate,
    referenceNumber: 'BANK-STMT-0001',
    comments: 'Bank charges for the month',
    debits: [{ glAccountId: 27, amount: 1250.5 }],
    credits: [{ glAccountId: 5, amount: 1250.5 }],
    ...dated,
    ...overrides
  });
  const lines = async (transactionId: string) =>
    ((await admin.get(`/journalentries?transactionId=${transactionId}`).expect(200)).body as { pageItems: JournalLine[] }).pageItems;
  const owner = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('kernel', fn));
  const ledgerTotal = () =>
    owner(async (tx) => Number((await tx.query<{ net: string | null }>('SELECT sum(debit - credit)::text AS net FROM journal_line'))[0]!.net ?? 0));

  const entryCount = () => owner(async (tx) => Number((await tx.query<{ n: string }>('SELECT count(*)::text AS n FROM journal_entry'))[0]!.n));

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: TENANT, name: 'Desk' });
    businessDate = await withTenantTx(TENANT, (tx) => readBusinessDate(tx));
    await withTenantTx(TENANT, async (tx) => {
      const [role] = await tx.query<{ id: string }>("INSERT INTO role (name, description) VALUES ('FINANCE_DESK', 'Manual journal entries') RETURNING id");
      await tx.execute("INSERT INTO role_permission (role_id, permission_code) SELECT $1, unnest(ARRAY['CREATE_JOURNALENTRY', 'REVERSE_JOURNALENTRY', 'READ_JOURNALENTRY'])", [role!.id]);
      await tx.execute("INSERT INTO principal_role (principal_type, principal_id, role_id) VALUES ('SERVICE', 'finance', $1)", [role!.id]);
    });
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('creating a manual entry (FR-ACC-04)', function () {
    it('holds it for a checker, who releases it under a new transactionId', async function () {
      const held = await finance.post('/journalentries', entry({ debits: [{ glAccountId: 27, amount: 1250.5, comments: 'Account maintenance' }] })).expect(200);
      expect(held.body).to.have.keys(['commandId']);
      expect(await entryCount()).to.equal(0);

      await as('READ_JOURNALENTRY', 'reader').post(`/makercheckers/${held.body.commandId}?command=approve`).expect(403);
      const released = await checker.post(`/makercheckers/${held.body.commandId}?command=approve`).expect(200);
      // The id names the command that posted it: the approval's, not the held request's.
      expect(released.body).to.include({ officeId: 1 });
      expect(released.body.transactionId).to.match(/^M\d+$/);

      const posted = await lines(released.body.transactionId as string);
      expect(posted.map((l) => `${l.entryType.value} ${l.glAccountId} ${l.amount}`).sort()).to.deep.equal(['CREDIT 5 1250.5', 'DEBIT 27 1250.5']);
      expect(posted.every((l) => l.manualEntry && !l.reversed && l.referenceNumber === 'BANK-STMT-0001')).to.equal(true);
      // A line's own comment wins; the entry's comment fills in for the others.
      expect(posted.find((l) => l.entryType.value === 'DEBIT')!.comments).to.equal('Account maintenance');
      expect(posted.find((l) => l.entryType.value === 'CREDIT')!.comments).to.equal('Bank charges for the month');
      expect(await ledgerTotal()).to.equal(0);
    });

    it('is held even for ALL_FUNCTIONS, and runs at once only for CHECKER_SUPER_USER', async function () {
      expect((await admin.post('/journalentries', entry()).expect(200)).body).to.have.keys(['commandId']);
      const direct = await controller.post('/journalentries', entry({ debits: [{ glAccountId: 28, amount: 300 }, { glAccountId: 26, amount: 200 }], credits: [{ glAccountId: 5, amount: 500 }] })).expect(200);
      expect(direct.body).to.include({ officeId: 1 });
      expect(direct.body.transactionId).to.match(/^M\d+$/);
      expect((await lines(direct.body.transactionId as string)).length).to.equal(3);
    });

    it('refuses what breaks a ledger rule, with Fineract\'s codes', async function () {
      const refused = async (body: object, status = 403) => firstCode(await controller.post('/journalentries', body).expect(status));
      expect(await refused(entry({ transactionDate: addDays(businessDate, 1) }))).to.equal('error.msg.glJournalEntry.invalid.future.date');
      expect(await refused(entry({ credits: [] }))).to.equal('error.msg.glJournalEntry.invalid.no.debits.or.credits');
      expect(await refused(entry({ credits: [{ glAccountId: 5, amount: 1250 }] }))).to.equal('error.msg.glJournalEntry.invalid.mismatch.debits.credits');
      expect(await refused(entry({ debits: [{ glAccountId: 27, amount: 0 }], credits: [{ glAccountId: 5, amount: 0 }] }))).to.equal('error.msg.glJournalEntry.invalid.empty.account.or.amount');
      // The loan portfolio takes postings from loans only.
      expect(await refused(entry({ debits: [{ glAccountId: 9, amount: 1250.5 }] }))).to.equal('error.msg.glJournalEntry.invalid.account.manual.adjustments.not.permitted');
      // An unused account (25, the provision expense, is held by the seeded provisioning criteria; 26 has a balance by now).
      await admin.put('/glaccounts/13', { disabled: true }).expect(200);
      expect(await refused(entry({ debits: [{ glAccountId: 13, amount: 1250.5 }] }))).to.equal('error.msg.glJournalEntry.invalid.account.disabled');
      await admin.put('/glaccounts/13', { disabled: false }).expect(200);
      expect(await refused(entry({ officeId: 99 }), 404)).to.equal('error.msg.office.id.invalid');
      expect(await refused(entry({ currencyCode: 'XAF' }), 404)).to.equal('error.msg.currency.currencyCode.invalid');
      expect(await refused(entry({ unknownField: 1 }), 400)).to.equal('error.msg.parameter.unsupported');
      expect(await ledgerTotal()).to.equal(0);
    });

    it('refuses a date in a closed period', async function () {
      await admin.post('/glclosures', { officeId: 1, closingDate: addDays(businessDate, -10), ...dated }).expect(200);
      expect(firstCode(await controller.post('/journalentries', entry({ transactionDate: addDays(businessDate, -10) })).expect(403))).to.equal(
        'error.msg.glJournalEntry.invalid.accounting.closed'
      );
      await controller.post('/journalentries', entry({ transactionDate: addDays(businessDate, -9) })).expect(200);
    });

    it('needs CREATE_JOURNALENTRY', async function () {
      await as('READ_JOURNALENTRY').post('/journalentries', entry()).expect(403);
    });
  });

  describe('reversing a manual entry (FR-ACC-05)', function () {
    it('mirrors it once, under a new transactionId, and flags both sides', async function () {
      const original = (await controller.post('/journalentries', entry({ referenceNumber: 'TO-REVERSE' })).expect(200)).body.transactionId as string;
      const reversed = await finance.post(`/journalentries/${original}?command=reverse`, { comments: 'Posted twice' }).expect(200);
      const reversal = reversed.body.transactionId as string;
      expect(reversal).to.match(/^M\d+$/).and.not.equal(original);

      const mirror = await lines(reversal);
      expect(mirror.map((l) => `${l.entryType.value} ${l.glAccountId} ${l.amount}`).sort()).to.deep.equal(['CREDIT 27 1250.5', 'DEBIT 5 1250.5']);
      expect(mirror.every((l) => l.comments === 'Posted twice')).to.equal(true);
      expect((await lines(original)).every((l) => l.reversed)).to.equal(true);
      expect(await ledgerTotal()).to.equal(0);

      expect(firstCode(await finance.post(`/journalentries/${original}?command=reverse`, {}).expect(404))).to.equal('error.msg.journalEntries.transactionId.invalid');
      expect(firstCode(await finance.post(`/journalentries/${reversal}?command=reverse`, {}).expect(404))).to.equal('error.msg.journalEntries.transactionId.invalid');
    });

    it('answers 404 for a transactionId with no manual entry, 400 for an unknown command, 403 without the permission', async function () {
      expect(firstCode(await finance.post('/journalentries/L12?command=reverse', {}).expect(404))).to.equal('error.msg.journalEntries.transactionId.invalid');
      await finance.post('/journalentries/M1?command=undo', {}).expect(400);
      await as('READ_JOURNALENTRY').post('/journalentries/M1?command=reverse', {}).expect(403);
    });
  });

  describe('GET /runreports/TrialBalance (FR-ACC-07, BR-ACC-08)', function () {
    const report = async (query = '') => (await as('READ_TRIALBALANCE', 'reader').get(`/runreports/TrialBalance${query}`).expect(200)).body as TrialBalanceAnswer;
    const totals = (answer: TrialBalanceAnswer) =>
      answer.data.reduce((t, { row }) => ({ debit: t.debit + Math.round(row[5] * 100), credit: t.credit + Math.round(row[6] * 100) }), { debit: 0, credit: 0 });

    it('lists each account with a balance on its side, and debits equal credits', async function () {
      const answer = await report();
      expect(answer.columnHeaders.map((c) => c.columnName)).to.deep.equal(['glAccountId', 'glCode', 'glAccountName', 'glAccountType', 'currencyCode', 'debit', 'credit']);
      const byId = new Map(answer.data.map(({ row }) => [row[0], row]));
      expect(byId.get(27)).to.deep.equal([27, '54000', 'Bank charges', 'EXPENSE', 'NGN', 2501, 0]);
      expect(byId.get(5)!.slice(5)).to.deep.equal([0, 3001]);
      const { debit, credit } = totals(answer);
      expect(debit).to.equal(credit).and.to.be.greaterThan(0);
    });

    it('reports as of R_endDate, for an office and a currency, and as plain rows on request', async function () {
      expect((await report(`?R_endDate=${addDays(businessDate, -11)}`)).data).to.deep.equal([]);
      const early = await report(`?R_endDate=${addDays(businessDate, -9)}`);
      expect(totals(early)).to.deep.equal({ debit: 125050, credit: 125050 });
      expect(totals(await report('?R_officeId=1&R_currencyCode=NGN'))).to.deep.equal(totals(await report()));
      expect((await report('?R_currencyCode=USD')).data).to.deep.equal([]);

      const plain = (await as('READ_TRIALBALANCE').get('/runreports/TrialBalance?genericResultSet=false').expect(200)).body as Array<Record<string, unknown>>;
      expect(plain.find((r) => r.glAccountId === 27)).to.deep.equal({ glAccountId: 27, glCode: '54000', glAccountName: 'Bank charges', glAccountType: 'EXPENSE', currencyCode: 'NGN', debit: 2501, credit: 0 });
    });

    it('refuses a malformed date and a caller without READ_TRIALBALANCE', async function () {
      expect(firstCode(await as('READ_TRIALBALANCE').get('/runreports/TrialBalance?R_endDate=31-12-2026').expect(400))).to.equal('validation.msg.report.R_endDate.invalid.date.format');
      await as('READ_JOURNALENTRY').get('/runreports/TrialBalance').expect(403);
      await as('ALL_FUNCTIONS_READ').get('/runreports/TrialBalance').expect(200);
    });
  });
});
