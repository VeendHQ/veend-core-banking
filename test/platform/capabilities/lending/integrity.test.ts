/**
 * Loan integrity (P4, cob-jobs.md BR-COB-07; roadmap "Injected drift is detected and the loan held"):
 *
 * - The pure check: balances against instalments, and the journal against balances.
 * - Fault injection through close of business: drift injected into a loan's instalments, and into its
 *   account balance, is found by the next run; the loan is held (commands refused, COB skips it, the run
 *   lists it, a P1 event is raised), its neighbours are untouched, and a checker releases it only once its
 *   records agree again.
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
import { integrityIssues } from '../../../../src/capabilities/lending/contract.js';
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
const TENANT = 'itg';
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const iso = (d: number[]) => `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;
type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string }> };
const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode ?? (res.body as ErrorBody).userMessageGlobalisationCode;

describe('capabilities/lending loan integrity (P4)', function () {
  describe('the check', function () {
    const NGN = (v: string) => Money.of(v, 'NGN');
    const installments = [
      { number: 1, fromDate: '2027-01-01', dueDate: '2027-02-01', components: { PRINCIPAL: NGN('500'), INTEREST: NGN('50') }, paid: { PRINCIPAL: NGN('100'), INTEREST: NGN('50') } },
      { number: 2, fromDate: '2027-02-01', dueDate: '2027-03-01', components: { PRINCIPAL: NGN('500'), INTEREST: NGN('50') }, paid: {} }
    ];
    const balances = new Map([['PRINCIPAL', NGN('900')], ['INTEREST', NGN('50')], ['FEE', NGN('0')], ['PENALTY', NGN('0')], ['OVERPAYMENT', NGN('0')]]);
    const ledger = new Map([['LOAN_PORTFOLIO', NGN('900')], ['INTEREST_RECEIVABLE', NGN('50')]]);
    const check = (o: Partial<Parameters<typeof integrityIssues>[0]>) =>
      integrityIssues({ accountingRule: 'ACCRUAL_UPFRONT', currency: 'NGN', balances, installments, ledger, ...o });

    it('finds nothing when the three records agree', function () {
      expect(check({})).to.deep.equal([]);
    });

    it('names each disagreement', function () {
      expect(check({ balances: new Map([...balances, ['PRINCIPAL', NGN('899.99')]]) })).to.deep.equal([
        { check: 'SCHEDULE_PRINCIPAL', expected: '900.000000', actual: '899.990000' },
        { check: 'PORTFOLIO', expected: '899.990000', actual: '900.000000' }
      ]);
      expect(check({ ledger: new Map([...ledger, ['INTEREST_RECEIVABLE', NGN('49')], ['OVERPAYMENT', NGN('-5')]]) }).map((i) => i.check)).to.deep.equal([
        'OVERPAYMENT',
        'RECEIVABLE_INTEREST'
      ]);
      // Periodic receivables follow the days accrued: not compared. No accounting: no GL checks at all.
      expect(check({ accountingRule: 'ACCRUAL_PERIODIC', ledger: new Map([...ledger, ['INTEREST_RECEIVABLE', NGN('7')]]) })).to.deep.equal([]);
      expect(check({ accountingRule: 'NONE', ledger: new Map() })).to.deep.equal([]);
      const overpaid = [{ ...installments[1]!, paid: { PRINCIPAL: NGN('600') } }];
      expect(check({ installments: overpaid }).map((i) => i.check)).to.include('INSTALLMENT_2_PRINCIPAL');
    });
  });

  describe('fault injection through close of business', function () {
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
        post: (path: string, body: object = {}) => headers(request(app).post(`${API}${path}`)).send(body)
      };
    };
    const admin = as('ALL_FUNCTIONS');
    const checker = as('ALL_FUNCTIONS,CHECKER_SUPER_USER');
    const scheduler = new CobScheduler();
    let today: string;
    const travelTo = async (date: string) => {
      await as('UPDATE_BUSINESS_DATE,PLATFORM_ADMIN', 'PLATFORM').post('/businessdate', { type: 'BUSINESS_DATE', date, ...dated }).expect(200);
      today = date;
      const result = await scheduler.catchUp(TENANT);
      expect(result.stopped ?? 'CAUGHT_UP', JSON.stringify(result)).to.not.equal('FAILED');
    };
    const lending = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('lending', fn));
    const kernel = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('kernel', fn));
    const stamp = (loanId: number) =>
      withTenantTx(TENANT, async (tx) => (await tx.query<{ d: string }>("SELECT to_char(last_cob_date, 'YYYY-MM-DD') AS d FROM cob_item WHERE target = 'LOAN' AND item_id = $1", [loanId]))[0]?.d);
    const runStats = (cobDate: string) =>
      withTenantTx(TENANT, async (tx) => (await tx.query<{ stats: Record<string, unknown> }>('SELECT stats FROM cob_run WHERE cob_date = $1', [cobDate]))[0]!.stats);
    const events = (loanId: number, type: string) =>
      withTenantTx(TENANT, (tx) => tx.query<{ payload: Record<string, unknown> }>('SELECT payload FROM outbox_event WHERE type = $1 AND aggregate_id = $2 ORDER BY id', [type, loanId])).then((r) =>
        r.map((x) => x.payload)
      );
    const repay = (id: number, amount = 1000) => admin.post(`/loans/${id}/transactions?command=repayment`, { transactionDate: today, transactionAmount: amount, paymentTypeId: 1, ...dated });

    let drifting: number;
    let neighbour: number;

    before(async function () {
      await ensureTestDatabase();
      await dropAppSchemas(getPool());
      await migratePlatform();
      tenantDirectory.invalidate();
      await installCob(profileNamed('bank'));
      await provisionTenant({ key: TENANT, name: 'Integrity' });
      today = (await withTenantTx(TENANT, (tx) => readBusinessDates(tx))).business;
      const clientId = (await admin.post('/clients', { firstname: 'Ada', lastname: 'Nwosu', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(today, -30), ...dated }).expect(200))
        .body.clientId as number;
      const productId = (await admin
        .post('/loanproducts', {
          name: 'Upfront advance', shortName: 'UPF', currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: 90000, numberOfRepayments: 3, repaymentEvery: 1,
          repaymentFrequencyType: 2, interestRatePerPeriod: 5, interestRateFrequencyType: 2, interestType: 1, amortizationType: 1, interestCalculationPeriodType: 1,
          transactionProcessingStrategyCode: 'mifos-standard-strategy', accountingRule: 4, fundSourceAccountId: 5, loanPortfolioAccountId: 9, interestOnLoanAccountId: 30,
          incomeFromFeeAccountId: 32, incomeFromPenaltyAccountId: 31, writeOffAccountId: 24, overpaymentLiabilityAccountId: 19, transfersInSuspenseAccountId: 8,
          incomeFromRecoveryAccountId: 33, receivableInterestAccountId: 6, receivableFeeAccountId: 10, receivablePenaltyAccountId: 7, locale: 'en'
        })
        .expect(200)).body.resourceId as number;
      const book = async () => {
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
      drifting = await book();
      neighbour = await book();
    });

    after(async function () {
      setInlineCob(undefined);
      await dropAppSchemas(getPool());
      await closeSequelize();
      await closePools();
    });

    it('holds nothing while the records agree', async function () {
      await travelTo(addDays(today, 2));
      for (const id of [drifting, neighbour]) expect((await admin.get(`/loans/${id}`).expect(200)).body).to.not.have.property('integrityHold');
      expect((await runStats(addDays(today, -1))).integrityHolds).to.deep.equal([]);
    });

    it('holds a loan whose instalments drifted from its balance, and only that loan', async function () {
      await lending((tx) => tx.execute('UPDATE loan_installment SET principal_due = principal_due + 1 WHERE loan_id = $1 AND number = 1', [drifting]));
      const cobDate = today;
      await travelTo(addDays(today, 1));
      const l = (await admin.get(`/loans/${drifting}`).expect(200)).body;
      expect(iso(l.integrityHold.onDate)).to.equal(cobDate);
      expect(l.integrityHold.issues).to.deep.equal([{ check: 'SCHEDULE_PRINCIPAL', expected: '90001.000000', actual: '90000.000000' }]);
      const [alert] = await events(drifting, 'loan.integrity_hold_placed');
      expect(alert).to.deep.include({ loanId: drifting, cobDate, severity: 'P1' });
      expect((await runStats(cobDate)).integrityHolds).to.deep.equal([drifting]);
      expect((await admin.get(`/loans/${neighbour}`).expect(200)).body).to.not.have.property('integrityHold');
    });

    it('refuses commands on the held loan and skips it in close of business', async function () {
      expect(firstCode(await repay(drifting).expect(403))).to.equal('error.msg.loan.integrity.hold');
      await repay(neighbour).expect(200);
      const heldSince = await stamp(drifting);
      await travelTo(addDays(today, 2));
      expect(await stamp(drifting)).to.equal(heldSince);
      expect(await stamp(neighbour)).to.equal(addDays(today, -1));
    });

    it('also finds drift between the account and its journal', async function () {
      await kernel((tx) =>
        tx.execute("UPDATE account_balance SET amount = amount - 0.01 WHERE id_space = 'LOAN' AND account_id = $1 AND component = 'INTEREST'", [neighbour])
      );
      await travelTo(addDays(today, 1));
      const l = (await admin.get(`/loans/${neighbour}`).expect(200)).body;
      expect(l.integrityHold.issues.map((i: { check: string }) => i.check)).to.deep.equal(['SCHEDULE_INTEREST', 'RECEIVABLE_INTEREST']);
    });

    it('is released by a checker, and only once the records agree again', async function () {
      // Without the checker exemption, the release waits for a checker.
      const held = await as('RELEASEINTEGRITYHOLD_LOAN').post(`/loans/${drifting}?command=releaseintegrityhold`, {}).expect(200);
      expect(held.body).to.have.property('commandId');
      expect((await admin.get(`/loans/${drifting}`).expect(200)).body).to.have.property('integrityHold');

      expect(firstCode(await checker.post(`/loans/${drifting}?command=releaseintegrityhold`, {}).expect(403))).to.equal('error.msg.loan.integrity.issues.remain');
      // Repaired.
      await lending((tx) => tx.execute('UPDATE loan_installment SET principal_due = principal_due - 1 WHERE loan_id = $1 AND number = 1', [drifting]));
      await checker.post(`/loans/${drifting}?command=releaseintegrityhold`, { note: 'Instalment 1 repaired' }).expect(200);
      expect((await admin.get(`/loans/${drifting}`).expect(200)).body).to.not.have.property('integrityHold');
      expect(await events(drifting, 'loan.integrity_hold_released')).to.have.length(1);
      expect(firstCode(await checker.post(`/loans/${drifting}?command=releaseintegrityhold`, {}).expect(403))).to.equal('error.msg.loan.integrity.not.held');

      // Back in business: it takes commands and close of business closes it again.
      await repay(drifting).expect(200);
      await travelTo(addDays(today, 1));
      expect(await stamp(drifting)).to.equal(addDays(today, -1));
      expect((await admin.get(`/loans/${drifting}`).expect(200)).body).to.not.have.property('integrityHold');
    });
  });
});
