/**
 * Non-performing loans and interest in suspense (P4, cob-jobs.md BR-COB-04 and FR-COB-09,
 * writeoff-provisioning.md BR-WO-04c):
 *
 * - The NPA rule, as Fineract 1.9's job: more than `overdueDaysForNPA` days past due.
 * - Products: an accrual product with NPA days needs an interest-in-suspense liability.
 * - Accrual-periodic and accrual-upfront loans carried through close of business: flagged NPA, their booked
 *   unpaid interest moved to suspense, later accruals booked straight into it, collected interest back to
 *   income, everything back on cure, and a write-off that takes the suspense off the receivable instead of
 *   expensing it. The trial balance stays at zero.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { BATCH_ROUTES } from '../../../../src/api/fineract/batches.js';
import { BUSINESS_DATE_ROUTES } from '../../../../src/api/fineract/businessdate.js';
import { CLIENT_ROUTES } from '../../../../src/api/fineract/clients.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../../src/api/fineract/loans.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { isNonPerforming } from '../../../../src/capabilities/lending/contract.js';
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
const TENANT = 'npa';
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const iso = (d: number[]) => `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;
type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string }> };
const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode ?? (res.body as ErrorBody).userMessageGlobalisationCode;

describe('capabilities/lending non-performing loans and interest in suspense (P4)', function () {
  it('is NPA when more than overdueDaysForNPA days past due, as Fineract', function () {
    expect(isNonPerforming({ overdueSince: '2027-01-01', asOf: '2027-01-31', npaDays: 30 })).to.equal(false);
    expect(isNonPerforming({ overdueSince: '2027-01-01', asOf: '2027-02-01', npaDays: 30 })).to.equal(true);
    expect(isNonPerforming({ asOf: '2027-06-01', npaDays: 30 })).to.equal(false);
    expect(isNonPerforming({ overdueSince: '2027-01-01', asOf: '2028-01-01' })).to.equal(false);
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
            { path: '/clients', routes: CLIENT_ROUTES },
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
        put: (path: string, body: object = {}) => headers(request(app).put(`${API}${path}`)).send(body)
      };
    };
    const admin = as('ALL_FUNCTIONS');
    const scheduler = new CobScheduler();
    let today: string;
    const travelTo = async (date: string) => {
      await as('UPDATE_BUSINESS_DATE,PLATFORM_ADMIN', 'PLATFORM').post('/businessdate', { type: 'BUSINESS_DATE', date, ...dated }).expect(200);
      today = date;
      const result = await scheduler.catchUp(TENANT);
      expect(result.stopped ?? 'CAUGHT_UP', JSON.stringify(result)).to.not.equal('FAILED');
    };
    const kernel = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('kernel', fn));
    const lending = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('lending', fn));
    /** Each role's net debit on one loan's lines (credit-normal roles come out negative). */
    const roles = (loanId: number) =>
      kernel(async (tx) => {
        const rows = await tx.query<{ role: string; net: string }>('SELECT role, sum(debit - credit)::text AS net FROM journal_line WHERE loan_id = $1 GROUP BY role', [loanId]);
        return new Proxy(Object.fromEntries(rows.map((r) => [r.role, Number(r.net)])) as Record<string, number>, { get: (t, k: string) => t[k] ?? 0 });
      });
    const trialBalance = () => kernel(async (tx) => Number((await tx.query<{ t: string }>('SELECT coalesce(sum(debit - credit), 0)::text AS t FROM journal_line'))[0]!.t));
    const events = (loanId: number, type: string) =>
      withTenantTx(TENANT, (tx) => tx.query<{ payload: Record<string, unknown> }>('SELECT payload FROM outbox_event WHERE type = $1 AND aggregate_id = $2 ORDER BY id', [type, loanId])).then((r) =>
        r.map((x) => x.payload)
      );
    const npaRow = (loanId: number) =>
      lending(async (tx) => (await tx.query<{ npa: boolean; since: string | null }>("SELECT npa, to_char(npa_since, 'YYYY-MM-DD') AS since FROM loan WHERE id = $1", [loanId]))[0]!);

    const mappings = {
      fundSourceAccountId: 5, loanPortfolioAccountId: 9, interestOnLoanAccountId: 30, incomeFromFeeAccountId: 32, incomeFromPenaltyAccountId: 31, writeOffAccountId: 24,
      overpaymentLiabilityAccountId: 19, transfersInSuspenseAccountId: 8, incomeFromRecoveryAccountId: 33, receivableInterestAccountId: 6, receivableFeeAccountId: 10,
      receivablePenaltyAccountId: 7
    };
    const product = (name: string, shortName: string, accountingRule: number, extra: object = {}) => ({
      name, shortName, currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: 90000, numberOfRepayments: 3, repaymentEvery: 1, repaymentFrequencyType: 2,
      interestRatePerPeriod: 5, interestRateFrequencyType: 2, interestType: 1, amortizationType: 1, interestCalculationPeriodType: 1,
      transactionProcessingStrategyCode: 'mifos-standard-strategy', accountingRule, ...mappings, locale: 'en', ...extra
    });
    let clientId: number;
    const book = async (productId: number) => {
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
    const loan = async (id: number) => (await admin.get(`/loans/${id}`).expect(200)).body;

    let periodic: number;
    let upfront: number;
    let due: string[];

    before(async function () {
      await ensureTestDatabase();
      await dropAppSchemas(getPool());
      await migratePlatform();
      tenantDirectory.invalidate();
      await installCob(profileNamed('bank'));
      await provisionTenant({ key: TENANT, name: 'Non-performing' });
      today = (await withTenantTx(TENANT, (tx) => readBusinessDates(tx))).business;
      clientId = (await admin.post('/clients', { firstname: 'Kemi', lastname: 'Ojo', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(today, -30), ...dated }).expect(200))
        .body.clientId as number;
    });

    after(async function () {
      setInlineCob(undefined);
      await dropAppSchemas(getPool());
      await closeSequelize();
      await closePools();
    });

    it('needs an interest-in-suspense liability on an accrual product with NPA days', async function () {
      let res = await admin.post('/loanproducts', product('No suspense', 'NOS', 3, { overdueDaysForNPA: 30 })).expect(400);
      expect(firstCode(res)).to.equal('validation.msg.loanproduct.interestInSuspenseAccountId.cannot.be.blank');
      res = await admin.post('/loanproducts', product('Asset suspense', 'ASS', 3, { overdueDaysForNPA: 30, interestInSuspenseAccountId: 13 })).expect(403);
      expect(firstCode(res)).to.equal('error.msg.interestInSuspenseAccountId.invalid.account.type');
      // Without NPA days it is not needed.
      await admin.post('/loanproducts', product('Plain periodic', 'PLN', 3)).expect(200);

      const p = (await admin.post('/loanproducts', product('Periodic NPA', 'PNP', 3, { overdueDaysForNPA: 30, interestInSuspenseAccountId: 36 })).expect(200)).body.resourceId as number;
      const u = (await admin.post('/loanproducts', product('Upfront NPA', 'UNP', 4, { overdueDaysForNPA: 30, interestInSuspenseAccountId: 36 })).expect(200)).body.resourceId as number;
      const read = (await admin.get(`/loanproducts/${p}`).expect(200)).body;
      expect(read).to.include({ overdueDaysForNPA: 30 });
      expect(read.accountingMappings.interestInSuspenseAccount).to.deep.equal({ id: 36 });
      periodic = await book(p);
      upfront = await book(u);
      due = ((await admin.get(`/loans/${periodic}?associations=repaymentSchedule`).expect(200)).body.repaymentSchedule.periods as Array<{ period?: number; dueDate: number[] }>)
        .filter((x) => x.period)
        .map((x) => iso(x.dueDate));
    });

    it('stays performing until more than overdueDaysForNPA days past due', async function () {
      await travelTo(addDays(due[0]!, 30));
      expect((await loan(periodic)).isNPA).to.equal(false);
      expect(await npaRow(periodic)).to.deep.equal({ npa: false, since: null });
    });

    it('flags the loans NPA and moves their booked, unpaid interest out of income', async function () {
      await travelTo(addDays(due[0]!, 31));
      const cobDate = addDays(due[0]!, 30);
      for (const id of [periodic, upfront]) {
        expect((await loan(id)).isNPA).to.equal(true);
        expect(await npaRow(id)).to.deep.equal({ npa: true, since: cobDate });
        const [changed] = await events(id, 'loan.npa_changed');
        expect(changed).to.deep.include({ loanId: id, npa: true, date: cobDate, pastDueDays: 31, overdueSince: due[0] });
        const net = await roles(id);
        expect(net.INTEREST_RECEIVABLE).to.be.greaterThan(0);
        // All booked, unpaid interest is in suspense, none in income.
        expect(net.INTEREST_IN_SUSPENSE).to.equal(-net.INTEREST_RECEIVABLE);
        expect(net.INTEREST_ON_LOANS).to.equal(0);
      }
      // Upfront booked all 13,500 at disbursement.
      expect((await roles(upfront)).INTEREST_IN_SUSPENSE).to.equal(-13500);
      expect(await trialBalance()).to.equal(0);
    });

    it('books later periodic accruals straight into suspense', async function () {
      const before = await roles(periodic);
      await travelTo(addDays(due[0]!, 33));
      const after = await roles(periodic);
      expect(after.INTEREST_RECEIVABLE).to.be.greaterThan(before.INTEREST_RECEIVABLE);
      expect(after.INTEREST_IN_SUSPENSE).to.equal(-after.INTEREST_RECEIVABLE);
      expect(after.INTEREST_ON_LOANS).to.equal(0);
      const accrualLines = await kernel((tx) =>
        tx.query<{ event: string }>(
          "SELECT DISTINCT e.event FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id WHERE l.loan_id = $1 AND e.entry_date > $2 AND e.source_type = 'LOAN_TRANSACTION'",
          [periodic, addDays(due[0]!, 30)]
        )
      );
      expect(accrualLines.map((r) => r.event)).to.deep.equal(['ACCRUAL_SUSPENDED']);
    });

    it('takes collected interest back to income at once', async function () {
      // Instalment 1 owes 4,500 interest first.
      await admin.post(`/loans/${upfront}/transactions?command=repayment`, { transactionDate: today, transactionAmount: 10000, paymentTypeId: 1, ...dated }).expect(200);
      const net = await roles(upfront);
      expect(net.INTEREST_IN_SUSPENSE).to.equal(-9000);
      expect(net.INTEREST_ON_LOANS).to.equal(-4500);
      expect(net.INTEREST_RECEIVABLE).to.equal(9000);
      expect(await trialBalance()).to.equal(0);
    });

    it('releases the rest when the loan performs again', async function () {
      const overdue = (await loan(upfront)).delinquent.delinquentAmount as number;
      await admin.post(`/loans/${upfront}/transactions?command=repayment`, { transactionDate: today, transactionAmount: overdue, paymentTypeId: 1, ...dated }).expect(200);
      // Still NPA until close of business says otherwise; what was collected is income already.
      expect((await loan(upfront)).isNPA).to.equal(true);
      await travelTo(addDays(today, 1));
      expect((await loan(upfront)).isNPA).to.equal(false);
      const net = await roles(upfront);
      expect(net.INTEREST_IN_SUSPENSE).to.equal(0);
      // All 13,500 booked is income again.
      expect(net.INTEREST_ON_LOANS).to.equal(-13500);
      expect((await events(upfront, 'loan.npa_changed')).map((e) => e.npa)).to.deep.equal([true, false]);
      expect(await trialBalance()).to.equal(0);
    });

    it('writes off suspended interest against the suspense, not as a loss', async function () {
      const before = await roles(periodic);
      const suspended = -before.INTEREST_IN_SUSPENSE;
      expect(suspended).to.be.greaterThan(0);
      const res = await admin.post(`/loans/${periodic}/transactions?command=writeoff`, { transactionDate: today, ...dated }).expect(200);
      expect(res.body.changes).to.deep.include({ lossPosted: 90000, interestFromSuspense: suspended });
      const net = await roles(periodic);
      expect(net.INTEREST_RECEIVABLE).to.equal(0);
      expect(net.INTEREST_IN_SUSPENSE).to.equal(0);
      expect(net.LOSSES_WRITTEN_OFF).to.equal(90000);
      expect(net.INTEREST_ON_LOANS).to.equal(0);
      expect(await trialBalance()).to.equal(0);
    });
  });
});
