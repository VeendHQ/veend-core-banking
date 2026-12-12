/**
 * Loan-loss provisioning (P4, 05-modules/writeoff-provisioning.md FR-WO-05/06, BR-WO-04/04a/05/06):
 *
 * - The pure calculation: the CBN categories at their edges, the three exposure bases, rounding, and the
 *   delta against the previous posted run, with release lines; a property test that a key's posted deltas
 *   always add up to its latest allowance.
 * - `/provisioningcategory`, `/provisioningcriteria` and `/provisioningentries` in Fineract's shapes and
 *   error codes, over loans carried through close of business: a live run on the business date, a run from
 *   a past day's COB snapshot, posting held for a checker, deltas in the ledger, a written-off loan's
 *   allowance released, and the refusals (an older run after a newer one, a posted run rebuilt).
 */

import { expect } from 'chai';
import fc from 'fast-check';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { BATCH_ROUTES } from '../../../../src/api/fineract/batches.js';
import { BUSINESS_DATE_ROUTES } from '../../../../src/api/fineract/businessdate.js';
import { CLIENT_ROUTES } from '../../../../src/api/fineract/clients.js';
import { JOURNAL_ENTRY_ROUTES } from '../../../../src/api/fineract/journalentries.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../../src/api/fineract/loans.js';
import { MAKERCHECKER_ROUTES } from '../../../../src/api/fineract/makercheckers.js';
import { PROVISIONING_CATEGORY_ROUTES, PROVISIONING_CRITERIA_ROUTES, PROVISIONING_ENTRY_ROUTES } from '../../../../src/api/fineract/provisioning.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import {
  againstPrevious,
  classifyPositions,
  lineKey,
  provisionLines,
  type CriteriaTerms,
  type ExposureBasis,
  type LoanPosition,
  type PreviousLine,
  type ProvisionLine
} from '../../../../src/capabilities/risk/contract.js';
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
import { withCapability, withTenantTx, type TxHandle } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const TENANT = 'prov';
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const iso = (d: number[]) => `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;
type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string; parameterName?: string }> };
const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode ?? (res.body as ErrorBody).userMessageGlobalisationCode;

const NGN = (v: string | number) => Money.of(v, 'NGN');
const ALLOWANCE = 37;
const EXPENSE = 25;
const CBN: CriteriaTerms = {
  criteriaId: 1,
  exposureBasis: 'TOTAL_OUTSTANDING_PRINCIPAL',
  definitions: [
    { categoryId: 1, minAge: 0, maxAge: 0, percentage: '1', liabilityAccountId: ALLOWANCE, expenseAccountId: EXPENSE },
    { categoryId: 2, minAge: 1, maxAge: 30, percentage: '5', liabilityAccountId: ALLOWANCE, expenseAccountId: EXPENSE },
    { categoryId: 3, minAge: 31, maxAge: 60, percentage: '20', liabilityAccountId: ALLOWANCE, expenseAccountId: EXPENSE },
    { categoryId: 4, minAge: 61, maxAge: 90, percentage: '50', liabilityAccountId: ALLOWANCE, expenseAccountId: EXPENSE },
    { categoryId: 5, minAge: 91, maxAge: 99999, percentage: '100', liabilityAccountId: ALLOWANCE, expenseAccountId: EXPENSE }
  ]
};
/** The CBN class of a day count, as the classification engine's seeded classes give it (0: none). */
const classOf = (days: number) => CBN.definitions.find((d) => d.minAge <= days && days <= d.maxAge)?.categoryId ?? 0;
const position = (o: Partial<LoanPosition> & { daysPastDue: number }): LoanPosition => ({
  categoryId: classOf(o.daysPastDue),
  loanCount: 1,
  officeId: 1,
  currency: 'NGN',
  productId: 1,
  principalOutstanding: NGN(1000),
  totalOutstanding: NGN(1300),
  pastDue: NGN(400),
  ...o
});
const asPrevious = (lines: readonly ProvisionLine[]): PreviousLine[] => lines.filter((l) => l.reserved.isPositive()).map((l) => ({ ...l }));

describe('capabilities/risk provisioning (P4)', function () {
  describe('the calculation', function () {
    it('puts each loan in the CBN category of its days past due, at the band edges (BR-WO-04)', function () {
      const days = [0, 1, 30, 31, 60, 61, 90, 91, 4000];
      const lines = classifyPositions(
        days.map((d) => position({ daysPastDue: d })),
        new Map([[1, CBN]])
      );
      const byCategory = Object.fromEntries(lines.map((l) => [l.categoryId, [l.loanCount, l.overdueDays, l.reserved.toApiNumber()]]));
      expect(byCategory).to.deep.equal({ 1: [1, 0, 10], 2: [2, 30, 100], 3: [2, 60, 400], 4: [2, 90, 1000], 5: [2, 4000, 2000] });
    });

    it('takes the exposure on the criteria’s basis (BR-WO-04a) and rounds each line half-even', function () {
      const at = (basis: ExposureBasis) =>
        classifyPositions([position({ daysPastDue: 45 })], new Map([[1, { ...CBN, exposureBasis: basis }]])).map((l) => [l.exposure.toApiNumber(), l.reserved.toApiNumber()]);
      expect(at('TOTAL_OUTSTANDING_PRINCIPAL')).to.deep.equal([[1000, 200]]);
      expect(at('TOTAL_OUTSTANDING')).to.deep.equal([[1300, 260]]);
      expect(at('PAST_DUE_ONLY')).to.deep.equal([[400, 80]]);
      // 1% of ₦0.50 is half a kobo: half-even goes to ₦0.00, of ₦1.50 to ₦0.02.
      const tiny = (p: string) => classifyPositions([position({ daysPastDue: 0, principalOutstanding: NGN(p) })], new Map([[1, CBN]]))[0]!.reserved.toApiNumber();
      expect([tiny('0.5'), tiny('1.5')]).to.deep.equal([0, 0.02]);
    });

    it('leaves out products in no criteria, and loans in no range', function () {
      const gap: CriteriaTerms = { ...CBN, definitions: CBN.definitions.filter((d) => d.categoryId !== 3) };
      const lines = classifyPositions([position({ daysPastDue: 40 }), position({ daysPastDue: 5, productId: 2 }), position({ daysPastDue: 5 })], new Map([[1, gap]]));
      expect(lines.map((l) => [l.productId, l.categoryId])).to.deep.equal([[1, 2]]);
    });

    it('sets a run against the previous posted run, releasing keys it no longer has', function () {
      const first = provisionLines([position({ daysPastDue: 10 }), position({ daysPastDue: 45, officeId: 2 })], new Map([[1, CBN]]), []);
      expect(first.map((l) => [l.officeId, l.categoryId, l.reserved.toApiNumber(), l.previous.toApiNumber(), l.delta.toApiNumber()])).to.deep.equal([
        [1, 2, 50, 0, 50],
        [2, 3, 200, 0, 200]
      ]);
      // Office 1's loan worsens; office 2's is written off (gone from the active loans, BR-WO-05).
      const second = provisionLines([position({ daysPastDue: 40 })], new Map([[1, CBN]]), asPrevious(first));
      expect(second.map((l) => [l.officeId, l.categoryId, l.loanCount, l.reserved.toApiNumber(), l.previous.toApiNumber(), l.delta.toApiNumber()])).to.deep.equal([
        [1, 2, 0, 0, 50, -50],
        [1, 3, 1, 200, 0, 200],
        [2, 3, 0, 0, 200, -200]
      ]);
      // Re-setting already-set lines changes nothing.
      expect(againstPrevious(second, asPrevious(first)).map((l) => l.delta.toApiNumber())).to.deep.equal([-50, 200, -200]);
    });

    it('posts deltas whose sum per key is always that key’s latest allowance (FR-WO-06)', function () {
      const arbPosition = fc.record({
        officeId: fc.integer({ min: 1, max: 3 }),
        productId: fc.integer({ min: 1, max: 3 }),
        daysPastDue: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 400 })),
        principal: fc.integer({ min: 0, max: 5_000_000 }).map((k) => (k / 100).toFixed(2))
      });
      const criteria = new Map<number, CriteriaTerms>([
        [1, CBN],
        [2, { ...CBN, criteriaId: 2, exposureBasis: 'TOTAL_OUTSTANDING' }]
      ]);
      fc.assert(
        fc.property(fc.array(fc.array(arbPosition, { maxLength: 12 }), { minLength: 1, maxLength: 6 }), (runs) => {
          const posted = new Map<string, Money>();
          let previous: PreviousLine[] = [];
          let lines: ProvisionLine[] = [];
          for (const run of runs) {
            lines = provisionLines(
              run.map((p) => position({ ...p, principalOutstanding: NGN(p.principal), totalOutstanding: NGN(p.principal).times('1.25'), pastDue: NGN(0) })),
              criteria,
              previous
            );
            for (const l of lines) {
              expect(l.delta.equals(l.reserved.minus(l.previous))).to.equal(true);
              expect(l.reserved.isNegative()).to.equal(false);
              posted.set(lineKey(l), (posted.get(lineKey(l)) ?? NGN(0)).plus(l.delta));
            }
            previous = asPrevious(lines);
          }
          const latest = new Map(lines.map((l) => [lineKey(l), l.reserved]));
          for (const [key, sum] of posted) expect(sum.equals(latest.get(key) ?? NGN(0)), key).to.equal(true);
        }),
        { numRuns: 300 }
      );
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
            { path: '/journalentries', routes: JOURNAL_ENTRY_ROUTES },
            { path: '/makercheckers', routes: MAKERCHECKER_ROUTES },
            { path: '/provisioningcategory', routes: PROVISIONING_CATEGORY_ROUTES },
            { path: '/provisioningcriteria', routes: PROVISIONING_CRITERIA_ROUTES },
            { path: '/provisioningentries', routes: PROVISIONING_ENTRY_ROUTES }
          ]
        })
      );

    const as = (permissions: string, actor = 'ops', actorType: 'SERVICE' | 'PLATFORM' = 'SERVICE') => {
      const headers = (r: request.Test) => r.set('X-Test-Permissions', permissions).set('X-Test-Actor', actor).set('X-Test-Actor-Type', actorType);
      return {
        get: (path: string) => headers(request(app).get(`${API}${path}`)),
        post: (path: string, body: object = {}) => headers(request(app).post(`${API}${path}`)).send(body),
        put: (path: string, body: object = {}) => headers(request(app).put(`${API}${path}`)).send(body),
        delete: (path: string) => headers(request(app).delete(`${API}${path}`))
      };
    };
    const admin = as('ALL_FUNCTIONS');
    const controller = as('ALL_FUNCTIONS,CHECKER_SUPER_USER', 'controller');
    const checker = as('CREATE_PROVISIONJOURNALENTRIES_CHECKER', 'checker');
    const moveBusinessDate = (date: string) => as('UPDATE_BUSINESS_DATE,PLATFORM_ADMIN', 'platform', 'PLATFORM').post('/businessdate', { type: 'BUSINESS_DATE', date, ...dated }).expect(200);
    const scheduler = new CobScheduler();
    const travelTo = async (date: string) => {
      await moveBusinessDate(date);
      const result = await scheduler.catchUp(TENANT);
      expect(result.stopped ?? 'CAUGHT_UP', JSON.stringify(result)).to.not.equal('FAILED');
    };
    const owner = <T>(capability: 'kernel' | 'lending' | 'risk', fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability(capability, fn));
    /** The allowance account's balance (credit positive) and the trial balance. */
    const ledger = () =>
      owner('kernel', async (tx) => {
        const [row] = await tx.query<{ allowance: string | null; expense: string | null; net: string | null }>(
          `SELECT sum(credit - debit) FILTER (WHERE gl_account_id = ${ALLOWANCE})::text AS allowance,
                  sum(debit - credit) FILTER (WHERE gl_account_id = ${EXPENSE})::text AS expense,
                  sum(debit - credit)::text AS net
             FROM journal_line`
        );
        return { allowance: Number(row!.allowance ?? 0), expense: Number(row!.expense ?? 0), net: Number(row!.net ?? 0) };
      });
    const lines = async (entryId: number) =>
      ((await admin.get(`/provisioningentries/entries?entryId=${entryId}`).expect(200)).body as {
        pageItems: Array<{ categoryId: number; categoryName: string; amountreserved: number; previousAmount: number; deltaAmount: number; loanCount: number; overdueInDays: number; exposure: number }>;
      }).pageItems;
    const run = async (date: string, by = admin) => (await by.post('/provisioningentries', { date, ...dated }).expect(200)).body.resourceId as number;
    const post = (id: number) => controller.post(`/provisioningentries/${id}?command=createjournalentry`).expect(200);

    let today: string;
    let clientId: number;
    let current: number;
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
    /** Each loan's category and allowance at the business date, from GET /loans, under the CBN criteria. */
    const expected = async (ids: readonly number[]) => {
      const out = new Map<number, number>();
      for (const id of ids) {
        const l = (await admin.get(`/loans/${id}`).expect(200)).body;
        if (l.status.id !== 300) continue;
        const days = l.delinquent.pastDueDays as number;
        const def = CBN.definitions.find((d) => d.minAge <= days && days <= d.maxAge)!;
        const reserved = NGN(String(l.summary.principalOutstanding)).times(def.percentage).dividedBy(100).round('HALF_EVEN').toApiNumber();
        out.set(def.categoryId, Number(((out.get(def.categoryId) ?? 0) + reserved).toFixed(2)));
      }
      return out;
    };

    before(async function () {
      await ensureTestDatabase();
      await dropAppSchemas(getPool());
      await migratePlatform();
      tenantDirectory.invalidate();
      await installCob(profileNamed('bank'));
      await provisionTenant({ key: TENANT, name: 'Provisioning' });
      today = (await withTenantTx(TENANT, (tx) => readBusinessDates(tx))).business;
      // A checker's approval runs the request as its maker, whose grants are read from the tenant's roles.
      await withTenantTx(TENANT, async (tx) => {
        const [role] = await tx.query<{ id: string }>("INSERT INTO role (name, description) VALUES ('PROVISIONING_DESK', 'Provisioning runs') RETURNING id");
        await tx.execute("INSERT INTO role_permission (role_id, permission_code) VALUES ($1, 'ALL_FUNCTIONS')", [role!.id]);
        await tx.execute("INSERT INTO principal_role (principal_type, principal_id, role_id) VALUES ('SERVICE', 'ops', $1)", [role!.id]);
      });
      clientId = (await admin.post('/clients', { firstname: 'Ngozi', lastname: 'Eze', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(today, -30), ...dated }).expect(200))
        .body.clientId as number;
      await admin
        .post('/loanproducts', {
          name: 'Provisioned advance', shortName: 'PRV', currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: 90000, numberOfRepayments: 3,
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

    describe('/provisioningcategory and /provisioningcriteria', function () {
      it('serves the CBN categories and the seeded criteria on the default chart (FR-WO-05)', async function () {
        const categories = (await admin.get('/provisioningcategory').expect(200)).body as Array<{ id: number; categoryName: string }>;
        expect(categories.map((c) => [c.id, c.categoryName])).to.deep.equal([
          [1, 'PERFORMING'],
          [2, 'PASS_AND_WATCH'],
          [3, 'SUBSTANDARD'],
          [4, 'DOUBTFUL'],
          [5, 'LOST']
        ]);
        expect((await admin.get('/provisioningcriteria').expect(200)).body).to.deep.equal([{ criteriaId: 1, criteriaName: 'CBN MFB prudential', createdBy: 'system' }]);
        const criteria = (await admin.get('/provisioningcriteria/1').expect(200)).body;
        expect(criteria).to.include({ criteriaId: 1, exposureBasis: 'TOTAL_OUTSTANDING_PRINCIPAL' });
        expect(criteria.loanProducts).to.deep.equal([]);
        expect(criteria.definitions.map((d: { categoryName: string; minAge: number; maxAge: number; provisioningPercentage: number }) => [d.categoryName, d.minAge, d.maxAge, d.provisioningPercentage])).to.deep.equal([
          ['PERFORMING', 0, 0, 1],
          ['PASS_AND_WATCH', 1, 30, 5],
          ['SUBSTANDARD', 31, 60, 20],
          ['DOUBTFUL', 61, 90, 50],
          ['LOST', 91, 99999, 100]
        ]);
        expect(criteria.definitions[0]).to.include({ liabilityAccount: ALLOWANCE, liabilityCode: '12900', liabilityName: 'Allowance for loan losses', expenseAccount: EXPENSE, expenseCode: '52000' });
        const template = (await admin.get('/provisioningcriteria/template').expect(200)).body;
        expect(template.definitions).to.have.length(5);
        expect(template.loanProducts.map((p: { id: number }) => p.id)).to.deep.equal([1]);
        expect(template.glAccounts.map((a: { id: number }) => a.id)).to.include.members([ALLOWANCE, EXPENSE]);
      });

      it('creates, updates and deletes categories with Fineract’s errors', async function () {
        const id = (await admin.post('/provisioningcategory', { categoryname: 'WATCHLIST', categorydescription: 'Restructured' }).expect(200)).body.resourceId as number;
        let res = await admin.post('/provisioningcategory', { categoryname: 'watchlist' }).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioning.duplicate.categoryname');
        res = await admin.post('/provisioningcategory', { categoryname: '' }).expect(400);
        expect(firstCode(res)).to.equal('validation.msg.provisioningcategories.categoryname.cannot.be.blank');
        res = await admin.put(`/provisioningcategory/${id}`, { categoryname: 'WATCH_LIST' }).expect(200);
        expect(res.body.changes).to.deep.equal({ categoryname: 'WATCH_LIST' });
        res = await admin.delete('/provisioningcategory/1').expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioningcategory.is.classification.class');
        await admin.delete(`/provisioningcategory/${id}`).expect(200);
        res = await admin.delete(`/provisioningcategory/${id}`).expect(404);
        expect(firstCode(res)).to.equal('error.msg.provisioning.id.invalid');
      });

      it('refuses criteria that class loans differently, reuse a product, or name the wrong accounts', async function () {
        const def = (o: object = {}) => ({ categoryId: 2, minAge: 1, maxAge: 30, provisioningPercentage: 2, liabilityAccount: ALLOWANCE, expenseAccount: EXPENSE, ...o });
        const criteria = (o: object = {}) => ({ criteriaName: 'Finance company', locale: 'en', loanProducts: [{ id: 1 }], definitions: [def()], ...o });
        // ADR-011: a definition prices a classification class and must repeat its range.
        let res = await admin.post('/provisioningcriteria', criteria({ definitions: [def({ minAge: 0, maxAge: 30 })] })).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioning.criteria.range.differs.from.classification');
        const custom = (await admin.post('/provisioningcategory', { categoryname: 'RESTRUCTURED' }).expect(200)).body.resourceId as number;
        res = await admin.post('/provisioningcriteria', criteria({ definitions: [def({ categoryId: custom, minAge: 31, maxAge: 60 })] })).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioning.criteria.category.not.a.classification.class');
        await admin.delete(`/provisioningcategory/${custom}`).expect(200);
        res = await admin.post('/provisioningcriteria', criteria({ definitions: [def({ liabilityAccount: 3 })] })).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioning.criteria.account.invalid');
        res = await admin.post('/provisioningcriteria', criteria({ definitions: [def({ expenseAccount: ALLOWANCE })] })).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioning.criteria.account.invalid');
        res = await admin.post('/provisioningcriteria', criteria({ definitions: [def({ categoryId: 99 })] })).expect(404);
        expect(firstCode(res)).to.equal('error.msg.provisioning.id.invalid');
        res = await admin.post('/provisioningcriteria', criteria({ definitions: [] })).expect(400);
        expect(firstCode(res)).to.equal('validation.msg.provisioningcriteria.definitions.cannot.be.empty');
        res = await admin.post('/provisioningcriteria', criteria({ colour: 'red' })).expect(400);
        expect(firstCode(res)).to.equal('error.msg.parameter.unsupported');
        res = await admin.post('/provisioningcriteria', criteria({ criteriaName: 'cbn mfb prudential' })).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioning.duplicate.criterianame');

        // Product 1 joins the seeded criteria; another criteria then cannot take it.
        res = await admin.put('/provisioningcriteria/1', { loanProducts: [{ id: 1, name: 'Provisioned advance', includeInBorrowerCycle: false }] }).expect(200);
        expect(res.body.changes).to.deep.equal({ loanProducts: [1] });
        res = await admin.post('/provisioningcriteria', criteria()).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioning.product.id(s).already.associated.existing.criteria');
        const other = (await admin.post('/provisioningcriteria', criteria({ loanProducts: undefined, criteriaName: 'Spare', definitions: [def()] })).expect(403)).body;
        expect(other.errors?.[0]?.userMessageGlobalisationCode ?? other.userMessageGlobalisationCode).to.equal('error.msg.provisioning.product.id(s).already.associated.existing.criteria');
        expect((await admin.get('/provisioningcriteria/1').expect(200)).body.loanProducts).to.deep.equal([{ id: 1, name: 'Provisioned advance', includeInBorrowerCycle: false }]);
      });

      it('checks the provisioning permissions', async function () {
        await as('READ_LOAN').get('/provisioningcriteria').expect(403);
        await as('READ_PROVISIONCRITERIA').get('/provisioningcriteria/1').expect(200);
        await as('READ_PROVISIONCATEGORY').get('/provisioningcategory').expect(200);
        await as('READ_PROVISIONENTRIES').get('/provisioningentries').expect(200);
        await as('READ_PROVISIONENTRIES').post('/provisioningentries', { date: today, ...dated }).expect(403);
        await as('READ_PROVISIONCRITERIA').put('/provisioningcriteria/1', { criteriaName: 'Nope' }).expect(403);
      });
    });

    describe('runs over loans in close of business', function () {
      let first: number;
      let second: number;

      before(async function () {
        current = await book();
        late = await book();
        const l = (await admin.get(`/loans/${current}?associations=repaymentSchedule`).expect(200)).body;
        const period = (l.repaymentSchedule.periods as Array<{ period?: number; dueDate: number[]; totalDueForPeriod: number }>).find((p) => p.period === 1)!;
        firstDue = iso(period.dueDate);
        await travelTo(firstDue);
        await admin
          .post(`/loans/${current}/transactions?command=repayment`, { transactionDate: firstDue, transactionAmount: period.totalDueForPeriod, paymentTypeId: 1, ...dated })
          .expect(200);
        await travelTo(addDays(firstDue, 10));
      });

      it('drafts a run from the last close of business: one loan performing, one passing and watching', async function () {
        // The business date has no classification snapshot until its own close of business.
        const res = await admin.post('/provisioningentries', { date: addDays(firstDue, 10), ...dated }).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioningentry.no.cob.snapshot.for.date');
        first = await run(addDays(firstDue, 9));
        const entry = (await admin.get(`/provisioningentries/${first}`).expect(200)).body;
        expect(entry).to.include({ id: first, journalEntry: false, status: 'DRAFT', source: 'SNAPSHOT', createdUser: 'SERVICE:ops' });
        expect(iso(entry.createdDate)).to.equal(addDays(firstDue, 9));
        const want = await expected([current, late]);
        const got = await lines(first);
        expect(got.map((l) => [l.categoryId, l.amountreserved, l.previousAmount, l.deltaAmount, l.loanCount])).to.deep.equal(
          [...want].sort(([a], [b]) => a - b).map(([c, r]) => [c, r, 0, r, 1])
        );
        expect(got.map((l) => l.categoryName)).to.deep.equal(['PERFORMING', 'PASS_AND_WATCH']);
        // Days past due as of the run date (the COB date), a day fewer than GET /loans shows the next morning.
        expect(got[1]!.overdueInDays).to.equal(9);
        expect(entry.reservedAmount).to.equal(Number(got.reduce((s, l) => s + l.amountreserved, 0).toFixed(2)));
        // One run per date.
        const again = await admin.post('/provisioningentries', { date: addDays(firstDue, 9), ...dated }).expect(404);
        expect(firstCode(again)).to.equal('error.msg.provisioningentry.already.exists.for.this.date');
        expect((await ledger()).allowance).to.equal(0);
      });

      it('waits for a checker to post, then books the allowance (FR-WO-06)', async function () {
        const held = await admin.post(`/provisioningentries/${first}?command=createjournalentry`).expect(200);
        expect(held.body).to.have.keys(['commandId']);
        expect((await admin.get(`/provisioningentries/${first}`).expect(200)).body.journalEntry).to.equal(false);
        const approved = await checker.post(`/makercheckers/${held.body.commandId}?command=approve`);
        expect(approved.status, JSON.stringify(approved.body)).to.equal(200);
        const entry = (await admin.get(`/provisioningentries/${first}`).expect(200)).body;
        expect(entry).to.include({ journalEntry: true, status: 'POSTED' });
        const journal = ((await admin.get(`/journalentries?transactionId=P${first}`).expect(200)).body as { pageItems: Array<{ glAccountId: number; entryType: { value: string }; amount: number; manualEntry: boolean }> }).pageItems;
        expect(journal.every((j) => !j.manualEntry)).to.equal(true);
        expect(journal.filter((j) => j.glAccountId === EXPENSE).every((j) => j.entryType.value === 'DEBIT')).to.equal(true);
        const book = await ledger();
        expect(book.allowance).to.equal(entry.reservedAmount);
        expect(book.expense).to.equal(entry.reservedAmount);
        expect(book.net).to.equal(0);
        const events = await withTenantTx(TENANT, (tx) => tx.query<{ payload: { entryId: number; journalEntries: number } }>("SELECT payload FROM outbox_event WHERE type = 'provisioning.posted'"));
        expect(events.map((e) => [e.payload.entryId, e.payload.journalEntries])).to.deep.equal([[first, 2]]);
        // Posted is final: not rebuilt, not posted twice (BR-WO-06).
        let res = await controller.post(`/provisioningentries/${first}?command=recreateprovisioningentry`).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioningentry.already.posted');
        res = await controller.post(`/provisioningentries/${first}?command=createjournalentry`).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioningentry.already.posted');
        res = await admin.post(`/provisioningentries/${first}?command=undo`).expect(400);
      });

      it('runs from a past day’s COB snapshot and posts only the delta', async function () {
        await travelTo(addDays(firstDue, 41));
        const date = addDays(firstDue, 40);
        second = await run(date);
        const entry = (await admin.get(`/provisioningentries/${second}`).expect(200)).body;
        expect(entry).to.include({ source: 'SNAPSHOT', status: 'DRAFT' });
        const got = await lines(second);
        const late40 = got.find((l) => l.categoryId === 3)!;
        expect(late40).to.include({ overdueInDays: 40, loanCount: 1 });
        // The late loan moved from PASS_AND_WATCH to SUBSTANDARD: the old line is released.
        const released = got.find((l) => l.categoryId === 2 && l.loanCount === 0);
        if (released) expect(released.deltaAmount).to.equal(-released.previousAmount);
        const before = await ledger();
        await post(second);
        const after = await ledger();
        const delta = Number(got.reduce((s, l) => s + l.deltaAmount, 0).toFixed(2));
        expect(Number((after.allowance - before.allowance).toFixed(2))).to.equal(delta);
        expect(Number(after.allowance.toFixed(2))).to.equal((await admin.get(`/provisioningentries/${second}`).expect(200)).body.reservedAmount);
        expect(after.net).to.equal(0);
      });

      it('refuses posting a run dated before the latest posted run, and a date with no snapshot', async function () {
        const older = await run(addDays(firstDue, 20));
        let res = await controller.post(`/provisioningentries/${older}?command=createjournalentry`).expect(404);
        expect(firstCode(res)).to.equal('error.msg.provisioning.journalentries.cannot.be.created');
        // A draft can be rebuilt (BR-WO-06).
        await controller.post(`/provisioningentries/${older}?command=recreateprovisioningentry`).expect(200);
        expect((await admin.get(`/provisioningentries/${older}`).expect(200)).body.modifiedUser).to.equal('SERVICE:controller');

        const gone = addDays(firstDue, 30);
        await owner('risk', (tx) => tx.execute('DELETE FROM classification_run WHERE cob_date = $1', [gone]));
        res = await admin.post('/provisioningentries', { date: gone, ...dated }).expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioningentry.no.cob.snapshot.for.date');

        const list = (await admin.get('/provisioningentries?limit=2').expect(200)).body;
        expect(list.totalFilteredRecords).to.equal(3);
        expect(list.pageItems.map((e: { id: number }) => e.id)).to.deep.equal([second, older]);
      });

      it('releases a written-off loan’s allowance (BR-WO-05)', async function () {
        const date = addDays(firstDue, 41);
        await admin.post(`/loans/${late}/transactions?command=writeoff`, { transactionDate: date, note: 'Uncollectable', ...dated }).expect(200);
        await travelTo(addDays(date, 1));
        const third = await run(date);
        const got = await lines(third);
        const releases = got.filter((l) => l.loanCount === 0);
        expect(releases.length).to.be.greaterThan(0);
        expect(releases.every((l) => l.amountreserved === 0 && l.deltaAmount < 0)).to.equal(true);
        await post(third);
        const want = [...(await expected([current, late])).values()].reduce((s, r) => s + r, 0);
        expect(Number((await ledger()).allowance.toFixed(2))).to.equal(Number(want.toFixed(2)));
        expect((await ledger()).net).to.equal(0);

        // A criteria a run used cannot be deleted.
        const res = await admin.delete('/provisioningcriteria/1').expect(403);
        expect(firstCode(res)).to.equal('error.msg.provisioningcriteria.id.usedin.provisioning.entries');
        const filtered = (await admin.get(`/provisioningentries/entries?categoryId=1&limit=1`).expect(200)).body;
        expect(filtered.pageItems).to.have.length(1);
        expect(filtered.pageItems[0]).to.include({ categoryId: 1, currencyCode: 'NGN', liablityAccount: ALLOWANCE, liabilityAccountCode: '12900', expenseAccount: EXPENSE });
      });
    });
  });
});
