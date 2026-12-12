/**
 * The classification engine (ADR-011: Credit risk is the single classification owner; roadmap
 * "Classification engine": "PAR, provisioning and CBN 761 read one classification snapshot"):
 *
 * - COB's CLASSIFICATION step writes one snapshot row per active loan per COB date: its CBN class, days past
 *   due as of that date (from lending's arrears, read through the kernel's exposure source) and its three
 *   exposure amounts; `risk.classification_changed` when a loan moves class; a written-off loan leaves the
 *   snapshot; a date's snapshot is marked complete even with no loans.
 * - The figures agree everywhere: provisioning's lines, the LoanClassification report's rows and each loan's
 *   arrears in the COB report snapshot come from the same rows.
 * - `GET /runreports/LoanClassification`: the exposure basis and the snapshot date printed; refusals.
 * - Structure: the provisioning tables live in the risk schema, and the risk role cannot read lending's.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { BATCH_ROUTES } from '../../../../src/api/fineract/batches.js';
import { BUSINESS_DATE_ROUTES } from '../../../../src/api/fineract/businessdate.js';
import { CLIENT_ROUTES } from '../../../../src/api/fineract/clients.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../../src/api/fineract/loans.js';
import { PROVISIONING_CRITERIA_ROUTES, PROVISIONING_ENTRY_ROUTES } from '../../../../src/api/fineract/provisioning.js';
import { RISK_REPORT_ROUTES } from '../../../../src/api/fineract/risk-reports.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { readClassificationHistory } from '../../../../src/capabilities/risk/contract.js';
import { profileNamed } from '../../../../src/config/profiles.js';
import { installCob } from '../../../../src/jobs/cob.js';
import { readBusinessDates } from '../../../../src/platform/business-date/index.js';
import { CobScheduler, setInlineCob } from '../../../../src/platform/cob/index.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { schemaForCapability } from '../../../../src/platform/tenancy/capabilities.js';
import { withCapability, withTenantTx, type TxHandle } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const TENANT = 'classify';
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const iso = (d: number[]) => `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;
type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string }> };
const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode ?? (res.body as ErrorBody).userMessageGlobalisationCode;
interface ReportRow {
  classId: number;
  className: string;
  currencyCode: string;
  loanCount: number;
  principalOutstanding: number;
  totalOutstanding: number;
  pastDue: number;
  exposure: number;
}

describe('capabilities/risk classification engine (ADR-011)', function () {
  this.timeout(300_000);

  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({
        tenantKey: TENANT,
        actorType: req.get('X-Test-Actor-Type') === 'PLATFORM' ? 'PLATFORM' : 'SERVICE',
        actorId: req.get('X-Test-Actor') ?? 'ops',
        permissions: permissions.split(',').filter(Boolean),
        via: 'BASIC'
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
          { path: '/businessdate', routes: BUSINESS_DATE_ROUTES },
          { path: '/clients', routes: CLIENT_ROUTES },
          { path: '/loanproducts', routes: LOAN_PRODUCT_ROUTES },
          { path: '/loans', routes: LOAN_ROUTES },
          { path: '/batches', routes: BATCH_ROUTES },
          { path: '/provisioningcriteria', routes: PROVISIONING_CRITERIA_ROUTES },
          { path: '/provisioningentries', routes: PROVISIONING_ENTRY_ROUTES },
          { path: '/runreports', routes: RISK_REPORT_ROUTES }
        ]
      })
    );
  const as = (permissions: string, actor = 'ops', actorType: 'SERVICE' | 'PLATFORM' = 'SERVICE') => {
    const headers = (r: request.Test) => r.set('X-Test-Permissions', permissions).set('X-Test-Actor', actor).set('X-Test-Actor-Type', actorType);
    return {
      get: (path: string) => headers(request(app).get(`${API}${path}`)),
      post: (path: string, body: object = {}) => headers(request(app).post(`${API}${path}`)).send(body),
      put: (path: string, body: object = {}) => headers(request(app).put(`${API}${path}`)).send(body)
    };
  };
  const admin = as('ALL_FUNCTIONS,CHECKER_SUPER_USER');
  const scheduler = new CobScheduler();
  const travelTo = async (date: string) => {
    await as('UPDATE_BUSINESS_DATE,PLATFORM_ADMIN', 'platform', 'PLATFORM').post('/businessdate', { type: 'BUSINESS_DATE', date, ...dated }).expect(200);
    const result = await scheduler.catchUp(TENANT);
    expect(result.stopped ?? 'CAUGHT_UP', JSON.stringify(result)).to.not.equal('FAILED');
  };
  const owner = <T>(capability: 'lending' | 'risk', fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability(capability, fn));
  const report = async (query: string) => {
    const res = await admin.get(`/runreports/LoanClassification?genericResultSet=false${query}`).expect(200);
    return { rows: res.body as ReportRow[], meta: JSON.parse(res.headers['x-report-metadata'] as string) as Record<string, unknown> };
  };

  let today: string;
  let clientId: number;
  let onTime: number;
  let late: number;
  let firstDue: string;

  const book = async () => {
    const application = {
      productId: 1, clientId, loanType: 'individual', principal: 90000, loanTermFrequency: 3, loanTermFrequencyType: 2, numberOfRepayments: 3, repaymentEvery: 1,
      repaymentFrequencyType: 2, interestRatePerPeriod: 5, amortizationType: 1, interestType: 1, interestCalculationPeriodType: 1, expectedDisbursementDate: today,
      submittedOnDate: today, transactionProcessingStrategyCode: 'mifos-standard-strategy', ...dated
    };
    const items = [
      { requestId: 1, method: 'POST', relativeUrl: 'loans', body: JSON.stringify(application) },
      { requestId: 2, reference: 1, method: 'POST', relativeUrl: 'loans/$.loanId?command=approve', body: JSON.stringify({ approvedOnDate: today, ...dated }) },
      { requestId: 3, reference: 2, method: 'POST', relativeUrl: 'loans/$.loanId?command=disburse', body: JSON.stringify({ actualDisbursementDate: today, paymentTypeId: 1, ...dated }) }
    ];
    const results = (await admin.post('/batches?enclosingTransaction=true', items as unknown as object).expect(200)).body as Array<{ statusCode: number; body: string }>;
    expect(results.map((r) => r.statusCode), JSON.stringify(results)).to.deep.equal([200, 200, 200]);
    return (JSON.parse(results[0]!.body) as { loanId: number }).loanId;
  };

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await installCob(profileNamed('lender'));
    await provisionTenant({ key: TENANT, name: 'Classification' });
    today = (await withTenantTx(TENANT, (tx) => readBusinessDates(tx))).business;
    clientId = (await admin.post('/clients', { firstname: 'Ada', lastname: 'Obi', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(today, -30), ...dated }).expect(200))
      .body.clientId as number;
    await admin
      .post('/loanproducts', {
        name: 'Classified advance', shortName: 'CLS', currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: 90000, numberOfRepayments: 3,
        repaymentEvery: 1, repaymentFrequencyType: 2, interestRatePerPeriod: 5, interestRateFrequencyType: 2, interestType: 1, amortizationType: 1,
        interestCalculationPeriodType: 1, transactionProcessingStrategyCode: 'mifos-standard-strategy', accountingRule: 1, locale: 'en'
      })
      .expect(200);
    await admin.put('/provisioningcriteria/1', { loanProducts: [{ id: 1 }] }).expect(200);
  });

  after(async function () {
    setInlineCob(undefined);
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  it('keeps provisioning in the risk schema, out of the lending role’s reach', async function () {
    const [moved] = await getPool().query<{ schema: string }>("SELECT table_schema AS schema FROM information_schema.tables WHERE table_name = 'provisioning_entry'").then((r) => r.rows);
    expect(moved!.schema).to.equal(schemaForCapability(TENANT, 'risk'));
    let denied: unknown;
    await owner('risk', (tx) => tx.query('SELECT 1 FROM loan LIMIT 1')).catch((err: unknown) => (denied = err));
    expect(String(denied)).to.match(/permission denied|does not exist/);
  });

  it('marks a date’s snapshot complete even with no loans', async function () {
    await travelTo(addDays(today, 1));
    const { rows, meta } = await report('');
    expect(meta).to.include({ cobDate: today, exposureBasis: 'TOTAL_OUTSTANDING_PRINCIPAL', source: 'classification-snapshot' });
    expect(rows).to.deep.equal([]);
  });

  describe('over loans in close of business', function () {
    before(async function () {
      today = addDays(today, 1);
      onTime = await book();
      late = await book();
      const l = (await admin.get(`/loans/${onTime}?associations=repaymentSchedule`).expect(200)).body;
      const period = (l.repaymentSchedule.periods as Array<{ period?: number; dueDate: number[]; totalDueForPeriod: number }>).find((p) => p.period === 1)!;
      firstDue = iso(period.dueDate);
      await travelTo(firstDue);
      await admin
        .post(`/loans/${onTime}/transactions?command=repayment`, { transactionDate: firstDue, transactionAmount: period.totalDueForPeriod, paymentTypeId: 1, ...dated })
        .expect(200);
      await travelTo(addDays(firstDue, 32));
    });

    it('classes each loan by its days past due at each COB date, and announces class changes', async function () {
      const history = await readClassificationHistory(TENANT, 'LOAN', late);
      const at = (date: string) => history.find((h) => h.cobDate === date)!;
      // Due on firstDue: performing at the close of that day, past due the next.
      expect([at(firstDue).daysPastDue, at(firstDue).categoryId]).to.deep.equal([0, 1]);
      expect([at(addDays(firstDue, 1)).daysPastDue, at(addDays(firstDue, 1)).categoryId]).to.deep.equal([1, 2]);
      expect([at(addDays(firstDue, 30)).daysPastDue, at(addDays(firstDue, 30)).categoryId]).to.deep.equal([30, 2]);
      expect([at(addDays(firstDue, 31)).daysPastDue, at(addDays(firstDue, 31)).categoryId]).to.deep.equal([31, 3]);
      expect(at(addDays(firstDue, 31)).pastDue.isPositive()).to.equal(true);

      const events = await withTenantTx(TENANT, (tx) =>
        tx.query<{ payload: { accountId: number; cobDate: string; fromCategoryId: number; toCategoryId: number } }>(
          "SELECT payload FROM outbox_event WHERE type = 'risk.classification_changed' ORDER BY id"
        )
      );
      expect(events.filter((e) => e.payload.accountId === late).map((e) => [e.payload.cobDate, e.payload.fromCategoryId, e.payload.toCategoryId])).to.deep.equal([
        [addDays(firstDue, 1), 1, 2],
        [addDays(firstDue, 31), 2, 3]
      ]);
    });

    it('gives provisioning, the report and the arrears report one set of figures', async function () {
      const date = addDays(firstDue, 31);
      const { rows, meta } = await report(`&R_asOf=${date}`);
      expect(meta).to.include({ cobDate: date, exposureBasis: 'TOTAL_OUTSTANDING_PRINCIPAL' });
      expect(rows.map((r) => r.className)).to.deep.equal(['PERFORMING', 'PASS_AND_WATCH', 'SUBSTANDARD', 'DOUBTFUL', 'LOST']);
      const classed = rows.filter((r) => r.loanCount > 0);

      const entry = (await admin.post('/provisioningentries', { date, ...dated }).expect(200)).body.resourceId as number;
      const lines = ((await admin.get(`/provisioningentries/entries?entryId=${entry}`).expect(200)).body as {
        pageItems: Array<{ categoryId: number; loanCount: number; exposure: number }>;
      }).pageItems;
      expect(lines.map((l) => [l.categoryId, l.loanCount, l.exposure])).to.deep.equal(classed.map((r) => [r.classId, r.loanCount, r.exposure]));

      // Lending's COB report snapshot counts days in arrears as of the next morning: one day more, the same overdue date.
      const arrears = await owner('lending', (tx) =>
        tx.query<{ loan_id: string; days_in_arrears: number }>('SELECT loan_id, days_in_arrears FROM rpt_loan_snapshot WHERE cob_date = $1 ORDER BY loan_id', [date])
      );
      for (const r of arrears) {
        const row = (await readClassificationHistory(TENANT, 'LOAN', Number(r.loan_id))).find((h) => h.cobDate === date)!;
        expect(r.days_in_arrears, `loan ${r.loan_id}`).to.equal(row.daysPastDue === 0 && r.days_in_arrears === 0 ? 0 : row.daysPastDue + 1);
      }
    });

    it('prints the exposure basis it was asked for', async function () {
      const date = addDays(firstDue, 31);
      const principal = (await report(`&R_asOf=${date}`)).rows;
      const total = await report(`&R_asOf=${date}&R_exposureBasis=TOTAL_OUTSTANDING`);
      const pastDue = await report(`&R_asOf=${date}&R_exposureBasis=PAST_DUE_ONLY`);
      expect(total.meta.exposureBasis).to.equal('TOTAL_OUTSTANDING');
      expect(total.rows.map((r) => r.exposure)).to.deep.equal(total.rows.map((r) => r.totalOutstanding));
      expect(pastDue.rows.map((r) => r.exposure)).to.deep.equal(pastDue.rows.map((r) => r.pastDue));
      expect(principal.map((r) => r.exposure)).to.deep.equal(principal.map((r) => r.principalOutstanding));
      expect(total.rows.find((r) => r.classId === 3)!.exposure).to.be.greaterThan(principal.find((r) => r.classId === 3)!.exposure);
    });

    it('drops a written-off loan from the next snapshot', async function () {
      const date = addDays(firstDue, 32);
      await admin.post(`/loans/${late}/transactions?command=writeoff`, { transactionDate: date, ...dated }).expect(200);
      await travelTo(addDays(date, 1));
      const history = await readClassificationHistory(TENANT, 'LOAN', late);
      expect(history[0]!.cobDate).to.equal(addDays(firstDue, 31));
      const { rows } = await report(`&R_asOf=${date}`);
      expect(rows.find((r) => r.classId === 3)!.loanCount).to.equal(0);
    });

    it('refuses an unknown basis, a date with no snapshot, and callers without the permission', async function () {
      let res = await admin.get('/runreports/LoanClassification?R_exposureBasis=GROSS').expect(400);
      expect(firstCode(res)).to.equal('validation.msg.report.R_exposureBasis.invalid');
      res = await admin.get(`/runreports/LoanClassification?R_asOf=${addDays(firstDue, 400)}`).expect(403);
      expect(firstCode(res)).to.equal('error.msg.report.no.classification.snapshot.for.date');
      await as('READ_LOAN').get('/runreports/LoanClassification').expect(403);
      await as('READ_LOANCLASSIFICATION').get('/runreports/LoanClassification').expect(200);
    });
  });
});
