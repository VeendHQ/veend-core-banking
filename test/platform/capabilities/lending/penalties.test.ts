/**
 * Overdue penalties (P4, 05-modules/charges.md BR-CHG-05, cob-jobs.md BR-COB-06):
 *
 * - The pure planner, as Fineract 1.9's "apply charge to overdue loans" step: the wait period, backdating,
 *   the posting grace, recurring charges, percentage bases and what is skipped.
 * - Loans carried through close of business under accrual-upfront, accrual-periodic and no accounting: each
 *   penalty applied once, on the overdue instalment, booked by the rule's accrual; an earlier repayment
 *   re-allocated; the settings changed through /configurations; a recurring charge after maturity on an
 *   additional instalment that moves neither the term nor the maturity date; undo disbursal.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { BATCH_ROUTES } from '../../../../src/api/fineract/batches.js';
import { BUSINESS_DATE_ROUTES } from '../../../../src/api/fineract/businessdate.js';
import { CHARGE_ROUTES } from '../../../../src/api/fineract/charges.js';
import { CLIENT_ROUTES } from '../../../../src/api/fineract/clients.js';
import { CONFIGURATION_ROUTES } from '../../../../src/api/fineract/configurations.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../../src/api/fineract/loans.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { installmentHolding, nextOccurrence, overduePenalties, type OverdueCharge, type PenaltySettings } from '../../../../src/capabilities/lending/contract.js';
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
const TENANT = 'pen';
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const iso = (d: number[]) => `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;

describe('capabilities/lending overdue penalties (P4)', function () {
  describe('the planner', function () {
    const NGN = (v: string) => Money.of(v, 'NGN');
    const inst = (number: number, dueDate: string, principalDue: string, interestDue = '0', paid = '0', additional = false) => ({
      number,
      fromDate: addDays(dueDate, -30),
      dueDate,
      components: { PRINCIPAL: NGN(principalDue), INTEREST: NGN(interestDue), FEE: NGN('0'), PENALTY: NGN('0') },
      paid: { PRINCIPAL: NGN(paid) },
      ...(additional ? { additional: true } : {})
    });
    const flat: OverdueCharge = { id: 7, calculationType: 1, amount: '1000' };
    const fineract: PenaltySettings = { waitDays: 2, postingGraceDays: 0, backdate: true };
    const plan = (o: { installments: ReturnType<typeof inst>[]; cobDate: string; charge?: OverdueCharge; settings?: Partial<PenaltySettings>; applied?: string[] }) =>
      overduePenalties({
        installments: o.installments,
        cobDate: o.cobDate,
        charge: o.charge ?? flat,
        settings: { ...fineract, ...o.settings },
        applied: new Set(o.applied ?? []),
        currency: 'NGN',
        digits: 2,
        rounding: 'HALF_EVEN'
      }).map((p) => [p.installment, p.occurrence, p.chargeDate, p.amount.toApiNumber()]);
    const schedule = [inst(1, '2027-02-01', '1000', '100'), inst(2, '2027-03-01', '1000', '100'), inst(3, '2027-04-01', '1000', '100')];

    it('waits penalty-wait-period days past the due date, and dates the penalty on the due date', function () {
      expect(plan({ installments: schedule, cobDate: '2027-02-02' })).to.deep.equal([]);
      expect(plan({ installments: schedule, cobDate: '2027-02-03' })).to.deep.equal([[1, 1, '2027-02-01', 1000]]);
      expect(plan({ installments: schedule, cobDate: '2027-02-01', settings: { waitDays: 0 } })).to.deep.equal([[1, 1, '2027-02-01', 1000]]);
    });

    it('catches up missed instalments only with backdate-penalties-enabled', function () {
      expect(plan({ installments: schedule, cobDate: '2027-03-10' })).to.deep.equal([
        [1, 1, '2027-02-01', 1000],
        [2, 1, '2027-03-01', 1000]
      ]);
      expect(plan({ installments: schedule, cobDate: '2027-03-10', settings: { backdate: false } })).to.deep.equal([]);
      expect(plan({ installments: schedule, cobDate: '2027-03-03', settings: { backdate: false } })).to.deep.equal([[2, 1, '2027-03-01', 1000]]);
    });

    it('skips what was applied, settled instalments and additional instalments', function () {
      expect(plan({ installments: schedule, cobDate: '2027-03-10', applied: ['1:1'] })).to.deep.equal([[2, 1, '2027-03-01', 1000]]);
      const paid = [inst(1, '2027-02-01', '1000', '0', '1000'), inst(2, '2027-03-01', '1000'), inst(9, '2027-03-05', '0', '0', '0', true)];
      expect(plan({ installments: paid, cobDate: '2027-04-10' })).to.deep.equal([[2, 1, '2027-03-01', 1000]]);
    });

    it('moves the date by grace-on-penalty-posting (start − max(1, wait + 1 − grace))', function () {
      expect(plan({ installments: schedule, cobDate: '2027-02-03', settings: { postingGraceDays: 1 } })).to.deep.equal([[1, 1, '2027-02-02', 1000]]);
      expect(plan({ installments: schedule, cobDate: '2027-02-03', settings: { postingGraceDays: 5 } })).to.deep.equal([[1, 1, '2027-02-03', 1000]]);
    });

    it('adds an occurrence per interval of a recurring charge, the month end clamped', function () {
      const monthly: OverdueCharge = { ...flat, amount: '500', feeFrequency: 2, feeInterval: 1 };
      const one = [inst(1, '2027-01-31', '1000')];
      expect(plan({ installments: one, cobDate: '2027-04-05', charge: monthly })).to.deep.equal([
        [1, 1, '2027-01-31', 500],
        [1, 2, '2027-02-28', 500],
        [1, 3, '2027-03-31', 500]
      ]);
      expect(plan({ installments: one, cobDate: '2027-04-05', charge: monthly, applied: ['1:1', '1:2'] })).to.deep.equal([[1, 3, '2027-03-31', 500]]);
      expect([nextOccurrence('2027-01-31', 2, 1), nextOccurrence('2028-02-29', 3, 1), nextOccurrence('2027-01-31', 1, 2), nextOccurrence('2027-01-31', 0, 3)]).to.deep.equal([
        '2027-02-28',
        '2029-02-28',
        '2027-02-14',
        '2027-02-03'
      ]);
    });

    it('takes a percentage of what the instalment still owes, within the caps', function () {
      const part = [inst(1, '2027-02-01', '1000', '200', '400')];
      const pct = (calculationType: 2 | 3 | 4, extra: Partial<OverdueCharge> = {}) =>
        plan({ installments: part, cobDate: '2027-02-03', charge: { id: 7, calculationType, amount: '10', ...extra } })[0]?.[3];
      // 600 principal and 200 interest still owed.
      expect([pct(2), pct(3), pct(4)]).to.deep.equal([60, 80, 20]);
      expect(pct(2, { minCap: '75' })).to.equal(75);
      expect(pct(3, { maxCap: '50' })).to.equal(50);
    });

    it('finds the instalment whose period holds a date', function () {
      expect(installmentHolding(schedule, '2027-01-02')).to.equal(1);
      expect(installmentHolding(schedule, '2027-02-01')).to.equal(1);
      expect(installmentHolding(schedule, '2027-02-02')).to.equal(2);
      expect(installmentHolding(schedule, '2027-04-02')).to.equal(undefined);
    });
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
            { path: '/charges', routes: CHARGE_ROUTES },
            { path: '/clients', routes: CLIENT_ROUTES },
            { path: '/configurations', routes: CONFIGURATION_ROUTES },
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
    const travelTo = async (date: string) => {
      await as('UPDATE_BUSINESS_DATE,PLATFORM_ADMIN', 'PLATFORM').post('/businessdate', { type: 'BUSINESS_DATE', date, ...dated }).expect(200);
      const result = await scheduler.catchUp(TENANT);
      expect(result.stopped ?? 'CAUGHT_UP', JSON.stringify(result)).to.not.equal('FAILED');
    };
    const lending = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('lending', fn));
    const kernel = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('kernel', fn));
    const roles = (loanId: number) =>
      kernel(async (tx) => {
        const rows = await tx.query<{ role: string; net: string }>('SELECT role, sum(debit - credit)::text AS net FROM journal_line WHERE loan_id = $1 GROUP BY role', [loanId]);
        return Object.fromEntries(rows.map((r) => [r.role, Number(r.net)])) as Record<string, number>;
      });
    const trialBalance = () => kernel(async (tx) => Number((await tx.query<{ t: string }>('SELECT coalesce(sum(debit - credit), 0)::text AS t FROM journal_line'))[0]!.t));
    const penalties = (loanId: number) =>
      lending((tx) =>
        tx.query<{ installment: number; occurrence: number; charge_date: string; applied_to: number; amount: string; cob_date: string; active: boolean }>(
          `SELECT installment_number AS installment, occurrence, to_char(charge_date, 'YYYY-MM-DD') AS charge_date, applied_to_installment AS applied_to,
                  amount::numeric(19,2)::text AS amount, to_char(cob_date, 'YYYY-MM-DD') AS cob_date, active
             FROM loan_overdue_charge WHERE loan_id = $1 ORDER BY id`,
          [loanId]
        )
      );
    const accruals = (loanId: number) =>
      lending((tx) =>
        tx.query<{ date: string; penalty: string; reversed: boolean }>(
          "SELECT to_char(transaction_date, 'YYYY-MM-DD') AS date, penalty_portion::numeric(19,2)::text AS penalty, reversed FROM loan_transaction WHERE loan_id = $1 AND type = 10 ORDER BY id",
          [loanId]
        )
      );
    const periods = async (loanId: number) =>
      ((await admin.get(`/loans/${loanId}?associations=repaymentSchedule`).expect(200)).body.repaymentSchedule.periods as Array<{
        period?: number;
        dueDate: number[];
        penaltyChargesDue: number;
      }>).filter((p) => p.period);

    let today: string;
    let clientId: number;
    const loans: Record<'upfront' | 'periodic' | 'none' | 'recurring', number> = { upfront: 0, periodic: 0, none: 0, recurring: 0 };
    let due: string[];

    const mappings = {
      fundSourceAccountId: 5, loanPortfolioAccountId: 9, interestOnLoanAccountId: 30, incomeFromFeeAccountId: 32, incomeFromPenaltyAccountId: 31, writeOffAccountId: 24,
      overpaymentLiabilityAccountId: 19, transfersInSuspenseAccountId: 8, incomeFromRecoveryAccountId: 33, receivableInterestAccountId: 6, receivableFeeAccountId: 10,
      receivablePenaltyAccountId: 7
    };
    const product = (name: string, shortName: string, accountingRule: number, chargeId: number) => ({
      name, shortName, currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: 90000, numberOfRepayments: 3, repaymentEvery: 1, repaymentFrequencyType: 2,
      interestRatePerPeriod: 5, interestRateFrequencyType: 2, interestType: 1, amortizationType: 1, interestCalculationPeriodType: 1,
      transactionProcessingStrategyCode: 'mifos-standard-strategy', accountingRule, charges: [{ id: chargeId }], ...(accountingRule === 1 ? {} : mappings), locale: 'en'
    });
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

    before(async function () {
      await ensureTestDatabase();
      await dropAppSchemas(getPool());
      await migratePlatform();
      tenantDirectory.invalidate();
      await installCob(profileNamed('bank'));
      await provisionTenant({ key: TENANT, name: 'Penalties' });
      today = (await withTenantTx(TENANT, (tx) => readBusinessDates(tx))).business;
      clientId = (await admin.post('/clients', { firstname: 'Tunde', lastname: 'Bello', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(today, -30), ...dated }).expect(200))
        .body.clientId as number;
      const charge = (body: object) =>
        admin
          .post('/charges', { chargeAppliesTo: 1, currencyCode: 'NGN', chargeTimeType: 9, chargeCalculationType: 1, chargePaymentMode: 0, penalty: true, active: true, locale: 'en', ...body })
          .expect(200)
          .then((r) => r.body.resourceId as number);
      const late = await charge({ name: 'Late payment', amount: 1000 });
      const monthly = await charge({ name: 'Monthly late payment', amount: 500, feeInterval: 1, feeFrequency: 2 });
      const create = (body: object) => admin.post('/loanproducts', body).expect(200).then((r) => r.body.resourceId as number);
      const upfront = await create(product('Upfront advance', 'UPF', 4, late));
      const periodic = await create(product('Periodic advance', 'PRD', 3, late));
      const none = await create(product('Off-book advance', 'OFF', 1, late));
      const recurring = await create(product('Recurring advance', 'REC', 1, monthly));
      loans.upfront = await book(upfront);
      loans.periodic = await book(periodic);
      loans.none = await book(none);
      loans.recurring = await book(recurring);
      due = (await periods(loans.upfront)).map((p) => iso(p.dueDate));
    });

    after(async function () {
      setInlineCob(undefined);
      await dropAppSchemas(getPool());
      await closeSequelize();
      await closePools();
    });

    it('serves the penalty settings with Fineract’s defaults', async function () {
      const list = (await admin.get('/configurations').expect(200)).body.globalConfiguration as Array<{ id: number; name: string; enabled: boolean; value?: number }>;
      const byId = new Map(list.map((c) => [c.id, c]));
      expect(byId.get(4)).to.deep.include({ name: 'penalty-wait-period', enabled: true, value: 2 });
      expect(byId.get(5)).to.deep.include({ name: 'grace-on-penalty-posting', enabled: true, value: 0 });
      expect(byId.get(6)).to.deep.include({ name: 'backdate-penalties-enabled', enabled: true });
    });

    it('applies nothing until the wait period has passed', async function () {
      await travelTo(addDays(due[0]!, 2));
      for (const id of Object.values(loans)) expect(await penalties(id)).to.deep.equal([]);
    });

    it('re-allocates a repayment made before the penalty, penalty first', async function () {
      // Paid on due + 2 while the penalty was not yet there: 4,500 interest and 5,500 principal.
      const repaid = (await admin
        .post(`/loans/${loans.upfront}/transactions?command=repayment`, { transactionDate: addDays(due[0]!, 2), transactionAmount: 10000, paymentTypeId: 1, ...dated })
        .expect(200)).body.resourceId as number;
      let t = (await admin.get(`/loans/${loans.upfront}/transactions/${repaid}`).expect(200)).body;
      expect([t.penaltyChargesPortion, t.interestPortion, t.principalPortion]).to.deep.equal([0, 4500, 5500]);

      await travelTo(addDays(due[0]!, 3));
      t = (await admin.get(`/loans/${loans.upfront}/transactions/${repaid}`).expect(200)).body;
      expect([t.penaltyChargesPortion, t.interestPortion, t.principalPortion]).to.deep.equal([1000, 4500, 4500]);
      expect(await trialBalance()).to.equal(0);
    });

    it('applies the penalty once, on the overdue instalment, booked by each accounting rule', async function () {
      const cobDate = addDays(due[0]!, 2);
      for (const id of [loans.upfront, loans.periodic, loans.none]) {
        expect(await penalties(id)).to.deep.equal([{ installment: 1, occurrence: 1, charge_date: due[0], applied_to: 1, amount: '1000.00', cob_date: cobDate, active: true }]);
        const [first] = await periods(id);
        expect(first!.penaltyChargesDue).to.equal(1000);
      }
      const summary = (await admin.get(`/loans/${loans.periodic}`).expect(200)).body.summary;
      expect(summary).to.include({ penaltyChargesCharged: 1000, penaltyChargesOutstanding: 1000 });

      // Accrual-upfront: one accrual dated the COB date posts the income at once.
      expect((await accruals(loans.upfront)).filter((a) => Number(a.penalty) > 0)).to.deep.equal([{ date: cobDate, penalty: '1000.00', reversed: false }]);
      // Accrual-periodic: the day's accrual carries it.
      const periodic = (await accruals(loans.periodic)).filter((a) => Number(a.penalty) > 0);
      expect(periodic.map((a) => [a.date, a.penalty])).to.deep.equal([[cobDate, '1000.00']]);
      for (const id of [loans.upfront, loans.periodic]) {
        const net = await roles(id);
        expect(net.PENALTIES_RECEIVABLE ?? 0, JSON.stringify(net)).to.equal(id === loans.upfront ? 0 : 1000);
        expect(net.INCOME_FROM_PENALTIES).to.equal(-1000);
      }
      // No accounting: the loan owes it, nothing is journalled.
      expect(await roles(loans.none)).to.deep.equal({});
      expect(await trialBalance()).to.equal(0);

      // Later runs apply it no more.
      await travelTo(addDays(due[0]!, 6));
      for (const id of [loans.upfront, loans.periodic, loans.none]) expect(await penalties(id)).to.have.length(1);
      const events = await withTenantTx(TENANT, (tx) =>
        tx.query<{ n: string }>("SELECT count(*)::text AS n FROM outbox_event WHERE type = 'loan.overdue_charge_applied' AND aggregate_id = $1", [loans.periodic])
      );
      expect(events[0]!.n).to.equal('1');
    });

    it('follows penalty-wait-period from /configurations', async function () {
      await admin.put('/configurations/4', { value: 5 }).expect(200);
      await travelTo(addDays(due[1]!, 5));
      expect((await penalties(loans.none)).map((p) => p.installment)).to.deep.equal([1]);
      await travelTo(addDays(due[1]!, 6));
      expect((await penalties(loans.none)).map((p) => [p.installment, p.charge_date, p.cob_date])).to.deep.equal([
        [1, due[0], addDays(due[0]!, 2)],
        [2, due[1], addDays(due[1]!, 5)]
      ]);
      await admin.put('/configurations/4', { value: 2 }).expect(200);
      expect(await trialBalance()).to.equal(0);
    });

    it('deactivates the penalties when the disbursement is undone', async function () {
      await admin.post(`/loans/${loans.none}?command=undodisbursal`, {}).expect(200);
      expect((await penalties(loans.none)).every((p) => !p.active)).to.equal(true);
      expect((await accruals(loans.none)).every((a) => a.reversed)).to.equal(true);
      expect(await trialBalance()).to.equal(0);
    });

    it('carries recurring penalties past maturity on an additional instalment, the maturity date unchanged', async function () {
      await travelTo(addDays(due[2]!, 40));
      const applied = await penalties(loans.recurring);
      // Monthly from each due date while unpaid: instalment 1 four times, 2 three times, 3 twice.
      expect(applied.filter((p) => p.installment === 1)).to.have.length(4);
      expect(applied.filter((p) => p.installment === 2)).to.have.length(3);
      expect(applied.filter((p) => p.installment === 3)).to.have.length(2);
      const after = applied.filter((p) => p.charge_date > due[2]!);
      expect(after.length).to.be.greaterThan(0);
      expect(after.every((p) => p.applied_to === 4)).to.equal(true);

      const schedule = await periods(loans.recurring);
      expect(schedule).to.have.length(4);
      const extra = schedule[3]!;
      expect(iso(extra.dueDate)).to.equal(after.map((p) => p.charge_date).sort().at(-1));
      expect(extra.penaltyChargesDue).to.equal(after.length * 500);
      expect(schedule.reduce((s, p) => s + p.penaltyChargesDue, 0)).to.equal(9 * 500);

      const l = (await admin.get(`/loans/${loans.recurring}`).expect(200)).body;
      expect(iso(l.timeline.expectedMaturityDate)).to.equal(due[2]);
      expect(l.summary.penaltyChargesOutstanding).to.equal(4500);
      expect(await trialBalance()).to.equal(0);
    });
  });
});
