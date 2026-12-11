/**
 * Arrears and delinquency (P4, 05-modules/cob-jobs.md §14):
 *
 * - The pure rules: days past due from the oldest overdue instalment, the arrears tolerance and grace,
 *   the range lookup and the overlap check.
 * - `/delinquency/ranges` and `/delinquency/buckets` in Fineract's shapes and error codes.
 * - A loan carried through close of business for months: each run classifies it as of the next day,
 *   the tag history records each range, a repayment moves it back online, and payoff lifts the tag.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { BATCH_ROUTES } from '../../../../src/api/fineract/batches.js';
import { BUSINESS_DATE_ROUTES } from '../../../../src/api/fineract/businessdate.js';
import { CLIENT_ROUTES } from '../../../../src/api/fineract/clients.js';
import { DELINQUENCY_ROUTES } from '../../../../src/api/fineract/delinquency.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../../src/api/fineract/loans.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { arrearsOf, overlaps, rangeFor } from '../../../../src/capabilities/lending/contract.js';
import { profileNamed } from '../../../../src/config/profiles.js';
import { installCob } from '../../../../src/jobs/cob.js';
import { readBusinessDates } from '../../../../src/platform/business-date/index.js';
import { CobScheduler, setInlineCob } from '../../../../src/platform/cob/index.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { Money } from '../../../../src/platform/money/index.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { withTenantTx } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const TENANT = 'dlq';
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const iso = (d: number[]) => `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;
const asArray = (d: string) => d.split('-').map(Number);
type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string; parameterName?: string }> };
const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode ?? (res.body as ErrorBody).userMessageGlobalisationCode;

describe('capabilities/lending arrears and delinquency (P4)', function () {
  describe('the rules', function () {
    const NGN = (v: string) => Money.of(v, 'NGN');
    const inst = (number: number, dueDate: string, principal: string, paid = '0') => ({
      number,
      fromDate: addDays(dueDate, -30),
      dueDate,
      components: { PRINCIPAL: NGN(principal), INTEREST: NGN('0'), FEE: NGN('0'), PENALTY: NGN('0') },
      paid: { PRINCIPAL: NGN(paid) }
    });
    const schedule = [inst(1, '2027-02-01', '1000'), inst(2, '2027-03-01', '1000'), inst(3, '2027-04-01', '1000')];
    const none = { tolerance: NGN('0'), graceDays: 0 };

    it('counts days from the oldest instalment due before the day and not settled', function () {
      expect(arrearsOf(schedule, '2027-02-01', 'NGN', none)).to.include({ pastDueDays: 0, delinquentDays: 0, nextDueDate: '2027-02-01' });
      const a = arrearsOf(schedule, '2027-03-05', 'NGN', none);
      expect(a).to.include({ overdueSince: '2027-02-01', pastDueDays: 32, delinquentDays: 32, delinquentDate: '2027-02-01', nextDueDate: '2027-02-01' });
      expect(a.overdueAmount.toApiNumber()).to.equal(2000);
      // Instalment 1 paid: instalment 2 is the oldest overdue.
      const paid = [inst(1, '2027-02-01', '1000', '1000'), ...schedule.slice(1)];
      expect(arrearsOf(paid, '2027-03-05', 'NGN', none)).to.include({ overdueSince: '2027-03-01', pastDueDays: 4, nextDueDate: '2027-03-01' });
    });

    it('applies the arrears tolerance and grace (inArrearsTolerance, graceOnArrearsAgeing)', function () {
      const short = [inst(1, '2027-02-01', '1000', '995'), ...schedule.slice(1)];
      // ₦5 left is within a ₦10 tolerance: not overdue.
      expect(arrearsOf(short, '2027-02-20', 'NGN', { tolerance: NGN('10'), graceDays: 0 })).to.include({ pastDueDays: 0 });
      expect(arrearsOf(short, '2027-02-20', 'NGN', none)).to.include({ pastDueDays: 19 });
      const graced = arrearsOf(schedule, '2027-02-04', 'NGN', { tolerance: NGN('0'), graceDays: 5 });
      expect(graced).to.include({ pastDueDays: 3, delinquentDays: 0, delinquentDate: '2027-02-06' });
      expect(arrearsOf(schedule, '2027-02-10', 'NGN', { tolerance: NGN('0'), graceDays: 5 })).to.include({ pastDueDays: 9, delinquentDays: 4 });
    });

    const CBN = [
      { id: 1, classification: 'PASS_AND_WATCH', minimumAgeDays: 1, maximumAgeDays: 30 },
      { id: 2, classification: 'SUBSTANDARD', minimumAgeDays: 31, maximumAgeDays: 60 },
      { id: 3, classification: 'DOUBTFUL', minimumAgeDays: 61, maximumAgeDays: 90 },
      { id: 4, classification: 'LOST', minimumAgeDays: 91 }
    ];

    it('looks the range up by delinquent days, at the band edges', function () {
      const at = (days: number) => rangeFor(CBN, days)?.classification;
      expect([0, 1, 30, 31, 60, 61, 90, 91, 5000].map(at)).to.deep.equal([
        undefined, 'PASS_AND_WATCH', 'PASS_AND_WATCH', 'SUBSTANDARD', 'SUBSTANDARD', 'DOUBTFUL', 'DOUBTFUL', 'LOST', 'LOST'
      ]);
      // A gap between bands is performing.
      expect(rangeFor([CBN[0]!, CBN[2]!], 45)).to.equal(undefined);
    });

    it('finds overlapping bands, open-ended ones included', function () {
      expect(overlaps(CBN[0]!, CBN[1]!)).to.equal(false);
      expect(overlaps(CBN[0]!, { id: 9, classification: 'X', minimumAgeDays: 30, maximumAgeDays: 40 })).to.equal(true);
      expect(overlaps(CBN[3]!, { id: 9, classification: 'X', minimumAgeDays: 500 })).to.equal(true);
      expect(overlaps(CBN[2]!, { id: 9, classification: 'X', minimumAgeDays: 91 })).to.equal(false);
    });
  });

  describe('over HTTP and close of business', function () {
    this.timeout(300_000);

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
            { path: '/clients', routes: CLIENT_ROUTES },
            { path: '/delinquency', routes: DELINQUENCY_ROUTES },
            { path: '/loanproducts', routes: LOAN_PRODUCT_ROUTES },
            { path: '/loans', routes: LOAN_ROUTES },
            { path: '/batches', routes: BATCH_ROUTES }
          ]
        })
      );

    const as = (permissions: string, actorType: 'SERVICE' | 'PLATFORM' = 'SERVICE') => {
      const headers = (r: request.Test) => r.set('X-Test-Permissions', permissions).set('X-Test-Actor-Type', actorType);
      return {
        get: (path: string) => headers(request(app).get(`${API}${path}`)),
        post: (path: string, body: object = {}) => headers(request(app).post(`${API}${path}`)).send(body),
        put: (path: string, body: object = {}) => headers(request(app).put(`${API}${path}`)).send(body),
        delete: (path: string) => headers(request(app).delete(`${API}${path}`))
      };
    };
    const admin = as('ALL_FUNCTIONS');
    const moveBusinessDate = (date: string) => as('UPDATE_BUSINESS_DATE,PLATFORM_ADMIN', 'PLATFORM').post('/businessdate', { type: 'BUSINESS_DATE', date, ...dated }).expect(200);
    const scheduler = new CobScheduler();
    /** Move the business date and close every day before it. */
    const travelTo = async (date: string) => {
      await moveBusinessDate(date);
      const result = await scheduler.catchUp(TENANT);
      expect(result.stopped ?? 'CAUGHT_UP', JSON.stringify(result)).to.not.equal('FAILED');
    };
    const events = (loanId: number, type: string) =>
      withTenantTx(TENANT, (tx) =>
        tx.query<{ payload: Record<string, unknown> }>('SELECT payload FROM outbox_event WHERE type = $1 AND aggregate_id = $2 ORDER BY id', [type, loanId])
      ).then((rows) => rows.map((r) => r.payload));

    let today: string;
    let clientId: number;

    before(async function () {
      await ensureTestDatabase();
      await dropAppSchemas(getPool());
      await migratePlatform();
      tenantDirectory.invalidate();
      await installCob(profileNamed('bank'));
      await provisionTenant({ key: TENANT, name: 'Delinquency' });
      today = (await withTenantTx(TENANT, (tx) => readBusinessDates(tx))).business;
      clientId = (await admin.post('/clients', { firstname: 'Bola', lastname: 'Ade', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(today, -30), ...dated }).expect(200))
        .body.clientId as number;
      // No accounting, so the scenario is about arrears alone.
      await admin
        .post('/loanproducts', {
          name: 'Arrears advance', shortName: 'ARR', currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: 90000, numberOfRepayments: 3,
          repaymentEvery: 1, repaymentFrequencyType: 2, interestRatePerPeriod: 5, interestRateFrequencyType: 2, interestType: 1, amortizationType: 1,
          interestCalculationPeriodType: 1, transactionProcessingStrategyCode: 'mifos-standard-strategy', accountingRule: 1, locale: 'en'
        })
        .expect(200);
    });

    after(async function () {
      setInlineCob(undefined);
      await dropAppSchemas(getPool());
      await closeSequelize();
      await closePools();
    });

    describe('/delinquency', function () {
      it('serves the seeded CBN ranges and bucket, and gives new products the default bucket', async function () {
        const ranges = (await admin.get('/delinquency/ranges').expect(200)).body as Array<{ classification: string; minimumAgeDays: number; maximumAgeDays?: number }>;
        expect(ranges.map((r) => [r.classification, r.minimumAgeDays, r.maximumAgeDays ?? null])).to.deep.equal([
          ['PASS_AND_WATCH', 1, 30],
          ['SUBSTANDARD', 31, 60],
          ['DOUBTFUL', 61, 90],
          ['LOST', 91, null]
        ]);
        const bucket = (await admin.get('/delinquency/buckets/1').expect(200)).body;
        expect(bucket).to.include({ id: 1, name: 'CBN MFB prudential' });
        expect(bucket.ranges).to.have.length(4);
        const product = (await admin.get('/loanproducts/1?template=true').expect(200)).body;
        expect(product.delinquencyBucket).to.deep.include({ id: 1, name: 'CBN MFB prudential' });
        expect(product.delinquencyBucketOptions.map((b: { id: number }) => b.id)).to.deep.equal([1]);
      });

      it('creates, updates and deletes ranges and buckets with Fineract’s errors', async function () {
        const range = (await admin.post('/delinquency/ranges', { classification: 'WATCH_EARLY', minimumAgeDays: 1, maximumAgeDays: 15, locale: 'en' }).expect(200)).body
          .resourceId as number;
        const late = (await admin.post('/delinquency/ranges', { classification: 'WATCH_LATE', minimumAgeDays: 16, locale: 'en' }).expect(200)).body.resourceId as number;

        // Validation (resource delinquencyrange.create) and the database rules.
        let res = await admin.post('/delinquency/ranges', { classification: '', minimumAgeDays: 0, locale: 'en' }).expect(400);
        expect((res.body as ErrorBody).errors!.map((e) => e.userMessageGlobalisationCode)).to.deep.equal([
          'validation.msg.delinquencyrange.create.classification.cannot.be.blank',
          'validation.msg.delinquencyrange.create.minimumAgeDays.not.greater.than.specified.number'
        ]);
        res = await admin.post('/delinquency/ranges', { classification: 'NO_LOCALE', minimumAgeDays: 3 }).expect(400);
        expect(firstCode(res)).to.equal('validation.msg.delinquencyrange.create.locale.cannot.be.blank');
        res = await admin.post('/delinquency/ranges', { classification: 'BACKWARDS', minimumAgeDays: 10, maximumAgeDays: 5, locale: 'en' }).expect(403);
        expect(firstCode(res)).to.equal('error.msg.loan.delinquency.age.days,invalid');
        res = await admin.post('/delinquency/ranges', { classification: 'WATCH_EARLY', minimumAgeDays: 1, locale: 'en' }).expect(403);
        expect(firstCode(res)).to.equal('error.msg.data.integrity.issue.entity.duplicated');
        res = await admin.post('/delinquency/ranges', { classification: 'X', minimumAgeDays: 1, locale: 'en', colour: 'red' }).expect(400);
        expect(firstCode(res)).to.equal('error.msg.parameter.unsupported');

        // Buckets: no overlaps, known ranges, unique names.
        res = await admin.post('/delinquency/buckets', { name: 'Overlapping', ranges: [range, 1] }).expect(403);
        expect(firstCode(res)).to.equal('error.msg.loan.delinquency.bucket.ages.overlaped');
        res = await admin.post('/delinquency/buckets', { name: 'Empty', ranges: [] }).expect(400);
        expect(firstCode(res)).to.equal('validation.msg.delinquencyBucket.create.ranges.cannot.be.empty');
        res = await admin.post('/delinquency/buckets', { name: 'Unknown', ranges: [9999] }).expect(404);
        expect(firstCode(res)).to.equal('error.msg.delinquency.range.id.not.exist');
        const bucket = (await admin.post('/delinquency/buckets', { name: 'Fortnightly', ranges: [range, String(late)] }).expect(200)).body.resourceId as number;
        res = await admin.post('/delinquency/buckets', { name: 'Fortnightly', ranges: [range] }).expect(403);
        expect(firstCode(res)).to.equal('error.msg.data.integrity.issue.entity.duplicated');
        expect((await admin.get(`/delinquency/buckets/${bucket}`).expect(200)).body.ranges.map((r: { classification: string }) => r.classification)).to.deep.equal([
          'WATCH_EARLY',
          'WATCH_LATE'
        ]);

        // A range change that would overlap within a bucket that holds it is refused.
        res = await admin.put(`/delinquency/ranges/${range}`, { classification: 'WATCH_EARLY', minimumAgeDays: 1, maximumAgeDays: 20, locale: 'en' }).expect(403);
        expect(firstCode(res)).to.equal('error.msg.loan.delinquency.bucket.ages.overlaped');
        const updated = await admin.put(`/delinquency/ranges/${range}`, { classification: 'WATCH_FIRST', minimumAgeDays: 1, maximumAgeDays: 15, locale: 'en' }).expect(200);
        expect(updated.body.changes).to.deep.include({ classification: 'WATCH_FIRST' });

        // Linked things cannot be deleted.
        res = await admin.delete(`/delinquency/ranges/${range}`).expect(403);
        expect(firstCode(res)).to.equal('error.msg.data.integrity.issue.entity.linked');
        await admin.put('/loanproducts/1', { delinquencyBucketId: bucket }).expect(200);
        res = await admin.delete(`/delinquency/buckets/${bucket}`).expect(403);
        expect(firstCode(res)).to.equal('error.msg.data.integrity.issue.entity.linked');
        await admin.put('/loanproducts/1', { delinquencyBucketId: 1 }).expect(200);
        res = await admin.put('/loanproducts/1', { delinquencyBucketId: 9999 }).expect(404);
        expect(firstCode(res)).to.equal('error.msg.delinquency.bucket.id.not.exist');

        await admin.delete(`/delinquency/buckets/${bucket}`).expect(200);
        await admin.delete(`/delinquency/ranges/${range}`).expect(200);
        await admin.delete(`/delinquency/ranges/${late}`).expect(200);
        await admin.get(`/delinquency/ranges/${range}`).expect(404);
        await admin.get(`/delinquency/buckets/${bucket}`).expect(404);
      });

      it('checks the delinquency permissions', async function () {
        await as('READ_LOAN').get('/delinquency/ranges').expect(403);
        await as('READ_DELINQUENCY_BUCKET').get('/delinquency/ranges').expect(200);
        await as('READ_DELINQUENCY_BUCKET').post('/delinquency/ranges', { classification: 'NOPE', minimumAgeDays: 1, locale: 'en' }).expect(403);
        await as('READ_LOAN').get('/loans/1/delinquencytags').expect(403);
      });
    });

    describe('a loan through close of business', function () {
      let loanId: number;
      let due: string[];
      const loan = async () => (await admin.get(`/loans/${loanId}`).expect(200)).body;
      const tags = async () =>
        ((await as('READ_DELINQUENCY_TAGS').get(`/loans/${loanId}/delinquencytags`).expect(200)).body as Array<{
          delinquencyRange: { classification: string };
          addedOnDate: number[];
          liftedOnDate?: number[];
        }>).map((t) => [t.delinquencyRange.classification, iso(t.addedOnDate), t.liftedOnDate ? iso(t.liftedOnDate) : null]);

      before(async function () {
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
        loanId = (JSON.parse(results[0]!.body) as { loanId: number }).loanId;
        const l = (await admin.get(`/loans/${loanId}?associations=repaymentSchedule`).expect(200)).body;
        due = (l.repaymentSchedule.periods as Array<{ period?: number; dueDate: number[] }>).filter((p) => p.period).map((p) => iso(p.dueDate));
      });

      it('is performing until a due date passes unpaid', async function () {
        const l = await loan();
        expect(l.inArrears).to.equal(false);
        expect(l.delinquent).to.deep.include({ availableDisbursementAmount: 0, pastDueDays: 0, delinquentDays: 0, delinquentAmount: 0, nextPaymentDueDate: asArray(due[0]!) });
        expect(l).to.not.have.property('delinquencyRange');
        await travelTo(due[0]!);
        expect((await loan()).delinquent).to.include({ pastDueDays: 0 });
        expect(await tags()).to.deep.equal([]);
      });

      it('moves through the CBN ranges as each run classifies it as of the next day (BR-WO-04)', async function () {
        await travelTo(addDays(due[0]!, 1));
        let l = await loan();
        expect(l.inArrears).to.equal(true);
        expect(l.delinquent).to.deep.include({ pastDueDays: 1, delinquentDays: 1, delinquentDate: asArray(due[0]!), delinquentAmount: 34500 });
        expect(l.delinquencyRange).to.deep.equal({ id: 1, classification: 'PASS_AND_WATCH', minimumAgeDays: 1, maximumAgeDays: 30 });

        await travelTo(addDays(due[0]!, 30));
        expect((await loan()).delinquencyRange.classification).to.equal('PASS_AND_WATCH');
        await travelTo(addDays(due[0]!, 31));
        l = await loan();
        expect(l.delinquencyRange.classification).to.equal('SUBSTANDARD');
        expect(l.delinquent.pastDueDays).to.equal(31);
        expect(await tags()).to.deep.equal([
          ['SUBSTANDARD', addDays(due[0]!, 31), null],
          ['PASS_AND_WATCH', addDays(due[0]!, 1), addDays(due[0]!, 31)]
        ]);
        const changed = await events(loanId, 'loan.delinquency_changed');
        expect(changed.map((e) => [(e.previous as { classification: string } | null)?.classification ?? null, (e.current as { classification: string }).classification])).to.deep.equal([
          [null, 'PASS_AND_WATCH'],
          ['PASS_AND_WATCH', 'SUBSTANDARD']
        ]);
        expect(await events(loanId, 'loan.overdue')).to.have.length(1);
      });

      it('moves back as soon as a repayment clears the oldest instalment', async function () {
        const businessDate = addDays(due[0]!, 31);
        // Instalment 1 is 30,000 principal + 4,500 interest.
        await admin.post(`/loans/${loanId}/transactions?command=repayment`, { transactionDate: businessDate, transactionAmount: 34500, paymentTypeId: 1, ...dated }).expect(200);
        const l = await loan();
        const sinceSecond = Math.round((Date.parse(businessDate) - Date.parse(due[1]!)) / 86_400_000);
        expect(l.delinquent).to.deep.include({ pastDueDays: sinceSecond, lastRepaymentAmount: 34500, lastRepaymentDate: asArray(businessDate) });
        if (sinceSecond > 0) expect(l.delinquencyRange.classification).to.equal('PASS_AND_WATCH');
        else expect(l).to.not.have.property('delinquencyRange');
        expect((await tags()).find(([c]) => c === 'SUBSTANDARD')).to.deep.equal(['SUBSTANDARD', addDays(due[0]!, 31), businessDate]);
      });

      it('reaches LOST past maturity and lifts the tag at payoff', async function () {
        await travelTo(addDays(due[1]!, 91));
        let l = await loan();
        expect(l.delinquencyRange.classification).to.equal('LOST');
        expect(l.delinquent.pastDueDays).to.equal(91);
        // The whole rest of the loan is overdue now.
        expect(l.delinquent.delinquentAmount).to.equal(69000);

        await admin
          .post(`/loans/${loanId}/transactions?command=repayment`, { transactionDate: addDays(due[1]!, 91), transactionAmount: 69000, paymentTypeId: 1, ...dated })
          .expect(200);
        l = await loan();
        expect(l.status.closed).to.equal(true);
        expect(l).to.not.have.property('delinquencyRange');
        expect(l.delinquent).to.include({ pastDueDays: 0, delinquentDays: 0 });
        expect((await tags()).every(([, , lifted]) => lifted !== null)).to.equal(true);
        // Each time the loan went overdue it was cleared again (once more at the repayment if instalment 2 was not yet late).
        const overdue = await events(loanId, 'loan.overdue');
        expect(await events(loanId, 'loan.overdue_cleared')).to.have.length(overdue.length);
        const last = (await events(loanId, 'loan.delinquency_changed')).at(-1)!;
        expect(last).to.deep.include({ current: null });
        expect((last.previous as { classification: string }).classification).to.equal('LOST');
      });
    });
  });
});
