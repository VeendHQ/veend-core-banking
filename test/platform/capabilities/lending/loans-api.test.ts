/**
 * The loan lifecycle over HTTP (05-modules/loan-lifecycle.md; P3): compat L3 to L10 in Fineract's shapes,
 * through the command bus, the lending role, the account kernel and the ledger.
 */

import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { BATCH_ROUTES } from '../../../../src/api/fineract/batches.js';
import { CHARGE_ROUTES } from '../../../../src/api/fineract/charges.js';
import { CLIENT_ROUTES } from '../../../../src/api/fineract/clients.js';
import { CONFIGURATION_ROUTES } from '../../../../src/api/fineract/configurations.js';
import { DATATABLE_ROUTES } from '../../../../src/api/fineract/datatables.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../../src/api/fineract/loans.js';
import { MAKERCHECKER_ROUTES } from '../../../../src/api/fineract/makercheckers.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { readBusinessDate } from '../../../../src/platform/business-date/index.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { withCapability, withTenantTx, type TxHandle } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const TENANT = 'alpha';

type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string; parameterName?: string }> };
type Period = { period?: number; dueDate: number[]; totalDueForPeriod: number; totalOutstandingForPeriod: number; complete?: boolean };
type Txn = { id: number; type: { code: string; disbursement: boolean; repaymentAtDisbursement: boolean; accrual: boolean }; amount: number; manuallyReversed: boolean };

const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const asArray = (iso: string) => iso.split('-').map(Number);

describe('capabilities/lending loans over HTTP (P3)', function () {
  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({ actorId: req.get('X-Test-Actor') ?? 'veend', permissions: permissions.split(',').filter(Boolean), via: req.get('X-Test-Via') === 'BASIC' ? 'BASIC' : 'BEARER' });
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
          { path: '/charges', routes: CHARGE_ROUTES },
          { path: '/loanproducts', routes: LOAN_PRODUCT_ROUTES },
          { path: '/loans', routes: LOAN_ROUTES },
          { path: '/clients', routes: CLIENT_ROUTES },
          { path: '/datatables', routes: DATATABLE_ROUTES },
          { path: '/configurations', routes: CONFIGURATION_ROUTES },
          { path: '/makercheckers', routes: MAKERCHECKER_ROUTES },
          { path: '/batches', routes: BATCH_ROUTES }
        ]
      })
    );

  const as = (permissions: string, via: 'BASIC' | 'BEARER' = 'BEARER', actor = 'veend') => ({
    get: (path: string) => request(app).get(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Via', via).set('X-Test-Actor', actor),
    post: (path: string, body: object = {}) =>
      request(app).post(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Via', via).set('X-Test-Actor', actor).send(body),
    put: (path: string, body: object) =>
      request(app).put(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Via', via).set('X-Test-Actor', actor).send(body)
  });
  const admin = as('ALL_FUNCTIONS');
  const veend = as('ALL_FUNCTIONS', 'BASIC');
  const reader = as('READ_LOAN');
  const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode;

  const owner = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('kernel', fn));
  const trialBalance = () =>
    owner(async (tx) => {
      const [row] = await tx.query<{ total: string }>('SELECT coalesce(sum(debit - credit), 0)::text AS total FROM journal_line');
      return Number(row!.total);
    });
  /** Each role's net debit on the loan's ledger lines. */
  const roles = (loanId: number) =>
    owner(async (tx) => {
      const rows = await tx.query<{ role: string; net: string }>(
        'SELECT role, sum(debit - credit)::numeric(19,2)::text AS net FROM journal_line WHERE loan_id = $1 GROUP BY role ORDER BY role',
        [loanId]
      );
      return Object.fromEntries(rows.map((r) => [r.role, Number(r.net)]));
    });

  let businessDate: string;
  let bookedOn: string;
  let clientId: number;
  const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };

  /** veend-tenant's createLoan body (L3): its eligibility request plus loandata. */
  const application = (overrides: object = {}) => ({
    productId: 1,
    clientId,
    loanType: 'individual',
    principal: 100000,
    loanTermFrequency: 3,
    loanTermFrequencyType: 2,
    numberOfRepayments: 3,
    repaymentEvery: 1,
    repaymentFrequencyType: 2,
    interestRatePerPeriod: 5,
    amortizationType: 1,
    interestType: 1,
    interestCalculationPeriodType: 1,
    expectedDisbursementDate: bookedOn,
    submittedOnDate: bookedOn,
    transactionProcessingStrategyId: 1,
    charges: [
      { chargeId: 1, amount: 500 },
      { chargeId: 2, amount: 2 }
    ],
    datatables: [{ registeredTableName: 'loandata', data: { loanReason: 'School fees', channel: 'web' } }],
    ...dated,
    ...overrides
  });

  const create = async (overrides: object = {}): Promise<number> => (await veend.post('/loans', application(overrides)).expect(200)).body.loanId as number;
  const approve = (id: number, body: object = {}) => veend.post(`/loans/${id}?command=approve`, { approvedOnDate: bookedOn, ...dated, ...body });
  const disburse = (id: number, body: object = {}) => veend.post(`/loans/${id}?command=disburse`, { actualDisbursementDate: bookedOn, ...dated, ...body });
  const loan = async (id: number, associations = 'all') => (await reader.get(`/loans/${id}?associations=${associations}`).expect(200)).body;

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: TENANT, name: 'Alpha' });
    businessDate = await withTenantTx(TENANT, (tx) => readBusinessDate(tx));
    // Within the tenant's 3-day backdating limit (max-backdate-days), so disbursements run at once.
    bookedOn = addDays(businessDate, -2);
    // A held command runs as its maker with the maker's stored roles: veend-tenant's service role.
    await withTenantTx(TENANT, (tx) =>
      tx.execute("INSERT INTO principal_role (principal_type, principal_id, role_id) SELECT 'SERVICE', 'veend', id FROM role WHERE name = 'SERVICE_LENDING'")
    );
    clientId = (
      await admin
        .post('/clients', { firstname: 'Bola', lastname: 'Adeyemi', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(bookedOn, -30), ...dated })
        .expect(200)
    ).body.clientId;
    // A flat ₦500 disbursement fee (1) and veend-tenant's 2% instalment fee (2).
    await admin.post('/charges', { name: 'Processing fee', chargeAppliesTo: 1, currencyCode: 'NGN', amount: 500, chargeTimeType: 1, chargeCalculationType: 1, chargePaymentMode: 0, active: true, locale: 'en' }).expect(200);
    await admin
      .post('/charges', { name: 'Loan service fee', chargeAppliesTo: 1, currencyCode: 'NGN', amount: 2, chargeTimeType: 8, chargeCalculationType: 2, chargePaymentMode: 0, active: true, minCap: 500, maxCap: 5000, locale: 'en' })
      .expect(200);
    await admin
      .post('/loanproducts', {
        name: 'Salary advance',
        shortName: 'Sal',
        currencyCode: 'NGN',
        digitsAfterDecimal: '2',
        inMultiplesOf: 0,
        principal: 100000,
        minPrincipal: 10000,
        maxPrincipal: 500000,
        numberOfRepayments: 3,
        minNumberOfRepayments: 1,
        maxNumberOfRepayments: 6,
        repaymentEvery: 1,
        repaymentFrequencyType: 2,
        interestRatePerPeriod: 5,
        minInterestRatePerPeriod: 2.5,
        maxInterestRatePerPeriod: 10,
        interestRateFrequencyType: 2,
        interestType: 1,
        amortizationType: 1,
        interestCalculationPeriodType: 1,
        transactionProcessingStrategyId: 1,
        accountingRule: 4,
        charges: [{ id: 1 }, { id: 2 }],
        fundSourceAccountId: 5,
        loanPortfolioAccountId: 9,
        interestOnLoanAccountId: 30,
        incomeFromFeeAccountId: 32,
        incomeFromPenaltyAccountId: 31,
        writeOffAccountId: 24,
        receivableInterestAccountId: 6,
        receivableFeeAccountId: 10,
        receivablePenaltyAccountId: 7,
        transfersInSuspenseAccountId: 8,
        overpaymentLiabilityAccountId: 19,
        incomeFromRecoveryAccountId: 33,
        locale: 'en'
      })
      .expect(200);
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('POST /loans (L3)', function () {
    it('submits an application and answers with Fineract\'s ids', async function () {
      const res = await veend.post('/loans', application({ externalId: 'mongo-loan-1' })).expect(200);
      expect(res.body).to.include({ officeId: 1, clientId });
      expect(res.body.loanId).to.be.a('number');
      expect(res.body.resourceId).to.equal(res.body.loanId);

      const l = await loan(res.body.loanId);
      expect(l).to.include({ id: res.body.loanId, externalId: 'mongo-loan-1', clientId, loanProductId: 1, principal: 100000, interestRatePerPeriod: 5, feeChargesAtDisbursementCharged: 500 });
      expect(l.accountNo).to.match(/^\d{9}$/);
      expect(l.status).to.include({ id: 100, pendingApproval: true, waitingForDisbursal: false, active: false, closed: false, overpaid: false });
      expect(l.timeline.submittedOnDate).to.deep.equal(asArray(bookedOn));
      expect(l).to.not.have.property('summary');
      // The expected schedule as calculateLoanSchedule would show it, the disbursement fee in period 0.
      expect(l.repaymentSchedule).to.include({ totalPrincipalDisbursed: 100000, totalInterestCharged: 15000, totalFeeChargesCharged: 2500.01, totalRepaymentExpected: 117500.01 });
      expect(l.repaymentSchedule.periods).to.have.length(4);
      expect(l.repaymentSchedule.periods[0]).to.include({ feeChargesDue: 500, feeChargesOutstanding: 500 });
      expect(l.repaymentSchedule.periods[1]).to.include({ period: 1, totalDueForPeriod: 39000, totalOutstandingForPeriod: 39000, complete: false });
      expect(l.transactions).to.deep.equal([]);
    });

    it('stores loandata with the loan (L3, L10)', async function () {
      const id = await create();
      const rows = (await reader.get(`/datatables/loandata/${id}`).expect(200)).body;
      expect(rows).to.deep.equal([{ loan_id: id, loanReason: 'School fees', channel: 'web', remitaMandateReference: null }]);
    });

    it('refuses an external id that another loan has', async function () {
      await create({ externalId: 'mongo-loan-dup' });
      const res = await veend.post('/loans', application({ externalId: 'mongo-loan-dup' })).expect(403);
      expect(firstCode(res)).to.equal('error.msg.loan.duplicate.externalId');
    });

    it('reads the application as calculateLoanSchedule does: every problem in one 400', async function () {
      const res = await veend.post('/loans', application({ principal: null, numberOfRepayments: null })).expect(400);
      expect((res.body as ErrorBody).errors!.length).to.be.greaterThan(1);
    });

    it('refuses an inactive client and a future submission date', async function () {
      const pending = (await admin.post('/clients', { firstname: 'Ngozi', lastname: 'Eze', officeId: 1, legalFormId: 1, active: false }).expect(200)).body.clientId;
      expect(firstCode(await veend.post('/loans', application({ clientId: pending })).expect(403))).to.equal('error.msg.client.not.active.exception');
      const future = addDays(businessDate, 1);
      const res = await veend.post('/loans', application({ submittedOnDate: future, expectedDisbursementDate: future })).expect(403);
      expect(firstCode(res)).to.match(/future/);
    });

    it('needs CREATE_LOAN, and CALCULATE_LOANSCHEDULE for the calculation', async function () {
      await as('READ_LOAN,CALCULATE_LOANSCHEDULE').post('/loans', application()).expect(403);
      await as('CREATE_LOAN').post('/loans?command=calculateLoanSchedule', application({ datatables: undefined })).expect(403);
      await as('CALCULATE_LOANSCHEDULE').post('/loans?command=calculateLoanSchedule', application({ datatables: undefined })).expect(200);
    });

    it('400s an unknown ?command=', async function () {
      const res = await veend.post('/loans?command=book', application()).expect(400);
      expect(firstCode(res)).to.equal('validation.msg.loan.command.is.not.one.of.expected.enumerations');
    });
  });

  describe('approve, undo approval, reject, withdraw (L4, L6, L7)', function () {
    it('approves a smaller amount and regenerates the schedule from it', async function () {
      const id = await create();
      const res = await approve(id, { approvedLoanAmount: 60000 }).expect(200);
      expect(res.body).to.include({ loanId: id, resourceId: id, clientId, officeId: 1 });
      expect(res.body.changes.status).to.include({ id: 200 });
      const l = await loan(id);
      expect(l.status).to.include({ id: 200, waitingForDisbursal: true, pendingApproval: false });
      expect(l).to.include({ approvedPrincipal: 60000, proposedPrincipal: 100000, principal: 60000 });
      expect(l.repaymentSchedule.totalPrincipalDisbursed).to.equal(60000);
      expect(l.timeline.approvedOnDate).to.deep.equal(asArray(bookedOn));
    });

    it('refuses more than was applied for, and approving twice', async function () {
      const id = await create();
      await approve(id, { approvedLoanAmount: 100001 }).expect(403);
      await approve(id).expect(200);
      await approve(id).expect(403);
    });

    it('undoes an approval with veend-tenant\'s camel-case verb', async function () {
      const id = await create();
      await approve(id, { approvedLoanAmount: 50000 }).expect(200);
      const res = await veend.post(`/loans/${id}?command=undoApproval`, { note: 'Transfer failed' }).expect(200);
      expect(res.body.changes.status).to.include({ id: 100 });
      const l = await loan(id);
      expect(l.status.pendingApproval).to.equal(true);
      expect(l).to.include({ principal: 100000 });
      expect(l.timeline).to.not.have.property('approvedOnDate');
    });

    it('rejects and withdraws applications, which then accept nothing', async function () {
      const rejected = await create();
      await veend.post(`/loans/${rejected}?command=reject`, { rejectedOnDate: bookedOn, note: 'Not eligible', ...dated }).expect(200);
      const r = await loan(rejected);
      expect(r.status).to.include({ id: 500, pendingApproval: false, closed: false });
      expect(r.timeline.rejectedOnDate).to.deep.equal(asArray(bookedOn));
      await approve(rejected).expect(403);

      const withdrawn = await create();
      await veend.post(`/loans/${withdrawn}?command=withdrawnByApplicant`, { withdrawnOnDate: bookedOn, ...dated }).expect(200);
      expect((await loan(withdrawn)).status).to.include({ id: 400 });
    });

    it('400s an unknown verb and 404s an unknown loan', async function () {
      const id = await create();
      expect(firstCode(await veend.post(`/loans/${id}?command=frobnicate`, {}).expect(400))).to.equal('validation.msg.loan.command.is.not.one.of.expected.enumerations');
      expect(firstCode(await approve(999999).expect(404))).to.equal('error.msg.loan.id.invalid');
      expect(firstCode(await reader.get('/loans/999999').expect(404))).to.equal('error.msg.loan.id.invalid');
    });
  });

  describe('disburse and undo disbursal (L5)', function () {
    it('disburses: active, fees collected, interest and fees recognised, ledger balanced', async function () {
      const id = await create({ externalId: 'mongo-disbursed' });
      await approve(id).expect(200);
      const res = await disburse(id, { paymentTypeId: 1, externalId: 'NIP-0001' }).expect(200);
      expect(res.body.changes.status).to.include({ id: 300 });

      const l = await loan(id);
      expect(l.status).to.include({ id: 300, active: true, waitingForDisbursal: false });
      expect(l.timeline.actualDisbursementDate).to.deep.equal(asArray(bookedOn));
      expect(l).to.include({ feeChargesAtDisbursementCharged: 500, netDisbursalAmount: 99500 });
      expect(l.summary).to.include({
        principalDisbursed: 100000,
        principalOutstanding: 100000,
        interestCharged: 15000,
        feeChargesCharged: 2500.01,
        feeChargesPaid: 500,
        totalExpectedRepayment: 117500.01,
        totalRepayment: 500,
        totalOutstanding: 117000.01
      });
      expect(l.repaymentSchedule).to.include({ totalOutstanding: 117000.01, totalRepayment: 500 });
      expect(l.repaymentSchedule.periods[0]).to.include({ feeChargesPaid: 500, feeChargesOutstanding: 0 });
      const types = (l.transactions as Txn[]).map((t) => t.type.code);
      expect(types).to.include.members(['loanTransactionType.disbursement', 'loanTransactionType.repaymentAtDisbursement']);
      const disbursement = (l.transactions as Txn[]).find((t) => t.type.disbursement)!;
      expect(disbursement).to.include({ amount: 100000, manuallyReversed: false });

      const net = await roles(id);
      expect(net.LOAN_PORTFOLIO).to.equal(100000);
      expect(await trialBalance()).to.equal(0);
    });

    it('refuses a pending loan, a date before approval, and more than approved', async function () {
      const id = await create();
      expect(firstCode(await disburse(id).expect(403))).to.equal('error.msg.loan.disbursal.not.allowed');
      // Approved a day later, with the expected disbursement moved too (it may not precede approval).
      await approve(id, { approvedOnDate: addDays(bookedOn, 1) }).expect(403);
      await approve(id, { approvedOnDate: addDays(bookedOn, 1), expectedDisbursementDate: addDays(bookedOn, 1) }).expect(200);
      await disburse(id).expect(403);
      await disburse(id, { actualDisbursementDate: addDays(bookedOn, 1), transactionAmount: 100001 }).expect(403);
    });

    it('refuses a transfer reference another disbursement has', async function () {
      const a = await create();
      await approve(a).expect(200);
      await disburse(a, { externalId: 'NIP-dup' }).expect(200);
      const b = await create();
      await approve(b).expect(200);
      const res = await disburse(b, { externalId: 'NIP-dup' }).expect(403);
      expect(firstCode(res)).to.equal('error.msg.loan.transaction.duplicate.externalId');
      expect((await loan(b)).status.id).to.equal(200);
    });

    it('undoes a disbursal: back to approved, transactions reversed, postings reversed', async function () {
      const id = await create();
      await approve(id).expect(200);
      await disburse(id).expect(200);
      const res = await veend.post(`/loans/${id}?command=undodisbursal`, { note: 'Transfer failed' }).expect(200);
      expect(res.body.changes.status).to.include({ id: 200 });

      const l = await loan(id);
      expect(l.status).to.include({ id: 200, waitingForDisbursal: true });
      expect(l).to.not.have.property('summary');
      expect(l.timeline).to.not.have.property('actualDisbursementDate');
      expect((l.transactions as Txn[]).every((t) => t.manuallyReversed)).to.equal(true);
      expect(l.repaymentSchedule.periods[0]).to.include({ feeChargesOutstanding: 500 });
      for (const value of Object.values(await roles(id))) expect(value).to.equal(0);
      expect(await trialBalance()).to.equal(0);

      // And it can be disbursed again.
      await disburse(id).expect(200);
      expect((await loan(id)).status.id).to.equal(300);
    });

    it('disburses less than approved and regenerates the schedule (BR-LN-06)', async function () {
      const id = await create();
      await approve(id).expect(200);
      await disburse(id, { transactionAmount: 75000 }).expect(200);
      const l = await loan(id);
      expect(l).to.include({ principal: 75000, approvedPrincipal: 100000 });
      expect(l.summary.principalDisbursed).to.equal(75000);
      expect(l.repaymentSchedule.totalPrincipalDisbursed).to.equal(75000);
      expect(await trialBalance()).to.equal(0);
    });
  });

  describe('backdated disbursement (BR-LN-04, max-backdate-days)', function () {
    const ops = as('READ_CONFIGURATION,UPDATE_CONFIGURATION', 'BEARER', 'ops');
    const checker = as('DISBURSE_LOAN_CHECKER,READ_LOAN', 'BEARER', 'checker');
    const lateDate = () => addDays(businessDate, -4);
    /** A loan submitted and approved five days ago. */
    const approvedEarly = async () => {
      const on = addDays(businessDate, -5);
      const id = await create({ submittedOnDate: on, expectedDisbursementDate: on });
      await approve(id, { approvedOnDate: on }).expect(200);
      return id;
    };

    it('is a tenant setting, seeded at 3 days', async function () {
      const setting = (await ops.get('/configurations/name/max-backdate-days').expect(200)).body;
      expect(setting).to.include({ id: 1, name: 'max-backdate-days', enabled: true, value: 3, trapDoor: false });
      const all = (await ops.get('/configurations').expect(200)).body;
      expect(all.globalConfiguration.map((c: { name: string }) => c.name)).to.include('max-backdate-days');
      expect((await ops.get('/configurations/1').expect(200)).body.name).to.equal('max-backdate-days');
      expect(firstCode(await ops.get('/configurations/99').expect(404))).to.equal('error.msg.configuration.id.invalid');
      await as('READ_LOAN').get('/configurations').expect(403);
    });

    it('holds a disbursement dated further back for a checker, who releases it', async function () {
      const id = await approvedEarly();
      const held = await disburse(id, { actualDisbursementDate: lateDate() }).expect(200);
      expect(held.body).to.have.keys(['commandId']);
      expect((await loan(id)).status.id).to.equal(200);

      const released = await checker.post(`/makercheckers/${held.body.commandId}?command=approve`).expect(200);
      expect(released.body).to.include({ loanId: id });
      const l = await loan(id);
      expect(l.status.id).to.equal(300);
      expect(l.timeline.actualDisbursementDate).to.deep.equal(asArray(lateDate()));
      expect(await trialBalance()).to.equal(0);
    });

    it('runs at once within the limit, for CHECKER_SUPER_USER, and when the setting is off', async function () {
      const within = await approvedEarly();
      expect((await disburse(within, { actualDisbursementDate: addDays(businessDate, -3) }).expect(200)).body).to.include({ loanId: within });

      const superUser = await approvedEarly();
      const asSuper = as('DISBURSE_LOAN,CHECKER_SUPER_USER,READ_LOAN', 'BEARER', 'supervisor');
      expect((await asSuper.post(`/loans/${superUser}?command=disburse`, { actualDisbursementDate: lateDate(), ...dated }).expect(200)).body).to.include({ loanId: superUser });

      const changed = await ops.put('/configurations/1', { enabled: false }).expect(200);
      expect(changed.body).to.deep.include({ resourceId: 1, changes: { enabled: false } });
      try {
        const off = await approvedEarly();
        expect((await disburse(off, { actualDisbursementDate: lateDate() }).expect(200)).body).to.include({ loanId: off });
      } finally {
        await ops.put('/configurations/1', { enabled: true }).expect(200);
      }
    });

    it('takes a new limit, within 0 to 3650 days', async function () {
      try {
        await ops.put('/configurations/1', { value: 10 }).expect(200);
        const id = await approvedEarly();
        expect((await disburse(id, { actualDisbursementDate: lateDate() }).expect(200)).body).to.include({ loanId: id });
        expect(firstCode(await ops.put('/configurations/1', { value: 4000 }).expect(403))).to.equal('validation.msg.globalConfiguration.value.out.of.range');
        await ops.put('/configurations/1', { frequency: 2 }).expect(400);
      } finally {
        await ops.put('/configurations/1', { value: 3 }).expect(200);
      }
      expect((await ops.get('/configurations/1').expect(200)).body.value).to.equal(3);
    });
  });

  describe('POST /batches (FR-LN-07, composite booking)', function () {
    type Item = { requestId: number; statusCode: number; headers: Array<{ name: string; value: string }>; body: string };
    const parse = (item: Item) => JSON.parse(item.body) as Record<string, unknown> & ErrorBody;
    /** veend-tenant's booking: create, approve and disburse, chained by `$.loanId`. */
    const booking = (overrides: { loan?: object; disburse?: object; headers?: (n: number) => object } = {}) => [
      { requestId: 1, method: 'POST', relativeUrl: 'loans', body: JSON.stringify(application(overrides.loan)), ...overrides.headers?.(1) },
      { requestId: 2, reference: 1, method: 'POST', relativeUrl: 'loans/$.loanId?command=approve', body: JSON.stringify({ approvedOnDate: bookedOn, ...dated }), ...overrides.headers?.(2) },
      {
        requestId: 3,
        reference: 2,
        method: 'POST',
        relativeUrl: 'loans/$.loanId?command=disburse',
        body: JSON.stringify({ actualDisbursementDate: bookedOn, paymentTypeId: 1, ...dated, ...overrides.disburse }),
        ...overrides.headers?.(3)
      }
    ];
    const batch = (items: object[], enclosing = true, who = veend) => who.post(`/batches${enclosing ? '?enclosingTransaction=true' : ''}`, items as unknown as object);
    const byExternalId = async (externalId: string) => (await reader.get(`/loans?externalId=${externalId}`).expect(200)).body.totalFilteredRecords as number;

    it('books a loan in one transaction: create, approve, disburse', async function () {
      const items = (await batch(booking({ loan: { externalId: 'batch-ok' } })).expect(200)).body as Item[];
      expect(items.map((i) => [i.requestId, i.statusCode])).to.deep.equal([[1, 200], [2, 200], [3, 200]]);
      const id = parse(items[0]!).loanId as number;
      expect(parse(items[2]!)).to.include({ loanId: id });
      expect((await loan(id)).status.id).to.equal(300);
      expect(await trialBalance()).to.equal(0);
    });

    it('rolls everything back when an item fails, answering with that item alone', async function () {
      const items = (await batch(booking({ loan: { externalId: 'batch-fails' }, disburse: { transactionAmount: 100001 } })).expect(200)).body as Item[];
      expect(items).to.have.length(1);
      expect(items[0]).to.include({ requestId: 3, statusCode: 403 });
      expect(parse(items[0]!).userMessageGlobalisationCode).to.equal('validation.msg.domain.rule.violation');
      expect(await byExternalId('batch-fails')).to.equal(0);
      expect(await trialBalance()).to.equal(0);
      // The refusal is still on record, after the rollback.
      const [row] = await withTenantTx(TENANT, (tx) => tx.query<{ status: string }>("SELECT status FROM command_log WHERE type = 'DISBURSE_LOAN' ORDER BY chain_seq DESC LIMIT 1"));
      expect(row!.status).to.equal('FAILED');
    });

    it('creates a client and books its loan, the loan naming the client by reference', async function () {
      const client = { firstname: 'Tunde', lastname: 'Bello', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(bookedOn, -1), ...dated };
      const [create, approveIt, disburseIt] = booking({ loan: { clientId: '$.clientId', externalId: 'batch-client' } });
      const items = [
        { requestId: 10, method: 'POST', relativeUrl: 'clients', body: JSON.stringify(client) },
        { ...create, reference: 10 },
        approveIt,
        disburseIt
      ];
      const out = (await batch(items).expect(200)).body as Item[];
      expect(out.map((i) => i.statusCode)).to.deep.equal([200, 200, 200, 200]);
      const l = await loan(parse(out[1]!).loanId as number);
      expect(l.clientId).to.equal(parse(out[0]!).clientId);
      expect(l.status.id).to.equal(300);
    });

    it('replays items sent again with the same Idempotency-Key', async function () {
      const keyed = booking({ loan: { externalId: 'batch-keyed' }, headers: (n) => ({ headers: [{ name: 'Idempotency-Key', value: `book-keyed-${n}` }] }) });
      const first = (await batch(keyed).expect(200)).body as Item[];
      const again = (await batch(keyed).expect(200)).body as Item[];
      expect(again.map((i) => i.body)).to.deep.equal(first.map((i) => i.body));
      expect(again[0]!.headers).to.deep.include({ name: 'x-served-from-cache', value: 'true' });
      expect(await byExternalId('batch-keyed')).to.equal(1);
    });

    it('without an enclosing transaction, runs items one by one and skips those whose reference failed', async function () {
      const items = [
        { requestId: 1, method: 'POST', relativeUrl: 'loans', body: JSON.stringify(application({ externalId: 'batch-loose-ok' })) },
        { requestId: 2, method: 'POST', relativeUrl: 'loans/999999?command=approve', body: JSON.stringify({ approvedOnDate: bookedOn, ...dated }) },
        { requestId: 3, reference: 2, method: 'POST', relativeUrl: 'loans/$.loanId?command=disburse', body: '{}' },
        { requestId: 4, reference: 1, method: 'GET', relativeUrl: 'loans/$.loanId?associations=repaymentSchedule' }
      ];
      const out = (await batch(items, false).expect(200)).body as Item[];
      expect(out.map((i) => [i.requestId, i.statusCode])).to.deep.equal([[1, 200], [2, 404], [3, 409], [4, 200]]);
      expect(parse(out[2]!).userMessageGlobalisationCode).to.equal('error.msg.batch.parent.request.failed');
      expect(parse(out[3]!)).to.have.property('repaymentSchedule');
      expect(await byExternalId('batch-loose-ok')).to.equal(1);
    });

    it('checks each item against its own route: permission, unknown resource, GET in a transaction', async function () {
      const limited = as('CREATE_LOAN,READ_LOAN', 'BASIC');
      const denied = (await batch(booking({ loan: { externalId: 'batch-denied' } }), true, limited).expect(200)).body as Item[];
      expect(denied).to.have.length(1);
      expect(denied[0]).to.include({ requestId: 2, statusCode: 403 });
      expect(await byExternalId('batch-denied')).to.equal(0);

      const unknown = (await batch([{ requestId: 1, method: 'POST', relativeUrl: 'nothing/here', body: '{}' }]).expect(200)).body as Item[];
      expect(unknown[0]).to.include({ statusCode: 404 });

      const read = (await batch([{ requestId: 1, method: 'GET', relativeUrl: 'loans/1' }]).expect(200)).body as Item[];
      expect(parse(read[0]!).errors![0]!.userMessageGlobalisationCode).to.equal('validation.msg.batch.get.not.supported.in.enclosing.transaction');

      const unresolved = [
        { requestId: 1, method: 'POST', relativeUrl: 'loans', body: JSON.stringify(application({ externalId: 'batch-unresolved' })) },
        { requestId: 2, reference: 1, method: 'POST', relativeUrl: 'loans/$.nothing?command=approve', body: '{}' }
      ];
      const out = (await batch(unresolved).expect(200)).body as Item[];
      expect(parse(out[0]!).errors![0]!.userMessageGlobalisationCode).to.equal('validation.msg.batch.reference.unresolved');
      expect(await byExternalId('batch-unresolved')).to.equal(0);
    });

    it('400s a malformed batch with every problem', async function () {
      await batch([]).expect(400);
      const res = await batch([
        { requestId: 1, method: 'POST', relativeUrl: 'loans' },
        { requestId: 1, method: 'PATCH', relativeUrl: '' },
        { requestId: 3, reference: 4, method: 'GET', relativeUrl: 'loans/1' },
        { requestId: 4, method: 'GET', relativeUrl: 'loans/1' }
      ]).expect(400);
      const codes = (res.body as ErrorBody).errors!.map((e) => e.userMessageGlobalisationCode);
      expect(codes).to.include.members(['validation.msg.batch.requestId.duplicate', 'validation.msg.batch.method.invalid', 'validation.msg.batch.relativeUrl.cannot.be.blank', 'validation.msg.batch.reference.invalid']);
    });
  });

  describe('reads (L8, L9)', function () {
    it('serves associations=repaymentSchedule without transactions, and no associations', async function () {
      const id = await create();
      const schedule = await loan(id, 'repaymentSchedule');
      expect(schedule).to.have.property('repaymentSchedule');
      expect(schedule).to.not.have.property('transactions');
      const periods = schedule.repaymentSchedule.periods as Period[];
      expect(periods.slice(1).map((p) => p.period)).to.deep.equal([1, 2, 3]);
      const bare = (await reader.get(`/loans/${id}`).expect(200)).body;
      expect(bare).to.not.have.property('repaymentSchedule');
      expect(bare).to.not.have.property('transactions');
    });

    it('finds loans by external id and by client', async function () {
      const id = await create({ externalId: 'mongo-find-me' });
      expect((await reader.get('/loans/external-id/mongo-find-me').expect(200)).body.id).to.equal(id);
      expect(firstCode(await reader.get('/loans/external-id/nobody').expect(404))).to.equal('error.msg.loan.external.id.invalid');
      const page = (await reader.get(`/loans?externalId=mongo-find-me`).expect(200)).body;
      expect(page.totalFilteredRecords).to.equal(1);
      expect(page.pageItems[0].id).to.equal(id);
      const byClient = (await reader.get(`/loans?clientId=${clientId}&limit=2`).expect(200)).body;
      expect(byClient.pageItems).to.have.length(2);
      expect(byClient.totalFilteredRecords).to.be.greaterThan(2);
    });

    it('needs READ_LOAN', async function () {
      const id = await create();
      await as('READ_CLIENT').get(`/loans/${id}`).expect(403);
    });
  });

  describe('the OpenAPI document', function () {
    type Schemas = Record<string, { properties?: Record<string, unknown> }>;
    const schemas = (JSON.parse(readFileSync('docs/api/fineract-mod-openapi.json', 'utf8')) as { components: { schemas: Schemas } }).components.schemas;
    const props = (name: string) => Object.keys(schemas[name]!.properties ?? {}).sort();
    /** Fields a disbursed, unpaid, on-time loan does not show. */
    const ABSENT = new Set([
      'loanProductDescription', 'expectedFirstRepaymentOnDate', 'summary', 'repaymentSchedule', 'transactions',
      'rejectedOnDate', 'rejectedByUsername', 'withdrawnOnDate', 'withdrawnByUsername', 'closedOnDate',
      'overdueSinceDate', 'obligationsMetOnDate', 'totalOverdue', 'reversedOnDate', 'paymentDetailData', 'externalId'
    ]);
    const matches = (name: string, value: object) => {
      const shown = Object.keys(value).sort();
      expect(shown.filter((k) => !props(name).includes(k)), `${name}: undocumented`).to.deep.equal([]);
      expect(props(name).filter((k) => !shown.includes(k) && !ABSENT.has(k)), `${name}: documented, not shown`).to.deep.equal([]);
    };

    it('lists the fields GET /loans/{id} shows', async function () {
      const id = await create({ externalId: 'mongo-openapi' });
      await approve(id).expect(200);
      await disburse(id, { paymentTypeId: 1 }).expect(200);
      const l = await loan(id);
      matches('LoanAccountData', l);
      matches('LoanStatusData', l.status);
      matches('LoanTimelineData', l.timeline);
      matches('LoanSummaryData', l.summary);
      matches('LoanRepaymentScheduleData', l.repaymentSchedule);
      matches('LoanDisbursementPeriodData', l.repaymentSchedule.periods[0]);
      matches('LoanSchedulePeriodData', l.repaymentSchedule.periods[1]);
      const transactions = l.transactions as Array<{ type: object }>;
      for (const t of transactions) matches('LoanTransactionData', t);
      matches('LoanTransactionTypeData', transactions[0]!.type);
    });
  });

  describe('PUT /datatables/loandata/{loanId} (L10)', function () {
    it('updates the mandate reference and finds the loan by it', async function () {
      const id = await create();
      await veend.put(`/datatables/loandata/${id}?genericResultSet=true`, { remitaMandateReference: 'RMT-123' }).expect(200);
      const rows = (await reader.get(`/datatables/loandata/${id}`).expect(200)).body;
      expect(rows[0]).to.include({ remitaMandateReference: 'RMT-123', loanReason: 'School fees' });
      const found = (await as('READ_LOAN,READ_DATATABLE').get('/datatables/loandata/query?columnFilter=remitaMandateReference&valueFilter=RMT-123').expect(200)).body;
      expect(found.map((r: { loan_id: number }) => r.loan_id)).to.deep.equal([id]);
    });

    it('404s a loan that does not exist', async function () {
      await veend.put('/datatables/loandata/999999', { remitaMandateReference: 'RMT-404' }).expect(404);
    });
  });
});
