/**
 * The COB report snapshot, the loan reports it serves, and /jobs (P4, cob-jobs.md FR-COB-04 and §6;
 * reporting.md FR-RPT-03/04; compat R1-R3):
 *
 * - The stock "Aging Detail" bands and office labels.
 * - Before any COB run the reports compute live; after one they read that night's snapshot, which a
 *   repayment the next day does not change until the next COB.
 * - `Aging Detail`: the 15 stock columns, loans in arrears only, by office then account; `R_officeId`
 *   takes the office and those under it.
 * - `ActiveLoansSummary`: the 22 stock columns per office and currency, null overdue sums where no loan is
 *   in arrears, the PAR types, and the filters.
 * - The snapshot step: a rerun replaces the date's rows; old dailies are pruned, month-ends kept.
 * - `/jobs`: Loan COB with its history (cron runs, and a run a user started with executeJob); `COBRunStatus`.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { BATCH_ROUTES } from '../../../../src/api/fineract/batches.js';
import { BUSINESS_DATE_ROUTES } from '../../../../src/api/fineract/businessdate.js';
import { CLIENT_ROUTES } from '../../../../src/api/fineract/clients.js';
import { JOB_ROUTES } from '../../../../src/api/fineract/jobs.js';
import { LOAN_REPORT_ROUTES } from '../../../../src/api/fineract/loan-reports.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../../src/api/fineract/loans.js';
import { OFFICE_ROUTES } from '../../../../src/api/fineract/organisation.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { RUNREPORT_ROUTES } from '../../../../src/api/fineract/runreports.js';
import { daysInArrearsBand, officeLabel, weeksInArrearsBand } from '../../../../src/capabilities/lending/contract.js';
import { snapshotLoans } from '../../../../src/capabilities/lending/loans/snapshots.js';
import { profileNamed } from '../../../../src/config/profiles.js';
import { installCob } from '../../../../src/jobs/cob.js';
import { readBusinessDates } from '../../../../src/platform/business-date/index.js';
import { CobScheduler, setInlineCob } from '../../../../src/platform/cob/index.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { withCapability, withTenantTx, type TxHandle } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const TENANT = 'rptsnap';
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const iso = (d: number[]) => `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;
type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string }> };
const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode ?? (res.body as ErrorBody).userMessageGlobalisationCode;
type Resultset = { columnHeaders: Array<{ columnName: string }>; data: Array<{ row: Array<string | null> }> };

describe('capabilities/lending COB report snapshot, loan reports and /jobs (P4)', function () {
  it('labels arrears with the stock report bands, spacing included', function () {
    expect([0, 6, 7, 8, 14, 15, 21, 22, 84, 85].map(weeksInArrearsBand)).to.deep.equal(['<1', '<1', ' 1', '2', '2', ' 3', ' 3', ' 4', '12', '12+']);
    expect([1, 30, 31, 60, 61, 90, 91, 180, 181, 360, 361].map(daysInArrearsBand)).to.deep.equal([
      '0 - 30',
      '0 - 30',
      '30 - 60',
      '30 - 60',
      '60 - 90',
      '60 - 90',
      '90 - 180',
      '90 - 180',
      '180 - 360',
      '180 - 360',
      '> 360'
    ]);
  });

  it('indents an office name with ".." per level below the head office', function () {
    expect(officeLabel('.', 'Head Office')).to.equal('Head Office');
    expect(officeLabel('.2.', 'Ikeja')).to.equal('..Ikeja');
    expect(officeLabel('.2.5.', 'Allen')).to.equal('....Allen');
  });

  describe('through close of business', function () {
    this.timeout(600_000);

    function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
      const permissions = req.get('X-Test-Permissions');
      if (permissions !== undefined) {
        req.principal = principal({
          tenantKey: TENANT,
          actorType: req.get('X-Test-Actor-Type') === 'PLATFORM' ? 'PLATFORM' : 'SERVICE',
          actorId: 'ops',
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
            { path: '/offices', routes: OFFICE_ROUTES },
            { path: '/clients', routes: CLIENT_ROUTES },
            { path: '/loanproducts', routes: LOAN_PRODUCT_ROUTES },
            { path: '/loans', routes: LOAN_ROUTES },
            { path: '/batches', routes: BATCH_ROUTES },
            { path: '/jobs', routes: JOB_ROUTES },
            { path: '/runreports', routes: RUNREPORT_ROUTES },
            { path: '/runreports', routes: LOAN_REPORT_ROUTES }
          ]
        })
      );
    const as = (permissions: string, actorType: 'SERVICE' | 'PLATFORM' = 'SERVICE') => {
      const headers = (r: request.Test) => r.set('X-Test-Permissions', permissions).set('X-Test-Actor-Type', actorType);
      return {
        get: (path: string) => headers(request(app).get(`${API}${path}`)),
        post: (path: string, body: object = {}) => headers(request(app).post(`${API}${path}`)).send(body)
      };
    };
    const admin = as('ALL_FUNCTIONS');
    const reader = as('ALL_FUNCTIONS_READ');
    const scheduler = new CobScheduler();
    let today: string;
    const moveDate = async (date: string) => {
      await as('UPDATE_BUSINESS_DATE,PLATFORM_ADMIN', 'PLATFORM').post('/businessdate', { type: 'BUSINESS_DATE', date, ...dated }).expect(200);
      today = date;
    };
    const travelTo = async (date: string) => {
      await moveDate(date);
      const result = await scheduler.catchUp(TENANT);
      expect(result.stopped ?? 'CAUGHT_UP', JSON.stringify(result)).to.not.equal('FAILED');
    };
    const lending = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('lending', fn));
    const aging = async (officeId: number) => {
      const res = await reader.get(`/runreports/Aging%20Detail?R_officeId=${officeId}`).expect(200);
      return { body: res.body as Resultset, meta: JSON.parse(res.get('x-report-metadata')!) as Record<string, unknown> };
    };
    const summary = async (query: string) => {
      const res = await reader.get(`/runreports/ActiveLoansSummary?${query}`).expect(200);
      return { body: res.body as Resultset, meta: JSON.parse(res.get('x-report-metadata')!) as Record<string, unknown> };
    };
    const R1 = 'R_currencyId=-1&R_fundId=-1&R_loanOfficerId=-1&R_loanProductId=-1&R_loanPurposeId=-1&R_officeId=1&R_parType=3';

    const mappings = {
      fundSourceAccountId: 5, loanPortfolioAccountId: 9, interestOnLoanAccountId: 30, incomeFromFeeAccountId: 32, incomeFromPenaltyAccountId: 31, writeOffAccountId: 24,
      overpaymentLiabilityAccountId: 19, transfersInSuspenseAccountId: 8, incomeFromRecoveryAccountId: 33
    };
    let productId: number;
    let branchId: number;
    const clients: Record<string, number> = {};
    const loans: Record<string, number> = {};
    const accountNo: Record<string, string> = {};
    let due: string[];

    const book = async (clientId: number) => {
      const application = {
        productId, clientId, loanType: 'individual', principal: 90000, loanTermFrequency: 3, loanTermFrequencyType: 2, numberOfRepayments: 3, repaymentEvery: 1,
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
    const repay = (loanId: number, amount: number) =>
      admin.post(`/loans/${loanId}/transactions?command=repayment`, { transactionDate: today, transactionAmount: amount, paymentTypeId: 1, ...dated }).expect(200);

    before(async function () {
      await ensureTestDatabase();
      await dropAppSchemas(getPool());
      await migratePlatform();
      tenantDirectory.invalidate();
      await installCob(profileNamed('bank'));
      await provisionTenant({ key: TENANT, name: 'Report snapshots' });
      today = (await withTenantTx(TENANT, (tx) => readBusinessDates(tx))).business;
      const opened = addDays(today, -30);
      branchId = (await admin.post('/offices', { name: 'Ikeja', parentId: 1, openingDate: opened, ...dated }).expect(200)).body.resourceId as number;
      for (const [key, officeId, lastname] of [['head', 1, 'Adeyemi'], ['branch', branchId, 'Bello'], ['payer', 1, 'Chukwu']] as const) {
        clients[key] = (await admin.post('/clients', { firstname: 'Ada', lastname, officeId, legalFormId: 1, active: true, activationDate: opened, ...dated }).expect(200)).body
          .clientId as number;
      }
      productId = (
        await admin
          .post('/loanproducts', {
            name: 'Flat monthly', shortName: 'FLM', currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: 90000, numberOfRepayments: 3, repaymentEvery: 1,
            repaymentFrequencyType: 2, interestRatePerPeriod: 5, interestRateFrequencyType: 2, interestType: 1, amortizationType: 1, interestCalculationPeriodType: 1,
            transactionProcessingStrategyCode: 'mifos-standard-strategy', accountingRule: 2, ...mappings, locale: 'en'
          })
          .expect(200)
      ).body.resourceId as number;
      for (const key of ['head', 'branch', 'payer']) {
        loans[key] = await book(clients[key]!);
        accountNo[key] = (await admin.get(`/loans/${loans[key]}`).expect(200)).body.accountNo as string;
      }
      due = ((await admin.get(`/loans/${loans.head}?associations=repaymentSchedule`).expect(200)).body.repaymentSchedule.periods as Array<{ period?: number; dueDate: number[] }>)
        .filter((x) => x.period)
        .map((x) => iso(x.dueDate));
    });

    after(async function () {
      setInlineCob(undefined);
      await dropAppSchemas(getPool());
      await closeSequelize();
      await closePools();
    });

    it('computes live before the first COB run', async function () {
      const { body, meta } = await aging(1);
      expect(meta).to.include({ report: 'Aging Detail', source: 'live', asOf: today });
      expect(body.data).to.deep.equal([]);
      const s = await summary(R1);
      expect(s.meta).to.include({ source: 'live' });
      expect(s.body.data.map((d) => d.row.slice(0, 8))).to.deep.equal([
        ['Head Office', '₦', '2', '2', '0', '180000.000000', '0.000000', '180000.000000'],
        ['..Ikeja', '₦', '1', '1', '0', '90000.000000', '0.000000', '90000.000000']
      ]);
    });

    it('snapshots the active loans when a run succeeds', async function () {
      await travelTo(due[0]!);
      await repay(loans.payer!, 34500);
      await travelTo(addDays(due[0]!, 10));
      const cobDate = addDays(due[0]!, 9);
      const rows = await lending((tx) =>
        tx.query<{ loan_id: string; days_in_arrears: number; principal_repaid: string }>(
          'SELECT loan_id, days_in_arrears, principal_repaid::text FROM rpt_loan_snapshot WHERE cob_date = $1 ORDER BY loan_id',
          [cobDate]
        )
      );
      expect(rows.map((r) => [Number(r.loan_id), r.days_in_arrears, r.principal_repaid])).to.deep.equal([
        [loans.head, 10, '0.000000'],
        [loans.branch, 10, '0.000000'],
        [loans.payer, 0, '30000.000000']
      ]);
      const run = (await reader.get(`/runreports/COBRunStatus?R_fromDate=${cobDate}&R_toDate=${cobDate}`).expect(200)).body as Resultset;
      expect(run.columnHeaders.map((c) => c.columnName)).to.deep.equal(['id', 'cobDate', 'status', 'itemsTotal', 'itemsDone', 'itemsFailed', 'startedAt', 'finishedAt']);
      expect(run.data.map((d) => d.row.slice(1, 6))).to.deep.equal([[cobDate, 'SUCCEEDED', 3, 3, 0]]);
    });

    it('serves Aging Detail from the snapshot: the stock columns, loans in arrears, by office', async function () {
      const { body, meta } = await aging(1);
      expect(meta).to.include({ source: 'snapshot', cobDate: addDays(due[0]!, 9), asOf: addDays(due[0]!, 10), definition: 'fineract-1.9-stock' });
      expect(body.columnHeaders.map((c) => c.columnName)).to.deep.equal([
        'Office/Branch', 'Currency', 'Client Account No.', 'Client Name', 'Account Number', 'Loan Amount', 'Original Principal', 'Original Interest', 'Principal Paid',
        'Interest Paid', 'Principal Overdue', 'Interest Overdue', 'Days in Arrears', 'Weeks In Arrears Band', 'Days in Arrears Band'
      ]);
      const rows = body.data.map((d) => d.row);
      expect(rows.map((r) => [r[0], r[1], r[3], r[4]])).to.deep.equal([
        ['Head Office', '₦', 'Ada Adeyemi', accountNo.head],
        ['..Ikeja', '₦', 'Ada Bello', accountNo.branch]
      ]);
      expect(rows[0]!.slice(5)).to.deep.equal(['90000.000000', '90000.000000', '13500.000000', '0.000000', '0.000000', '30000.000000', '4500.000000', '10', '2', '0 - 30']);
      // veend-tenant takes the loan id from the zero-padded account number (D2.2 §3).
      expect(Number(String(rows[0]![4]).replace(/^0+/, ''))).to.equal(loans.head);

      expect((await aging(branchId)).body.data.map((d) => d.row[4])).to.deep.equal([accountNo.branch]);
      expect((await aging(999)).body.data).to.deep.equal([]);
      const generic = (await reader.get('/runreports/Aging%20Detail?R_officeId=1&genericResultSet=false').expect(200)).body as Array<Record<string, unknown>>;
      expect(generic[0]).to.include({ 'Office/Branch': 'Head Office', 'Days in Arrears Band': '0 - 30' });
    });

    it('serves ActiveLoansSummary per office and currency, at the positions veend-tenant reads', async function () {
      const { body } = await summary(R1);
      expect(body.columnHeaders).to.have.length(22);
      const [head, branch] = body.data.map((d) => d.row);
      // 2 clients, 2 loans, 1 in arrears; principal disbursed, repaid, outstanding, overdue; interest ...; fees.
      expect(head!.slice(0, 17)).to.deep.equal([
        'Head Office', '₦', '2', '2', '1', '180000.000000', '30000.000000', '150000.000000', '30000.000000',
        '27000.000000', '4500.000000', '22500.000000', '4500.000000', '0.000000', '0.000000', '0.000000', '0.000000'
      ]);
      // PAR (type 3): (30000 + 4500 + 0) / (150000 + 22500 + 0).
      expect(head![21]).to.equal('20.00');
      expect(branch!.slice(0, 5)).to.deep.equal(['..Ikeja', '₦', '1', '1', '1']);

      // A branch with no loan in arrears has null overdue sums (SQL's SUM over none), so a null PAR.
      await repay(loans.branch!, 34500);
      await travelTo(addDays(due[0]!, 11));
      const after = (await summary(R1)).body.data.map((d) => d.row);
      expect([after[1]![4], after[1]![8], after[1]![12], after[1]![21]]).to.deep.equal(['0', null, null, null]);

      // PAR types, and the filters.
      expect((await summary(R1.replace('R_parType=3', 'R_parType=1'))).body.data[0]!.row[21]).to.equal('20.00');
      expect((await summary(R1.replace('R_parType=3', 'R_parType=9'))).body.data[0]!.row[21]).to.equal('invalid PAR Type');
      expect((await summary(R1.replace('R_currencyId=-1', 'R_currencyId=NGN'))).body.data).to.have.length(2);
      expect((await summary(R1.replace('R_currencyId=-1', 'R_currencyId=USD'))).body.data).to.deep.equal([]);
      expect((await summary(R1.replace('R_loanProductId=-1', `R_loanProductId=${productId + 100}`))).body.data).to.deep.equal([]);
      expect((await summary(R1.replace('R_loanOfficerId=-1', 'R_loanOfficerId=3'))).body.data).to.deep.equal([]);
      expect((await summary(R1.replace('R_officeId=1', `R_officeId=${branchId}`))).body.data.map((d) => d.row[0])).to.deep.equal(['..Ikeja']);
    });

    it('reads the snapshot, so a repayment shows after the next COB', async function () {
      const before = (await aging(1)).body.data.map((d) => d.row[4]);
      expect(before).to.deep.equal([accountNo.head]);
      await repay(loans.head!, 34500);
      expect((await aging(1)).body.data.map((d) => d.row[4])).to.deep.equal([accountNo.head]);
      await travelTo(addDays(due[0]!, 12));
      expect((await aging(1)).body.data).to.deep.equal([]);
    });

    it('refuses a report without its mandatory parameters', async function () {
      let res = await reader.get('/runreports/Aging%20Detail').expect(400);
      expect(firstCode(res)).to.equal('validation.msg.report.R_officeId.cannot.be.blank');
      res = await reader.get('/runreports/ActiveLoansSummary?R_officeId=1').expect(400);
      expect(firstCode(res)).to.equal('validation.msg.report.R_parType.cannot.be.blank');
      res = await reader.get('/runreports/Aging%20Detail?R_officeId=x').expect(400);
      expect(firstCode(res)).to.equal('validation.msg.report.R_officeId.invalid');
      await as('READ_LOAN').get('/runreports/Aging%20Detail?R_officeId=1').expect(403);
      await as('READ_AGINGDETAIL').get('/runreports/Aging%20Detail?R_officeId=1').expect(200);
    });

    it('replaces the date on a rerun and prunes old dailies, keeping month-ends', async function () {
      const cobDate = addDays(due[0]!, 11);
      const count = () => lending(async (tx) => Number((await tx.query<{ n: string }>('SELECT count(*) AS n FROM rpt_loan_snapshot WHERE cob_date = $1', [cobDate]))[0]!.n));
      const active = await count();
      const stats: Record<string, unknown> = {};
      await lending((tx) => snapshotLoans({ tx, tenantKey: TENANT, cobDate, runId: 0, stats }));
      expect(await count()).to.equal(active);
      expect(stats.reportSnapshot).to.include({ loans: active });

      const old = addDays(cobDate, -40);
      const monthEnd = new Date(Date.UTC(Number(old.slice(0, 4)), Number(old.slice(5, 7)) - 1, 0)).toISOString().slice(0, 10);
      const dailyOld = monthEnd === old ? addDays(old, -1) : old;
      await lending((tx) =>
        tx.execute(
          `INSERT INTO rpt_loan_snapshot SELECT d::date, loan_id, loan_account_no, product_id, currency_code, office_id, office_hierarchy, office_name, client_id,
             client_account_no, client_name, loan_amount, principal_disbursed, principal_repaid, principal_outstanding, principal_overdue, interest_charged,
             interest_repaid, interest_outstanding, interest_overdue, fee_charged, fee_repaid, fee_outstanding, fee_overdue, penalty_charged, penalty_repaid,
             penalty_outstanding, penalty_overdue, days_in_arrears, overdue_since, delinquency_range_id, npa
             FROM rpt_loan_snapshot, unnest(ARRAY[$2::date, $3::date]) AS d WHERE cob_date = $1`,
          [cobDate, dailyOld, monthEnd]
        )
      );
      await lending((tx) => snapshotLoans({ tx, tenantKey: TENANT, cobDate, runId: 0, stats }));
      const dates = await lending(async (tx) =>
        (await tx.query<{ d: string }>("SELECT DISTINCT to_char(cob_date, 'YYYY-MM-DD') AS d FROM rpt_loan_snapshot WHERE cob_date < $1::date - 31 ORDER BY 1", [cobDate])).map((r) => r.d)
      );
      expect(dates).to.deep.equal([monthEnd]);
      // The reports still read the latest snapshot.
      expect((await aging(1)).meta).to.include({ cobDate: addDays(due[0]!, 11) });
    });

    it('lists Loan COB in /jobs with its run history', async function () {
      const jobs = (await reader.get('/jobs').expect(200)).body as Array<Record<string, unknown>>;
      expect(jobs.map((j) => [j.jobId, j.displayName, j.shortName, j.active, j.currentlyRunning])).to.deep.equal([[1, 'Loan COB', 'LA_COB', true, false]]);
      expect(jobs[0]!.lastRunHistory).to.include({ status: 'success', triggerType: 'cron' });
      expect(jobs[0]!.nextRunTime).to.be.a('string');
      const one = (await reader.get('/jobs/1').expect(200)).body as Record<string, unknown>;
      expect(one).to.include({ jobId: 1, displayName: 'Loan COB' });

      const history = (await reader.get('/jobs/1/runhistory').expect(200)).body as { totalFilteredRecords: number; pageItems: Array<Record<string, unknown>> };
      const runs = (await reader.get('/runreports/COBRunStatus').expect(200)).body as Resultset;
      expect(history.totalFilteredRecords).to.equal(runs.data.length);
      expect(history.pageItems[0]).to.include.keys('version', 'jobRunStartTime', 'jobRunEndTime', 'status', 'triggerType');
      const page = (await reader.get('/jobs/1/runhistory?offset=1&limit=1').expect(200)).body as { totalFilteredRecords: number; pageItems: Array<{ version: number }> };
      expect(page.pageItems.map((r) => r.version)).to.deep.equal([history.pageItems[1]!.version]);

      let res = await reader.get('/jobs/9').expect(404);
      expect(firstCode(res)).to.equal('error.msg.sheduler.job.id.invalid');
      res = await reader.get('/jobs/1/runhistory?limit=0').expect(400);
      expect(firstCode(res)).to.equal('validation.msg.schedulerjob.limit.invalid');
    });

    it('starts the next due COB date on executeJob; the clock finishes it as an application run', async function () {
      // Up to date: nothing to start.
      await admin.post('/jobs/1?command=executeJob').expect(202);
      await moveDate(addDays(due[0]!, 13));
      const res = await as('EXECUTEJOB_SCHEDULER').post('/jobs/1?command=executeJob').expect(202);
      expect(res.text).to.equal('');
      expect(((await reader.get('/jobs/1').expect(200)).body as { currentlyRunning: boolean }).currentlyRunning).to.equal(true);
      // A run in progress: no second start.
      await admin.post('/jobs/1?command=executeJob').expect(202);
      await scheduler.catchUp(TENANT);
      const [latest] = ((await reader.get('/jobs/1/runhistory?limit=1').expect(200)).body as { pageItems: Array<Record<string, unknown>> }).pageItems;
      expect(latest).to.include({ status: 'success', triggerType: 'application' });
      const snapshotDates = await lending(async (tx) => (await tx.query<{ d: string }>("SELECT to_char(max(cob_date), 'YYYY-MM-DD') AS d FROM rpt_loan_snapshot"))[0]!.d);
      expect(snapshotDates).to.equal(addDays(due[0]!, 12));

      expect(firstCode(await admin.post('/jobs/1?command=run').expect(400))).to.equal('validation.msg.schedulerjob.command.is.not.one.of.expected.enumerations');
      await as('READ_SCHEDULER').post('/jobs/1?command=executeJob').expect(403);
      expect(firstCode(await admin.post('/jobs/7?command=executeJob').expect(404))).to.equal('error.msg.sheduler.job.id.invalid');
    });
  });
});
