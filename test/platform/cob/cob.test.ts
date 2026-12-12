/**
 * Close of business (P4, 05-modules/cob-jobs.md): the platform runner, scheduler and commands, with
 * lending's LOAN target and ACCRUAL step and the kernel's trial-balance tenant step, driven through the
 * Fineract API and the clock's scheduler.
 *
 * - Start rules (BR-COB-08): one run per date, in order, never ahead of the COB date, not while paused.
 * - Accrual (BR-COB-05): accrual-periodic loans accrue daily; the receivable equals what was accrued.
 * - Inline COB (FR-COB-05) and the item lock (BR-COB-09): a command on a loan behind the latest run
 *   closes it first; a loan locked by COB answers Fineract's 409 `error.msg.loan.locked`.
 * - Failure and retry (FR-COB-03): a failing item fails the run; the scheduler stops; retry finishes it.
 * - Kill anywhere (cob-jobs §9): runs whose processes die at different items, and a run whose item
 *   fails once, end in exactly the state of a clean run on an identical tenant.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { BATCH_ROUTES } from '../../../src/api/fineract/batches.js';
import { BUSINESS_DATE_ROUTES } from '../../../src/api/fineract/businessdate.js';
import { CHARGE_ROUTES } from '../../../src/api/fineract/charges.js';
import { CLIENT_ROUTES } from '../../../src/api/fineract/clients.js';
import { COB_RUN_ROUTES } from '../../../src/api/fineract/cobruns.js';
import { LOAN_PRODUCT_ROUTES } from '../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../src/api/fineract/loans.js';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { profileNamed } from '../../../src/config/profiles.js';
import { installCob } from '../../../src/jobs/cob.js';
import { readBusinessDates } from '../../../src/platform/business-date/index.js';
import { commandBus } from '../../../src/platform/commands/bus.js';
import { DomainRuleError } from '../../../src/platform/commands/errors.js';
import { COB_ITEM_ATTEMPTS, cobPrincipal, cobRegistry, CobRunner, CobScheduler, findRun, setInlineCob } from '../../../src/platform/cob/index.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { withCapability, withTenantTx, type TxHandle } from '../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';
import { principal } from '../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
const RULES = 'cobrules';
const CHAOS = 'cobchaos';
const CLEAN = 'cobclean';
const LEASE = 'coblease';

const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const iso = (d: number[]) => `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
type ErrorBody = { errors?: Array<{ userMessageGlobalisationCode: string }> };
const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode;

describe('Close of business (P4)', function () {
  this.timeout(120_000);

  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({
        tenantKey: req.get('X-Test-Tenant') ?? RULES,
        actorType: req.get('X-Test-Actor-Type') === 'PLATFORM' ? 'PLATFORM' : 'SERVICE',
        actorId: req.get('X-Test-Actor') ?? 'veend',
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
          { path: '/charges', routes: CHARGE_ROUTES },
          { path: '/clients', routes: CLIENT_ROUTES },
          { path: '/loanproducts', routes: LOAN_PRODUCT_ROUTES },
          { path: '/loans', routes: LOAN_ROUTES },
          { path: '/batches', routes: BATCH_ROUTES },
          { path: '/cobruns', routes: COB_RUN_ROUTES, extension: true }
        ]
      })
    );

  const as = (tenant: string, permissions: string, actorType: 'SERVICE' | 'PLATFORM' = 'SERVICE') => {
    const headers = (r: request.Test) => r.set('X-Test-Tenant', tenant).set('X-Test-Permissions', permissions).set('X-Test-Actor-Type', actorType);
    return {
      get: (path: string) => headers(request(app).get(`${API}${path}`)),
      post: (path: string, body: object = {}) => headers(request(app).post(`${API}${path}`)).send(body)
    };
  };
  const admin = (tenant: string) => as(tenant, 'ALL_FUNCTIONS');
  const platform = (tenant: string) => as(tenant, 'UPDATE_BUSINESS_DATE,PLATFORM_ADMIN', 'PLATFORM');
  const moveBusinessDate = (tenant: string, date: string) => platform(tenant).post('/businessdate', { type: 'BUSINESS_DATE', date, ...dated }).expect(200);
  const dates = (tenant: string) => withTenantTx(tenant, (tx) => readBusinessDates(tx));
  const startCob = (tenant: string, cobDate: string) => commandBus.execute('START_COB', { cobDate }, { principal: cobPrincipal(tenant), idempotencyKey: `test-cob-${cobDate}` });
  const refusal = async (promise: Promise<unknown>): Promise<string | undefined> => {
    try {
      await promise;
    } catch (err) {
      if (err instanceof DomainRuleError) return err.code;
      throw err;
    }
    return undefined;
  };
  const lending = <T>(tenant: string, fn: (tx: TxHandle) => Promise<T>) => withTenantTx(tenant, () => withCapability('lending', fn));
  const kernel = <T>(tenant: string, fn: (tx: TxHandle) => Promise<T>) => withTenantTx(tenant, () => withCapability('kernel', fn));

  /** Each ledger role's net debit on one loan's lines. */
  const roles = (tenant: string, loanId: number) =>
    kernel(tenant, async (tx) => {
      const rows = await tx.query<{ role: string; net: string }>('SELECT role, sum(debit - credit)::text AS net FROM journal_line WHERE loan_id = $1 GROUP BY role', [loanId]);
      return Object.fromEntries(rows.map((r) => [r.role, Number(r.net)])) as Record<string, number>;
    });
  const trialBalance = (tenant: string) =>
    kernel(tenant, async (tx) => Number((await tx.query<{ t: string }>('SELECT coalesce(sum(debit - credit), 0)::text AS t FROM journal_line'))[0]!.t));
  const accruals = (tenant: string, loanId: number) =>
    lending(tenant, (tx) =>
      tx.query<{ date: string; interest: string; fee: string; reversed: boolean }>(
        "SELECT to_char(transaction_date, 'YYYY-MM-DD') AS date, interest_portion::numeric(19,2)::text AS interest, fee_portion::numeric(19,2)::text AS fee, reversed FROM loan_transaction WHERE loan_id = $1 AND type = 10 ORDER BY transaction_date, id",
        [loanId]
      )
    );

  /** A tenant with a client, veend-tenant's charges and an accrual-periodic copy of its product. */
  async function setUpTenant(key: string): Promise<{ clientId: number; today: string }> {
    await provisionTenant({ key, name: `COB ${key}` });
    const { business: today } = await dates(key);
    const a = admin(key);
    const clientId = (await a.post('/clients', { firstname: 'Ngozi', lastname: 'Eze', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(today, -30), ...dated }).expect(200)).body
      .clientId as number;
    await a.post('/charges', { name: 'Processing fee', chargeAppliesTo: 1, currencyCode: 'NGN', amount: 500, chargeTimeType: 1, chargeCalculationType: 1, chargePaymentMode: 0, active: true, locale: 'en' }).expect(200);
    await a
      .post('/charges', { name: 'Loan service fee', chargeAppliesTo: 1, currencyCode: 'NGN', amount: 2, chargeTimeType: 8, chargeCalculationType: 2, chargePaymentMode: 0, active: true, minCap: 500, maxCap: 5000, locale: 'en' })
      .expect(200);
    await a
      .post('/loanproducts', {
        name: 'Periodic advance', shortName: 'Prd', currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: 100000, minPrincipal: 10000, maxPrincipal: 500000,
        numberOfRepayments: 3, minNumberOfRepayments: 1, maxNumberOfRepayments: 6, repaymentEvery: 1, repaymentFrequencyType: 2, interestRatePerPeriod: 5,
        minInterestRatePerPeriod: 2.5, maxInterestRatePerPeriod: 10, interestRateFrequencyType: 2, interestType: 1, amortizationType: 1, interestCalculationPeriodType: 1,
        transactionProcessingStrategyId: 1, accountingRule: 3, charges: [{ id: 1 }, { id: 2 }],
        fundSourceAccountId: 5, loanPortfolioAccountId: 9, interestOnLoanAccountId: 30, incomeFromFeeAccountId: 32, incomeFromPenaltyAccountId: 31, writeOffAccountId: 24,
        overpaymentLiabilityAccountId: 19, transfersInSuspenseAccountId: 8, incomeFromRecoveryAccountId: 33,
        receivableInterestAccountId: 6, receivableFeeAccountId: 10, receivablePenaltyAccountId: 7, locale: 'en'
      })
      .expect(200);
    return { clientId, today };
  }

  /** Create, approve and disburse in one batch, as veend-tenant books (FR-LN-07). */
  async function book(tenant: string, clientId: number, amount: number, on: string, tag: string): Promise<number> {
    const application = {
      productId: 1, clientId, loanType: 'individual', principal: amount, loanTermFrequency: 3, loanTermFrequencyType: 2, numberOfRepayments: 3,
      repaymentEvery: 1, repaymentFrequencyType: 2, interestRatePerPeriod: 5, amortizationType: 1, interestType: 1, interestCalculationPeriodType: 1,
      expectedDisbursementDate: on, submittedOnDate: on, transactionProcessingStrategyId: 1,
      charges: [{ chargeId: 1, amount: 500 }, { chargeId: 2, amount: 2 }], externalId: `${tenant}-${tag}`, ...dated
    };
    const items = [
      { requestId: 1, method: 'POST', relativeUrl: 'loans', body: JSON.stringify(application) },
      { requestId: 2, reference: 1, method: 'POST', relativeUrl: 'loans/$.loanId?command=approve', body: JSON.stringify({ approvedOnDate: on, ...dated }) },
      { requestId: 3, reference: 2, method: 'POST', relativeUrl: 'loans/$.loanId?command=disburse', body: JSON.stringify({ actualDisbursementDate: on, paymentTypeId: 1, ...dated }) }
    ];
    const res = await admin(tenant).post('/batches?enclosingTransaction=true', items as unknown as object).expect(200);
    const results = res.body as Array<{ statusCode: number; body: string }>;
    expect(results.map((r) => r.statusCode), JSON.stringify(results)).to.deep.equal([200, 200, 200]);
    return (JSON.parse(results[0]!.body) as { loanId: number }).loanId;
  }

  const firstDue = async (tenant: string, loanId: number) => {
    const l = (await admin(tenant).get(`/loans/${loanId}?associations=repaymentSchedule`).expect(200)).body;
    return iso((l.repaymentSchedule.periods as Array<{ period?: number; dueDate: number[] }>).find((p) => p.period === 1)!.dueDate);
  };

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await installCob(profileNamed('bank'));
  });

  after(async function () {
    setInlineCob(undefined);
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('one tenant, run by run', function () {
    let d0: string;
    let l1: number;
    let l2: number;
    const runner = new CobRunner({ concurrency: 2 });

    before(async function () {
      const { clientId, today } = await setUpTenant(RULES);
      d0 = today;
      l1 = await book(RULES, clientId, 100000, d0, 'l1');
      l2 = await book(RULES, clientId, 50000, d0, 'l2');
    });

    it('starts runs only in order, up to the COB date, and not while paused (BR-COB-08)', async function () {
      expect((await dates(RULES)).cob).to.equal(addDays(d0, -1));
      expect(await refusal(startCob(RULES, d0))).to.equal('error.msg.cob.date.not.closed');

      await as(RULES, 'PAUSE_COB').post('/cobruns?command=pause').expect(200);
      expect((await as(RULES, 'READ_COB').get('/cobruns').expect(200)).body).to.include({ paused: true });
      expect(await refusal(startCob(RULES, addDays(d0, -1)))).to.equal('error.msg.cob.paused');
      await as(RULES, 'PAUSE_COB').post('/cobruns?command=resume').expect(200);

      // The first run: the loans were disbursed on d0, after its date, so it closes nothing.
      expect(await refusal(startCob(RULES, addDays(d0, -1)))).to.equal(undefined);
      const first = await runner.process(RULES, addDays(d0, -1));
      expect(first).to.include({ status: 'SUCCEEDED', itemsTotal: 0 });
      expect(first.stats).to.include({ trialBalance: 'BALANCED' });

      expect(await refusal(startCob(RULES, addDays(d0, -2)))).to.equal('error.msg.cob.date.already.closed');
      await moveBusinessDate(RULES, addDays(d0, 3));
      expect(await refusal(startCob(RULES, addDays(d0, 1)))).to.equal('error.msg.cob.previous.date.not.closed');
      // Starting a date again returns its run.
      expect(await refusal(startCob(RULES, addDays(d0, -1)))).to.equal(undefined);
    });

    it('accrues accrual-periodic loans daily, the receivable equal to what was accrued (BR-COB-05)', async function () {
      await startCob(RULES, d0);
      expect(await runner.process(RULES, d0)).to.include({ status: 'SUCCEEDED', itemsTotal: 2, itemsDone: 2 });
      // Disbursed on d0: nothing to accrue through d0 itself.
      expect(await accruals(RULES, l1)).to.deep.equal([]);

      await startCob(RULES, addDays(d0, 1));
      await runner.process(RULES, addDays(d0, 1));
      const [day1] = await accruals(RULES, l1);
      const period = daysBetween(d0, await firstDue(RULES, l1));
      // One day of instalment 1's 5,000 interest.
      expect(Math.abs(Number(day1!.interest) - 5000 / period)).to.be.lessThan(0.01);
      const net = await roles(RULES, l1);
      const accrued = (await accruals(RULES, l1)).reduce((s, a) => s + Number(a.interest), 0);
      expect(net.INTEREST_RECEIVABLE).to.equal(accrued);
      expect(await trialBalance(RULES)).to.equal(0);

      // A run processed again changes nothing: its items are stamped.
      await runner.process(RULES, addDays(d0, 1));
      expect(await accruals(RULES, l1)).to.have.length(1);
    });

    it('closes a loan inline before a command on it, once (FR-COB-05)', async function () {
      await startCob(RULES, addDays(d0, 2));
      // The run has not reached the loan; a repayment on it first closes it for the run's date.
      await admin(RULES)
        .post(`/loans/${l1}/transactions?command=repayment`, { transactionDate: addDays(d0, 3), transactionAmount: 1000, paymentTypeId: 1, ...dated })
        .expect(200);
      expect((await accruals(RULES, l1)).map((a) => a.date)).to.deep.equal([addDays(d0, 1), addDays(d0, 2)]);
      expect(await runner.process(RULES, addDays(d0, 2))).to.include({ status: 'SUCCEEDED', itemsDone: 2 });
      // The run did not accrue the loan a second time.
      expect((await accruals(RULES, l1)).map((a) => a.date)).to.deep.equal([addDays(d0, 1), addDays(d0, 2)]);
      expect(await trialBalance(RULES)).to.equal(0);
    });

    it("answers Fineract's 409 error.msg.loan.locked while COB holds the loan (BR-COB-09)", async function () {
      await moveBusinessDate(RULES, addDays(d0, 4));
      await startCob(RULES, addDays(d0, 3));
      // COB's lock on the loan, held from another connection (advisory locks are database-wide).
      const holder = await getPool().connect();
      let res: request.Response;
      try {
        await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`cob:${RULES}:LOAN:${l1}`]);
        res = await admin(RULES).post(`/loans/${l1}/transactions?command=repayment`, { transactionDate: addDays(d0, 4), transactionAmount: 1000, paymentTypeId: 1, ...dated });
      } finally {
        await holder.query('SELECT pg_advisory_unlock_all()');
        holder.release();
      }
      expect(res.status, JSON.stringify(res.body)).to.equal(409);
      expect(firstCode(res) ?? res.body.userMessageGlobalisationCode).to.equal('error.msg.loan.locked');
      expect(res.get('Retry-After')).to.equal('5');
      expect(await runner.process(RULES, addDays(d0, 3))).to.include({ status: 'SUCCEEDED' });
    });

    it('fails a run whose item fails, stops the scheduler, and finishes it on retry (FR-COB-03)', async function () {
      const scheduler = new CobScheduler({ runner });
      let failing = true;
      // l1 loses a deadlock twice (as two items meeting on GL balance rows can): the runner runs its
      // transaction again, and the third attempt closes it once.
      let deadlocks = 0;
      cobRegistry.registerStep({
        target: 'LOAN',
        name: 'TEST_FAILURE',
        order: 95,
        capability: 'lending',
        run: async (ctx) => {
          if (failing && ctx.itemId === l2) throw new Error('simulated step failure');
          if (ctx.itemId === l1 && deadlocks < COB_ITEM_ATTEMPTS - 1) {
            deadlocks++;
            throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
          }
        }
      });
      try {
        await moveBusinessDate(RULES, addDays(d0, 5));
        const failed = await scheduler.catchUp(RULES);
        expect(failed.stopped).to.equal('FAILED');
        const cobDate = addDays(d0, 4);
        const detail = (await as(RULES, 'READ_COB').get(`/cobruns/${cobDate}`).expect(200)).body;
        expect(detail.status).to.include({ code: 'cobRunStatus.failed' });
        expect(detail.failures).to.deep.equal([{ target: 'LOAN', itemId: l2, step: 'TEST_FAILURE', message: 'simulated step failure', attempts: 1 }]);
        // The failed item's accrual rolled back with it; the other loan closed.
        expect((await accruals(RULES, l2)).map((a) => a.date)).to.not.include(cobDate);
        expect((await accruals(RULES, l1)).map((a) => a.date)).to.include(cobDate);
        expect(deadlocks).to.equal(COB_ITEM_ATTEMPTS - 1);
        const l1Dates = (await accruals(RULES, l1)).filter((a) => !a.reversed).map((a) => a.date);
        expect(new Set(l1Dates).size, 'one accrual per date despite the retries').to.equal(l1Dates.length);
        expect((await scheduler.catchUp(RULES)).stopped).to.equal('FAILED');

        failing = false;
        await as(RULES, 'EXECUTE_COB').post(`/cobruns/${detail.id}?command=retry`).expect(200);
        const resumed = await scheduler.catchUp(RULES);
        expect(resumed.stopped).to.equal(undefined);
        expect(resumed.runs).to.deep.equal([{ cobDate, status: 'SUCCEEDED' }]);
        expect((await accruals(RULES, l2)).filter((a) => a.date === cobDate)).to.have.length(1);
        expect((await as(RULES, 'READ_COB').get(`/cobruns/${cobDate}`).expect(200)).body.failures).to.deep.equal([]);
      } finally {
        cobRegistry.unregisterStep('LOAN', 'TEST_FAILURE');
      }
    });

    it('reverses the accruals when a disbursement is undone', async function () {
      expect((await accruals(RULES, l2)).length).to.be.greaterThan(0);
      await admin(RULES).post(`/loans/${l2}?command=undodisbursal`, {}).expect(200);
      expect((await accruals(RULES, l2)).every((a) => a.reversed)).to.equal(true);
      const net = await roles(RULES, l2);
      expect(Object.values(net).every((v) => v === 0), JSON.stringify(net)).to.equal(true);
      expect(await trialBalance(RULES)).to.equal(0);
    });

    it('lists runs and shows one with its partitions, behind READ_COB', async function () {
      const list = (await as(RULES, 'READ_COB').get(`/cobruns?fromDate=${d0}&${new URLSearchParams(dated)}`).expect(200)).body;
      expect(list.paused).to.equal(false);
      expect(list.pageItems.map((r: { cobDate: number[] }) => iso(r.cobDate))).to.deep.equal([4, 3, 2, 1, 0].map((n) => addDays(d0, n)));
      const one = (await as(RULES, 'READ_COB').get(`/cobruns/${list.pageItems[0].id}`).expect(200)).body;
      expect(one.partitions).to.deep.equal([{ runId: one.id, target: 'LOAN', idx: 0, fromId: l1, toId: l2, items: 2, status: 'SUCCEEDED', attempts: 2 }]);
      expect(firstCode(await as(RULES, 'READ_COB').get('/cobruns/1999-01-01').expect(404))).to.equal('error.msg.cobrun.id.invalid');
      await as(RULES, 'READ_LOAN').get('/cobruns').expect(403);
      await as(RULES, 'READ_COB').post('/cobruns?command=pause').expect(403);
      expect(firstCode(await as(RULES, 'PAUSE_COB').post('/cobruns?command=halt').expect(400))).to.be.a('string');
    });
  });

  describe('partition leases', function () {
    const partitions = () =>
      withTenantTx(LEASE, (tx) => tx.query<{ status: string; claimed_by: string; attempts: number }>('SELECT status, claimed_by, attempts FROM cob_partition ORDER BY run_id, idx'));
    const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    let d0: string;

    before(async function () {
      const { clientId, today } = await setUpTenant(LEASE);
      d0 = today;
      for (const [i, amount] of [100000, 50000, 75000, 60000].entries()) await book(LEASE, clientId, amount, d0, `l${i}`);
      await moveBusinessDate(LEASE, addDays(d0, 3));
    });

    it('keeps a slow but live process on its partition: it renews the claim, so nothing is taken over', async function () {
      await startCob(LEASE, d0);
      // 4 items at 250 ms each outlive a 600 ms lease; renewing every 200 ms keeps it.
      const slow = new CobRunner({ concurrency: 1, leaseMs: 600, workerId: 'slow', beforeItem: () => pause(250) });
      let other = 0;
      const second = new CobRunner({ concurrency: 1, leaseMs: 600, workerId: 'second', beforeItem: () => void other++ });
      const running = slow.process(LEASE, d0);
      await pause(750);
      await second.process(LEASE, d0);
      expect(await running).to.include({ status: 'SUCCEEDED' });
      expect(other, 'the second process closed nothing').to.equal(0);
      expect(await partitions()).to.deep.equal([{ status: 'SUCCEEDED', claimed_by: 'slow', attempts: 1 }]);
    });

    it('stops a process whose partition was taken over and leaves it to the new owner', async function () {
      const cobDate = addDays(d0, 1);
      await startCob(LEASE, cobDate);
      let seen = 0;
      const losing = new CobRunner({
        concurrency: 1,
        leaseMs: 300,
        workerId: 'losing',
        beforeItem: async () => {
          // After its first item, another process takes the partition (as if this one had looked dead).
          if (seen++ === 1) await withTenantTx(LEASE, (tx) => tx.execute("UPDATE cob_partition SET claimed_by = 'taker', claimed_at = clock_timestamp() WHERE status = 'RUNNING'"));
          await pause(150);
        }
      });
      expect(await losing.process(LEASE, cobDate)).to.include({ status: 'RUNNING' });
      expect((await partitions()).at(-1)).to.deep.equal({ status: 'RUNNING', claimed_by: 'taker', attempts: 1 });
      // The new owner (here it, in turn, looks dead once its lease has passed) finishes the run.
      await pause(350);
      expect(await new CobRunner({ concurrency: 1, leaseMs: 300, workerId: 'taker' }).process(LEASE, cobDate)).to.include({ status: 'SUCCEEDED' });
      expect(await trialBalance(LEASE)).to.equal(0);
    });
  });

  describe('kill anywhere (cob-jobs §9)', function () {
    const LOANS = [100000, 50000, 200000, 75000];
    const DAYS = 4;

    /** Everything COB writes, in a form two tenants can be compared by. */
    const state = async (tenant: string) => ({
      transactions: await lending(tenant, (tx) =>
        tx.query(
          "SELECT loan_id, type, to_char(transaction_date, 'YYYY-MM-DD') AS date, amount::text, interest_portion::text, fee_portion::text, penalty_portion::text, reversed FROM loan_transaction ORDER BY loan_id, transaction_date, type, id"
        )
      ),
      ledger: await kernel(tenant, (tx) =>
        tx.query(
          "SELECT to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.event, l.role, l.loan_id, l.debit::text, l.credit::text FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id ORDER BY l.loan_id, e.entry_date, e.event, l.role, l.debit, l.credit"
        )
      ),
      stamps: await withTenantTx(tenant, (tx) => tx.query("SELECT target, item_id, to_char(last_cob_date, 'YYYY-MM-DD') AS date FROM cob_item ORDER BY target, item_id")),
      runs: await withTenantTx(tenant, (tx) =>
        tx.query("SELECT to_char(cob_date, 'YYYY-MM-DD') AS date, status, items_total, items_done, items_failed, stats FROM cob_run ORDER BY cob_date")
      )
    });

    it('ends, whatever process dies where, in the state of a clean run', async function () {
      let d0 = '';
      for (const tenant of [CLEAN, CHAOS]) {
        const { clientId, today } = await setUpTenant(tenant);
        d0 = today;
        for (const [i, amount] of LOANS.entries()) await book(tenant, clientId, amount, d0, `l${i}`);
        await moveBusinessDate(tenant, addDays(d0, DAYS + 1));
      }

      // The clean tenant: one run per date, nothing goes wrong.
      const clean = new CobRunner({ concurrency: 1 });
      for (let n = 0; n <= DAYS; n++) {
        await startCob(CLEAN, addDays(d0, n));
        expect(await clean.process(CLEAN, addDays(d0, n))).to.include({ status: 'SUCCEEDED' });
      }

      // The other: on date n the process dies before its item n (each date a different item, the last
      // one past every item), a second dies after one more item, a third (taking over the expired claims)
      // finishes. On one date an item also fails once inside its transaction, and the run is retried.
      let kills = 0;
      for (let n = 0; n <= DAYS; n++) {
        const cobDate = addDays(d0, n);
        await startCob(CHAOS, cobDate);
        let seen = 0;
        const dying = (at: number) =>
          new CobRunner({
            concurrency: 1,
            leaseMs: 0,
            beforeItem: () => {
              if (seen++ === at) throw new Error('process killed');
            }
          });
        await dying(n).process(CHAOS, cobDate).then(
          () => undefined,
          (err: Error) => {
            expect(err.message).to.equal('process killed');
            kills++;
          }
        );
        seen = 0;
        await dying(1).process(CHAOS, cobDate).then(
          () => undefined,
          (err: Error) => {
            expect(err.message).to.equal('process killed');
            kills++;
          }
        );
        let failOnce = n === 2;
        if (failOnce) {
          cobRegistry.registerStep({
            target: 'LOAN',
            name: 'TEST_CRASH',
            order: 96,
            capability: 'lending',
            run: async () => {
              if (failOnce) {
                failOnce = false;
                throw new Error('crashed mid-item');
              }
            }
          });
        }
        try {
          let run = await new CobRunner({ concurrency: 1, leaseMs: 0 }).process(CHAOS, cobDate);
          if (run.status === 'FAILED') {
            await commandBus.execute('RETRY_COB', { cobDate }, { principal: cobPrincipal(CHAOS) });
            run = await new CobRunner({ concurrency: 1, leaseMs: 0 }).process(CHAOS, cobDate);
          }
          expect(run, cobDate).to.include({ status: 'SUCCEEDED' });
        } finally {
          cobRegistry.unregisterStep('LOAN', 'TEST_CRASH');
        }
      }

      // Dates 0-3: the first process dies before item n, the second (which also passes the items already
      // stamped) before the second item; date 4 runs through.
      expect(kills).to.equal(8);
      const [a, b] = [await state(CLEAN), await state(CHAOS)];
      expect(a.transactions.length).to.be.greaterThan(LOANS.length * 2);
      expect(b).to.deep.equal(a);
      expect(await trialBalance(CHAOS)).to.equal(0);
      expect((await withTenantTx(CHAOS, (tx) => findRun(tx, addDays(d0, DAYS))))!.status).to.equal('SUCCEEDED');
    });
  });
});
