/**
 * The LoanEngine (roadmap "Lending | LoanEngine"): loans as a product engine on the account kernel.
 *
 * Pure parts first (status machine, allocation, accrual, postings by accounting rule), then loans run end
 * to end through the kernel's `applyEvent` and the posting engine under the tenant's real roles: book,
 * repay, overpay, refund, accrue, undo, write off, with the statement equal to the ledger and the trial
 * balance at zero throughout.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import fc from 'fast-check';
import request from 'supertest';
import { CHARGE_ROUTES } from '../../../../src/api/fineract/charges.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import {
  accruedToDate,
  allocateRepayment,
  ALLOCATION_STRATEGY_CODES,
  disbursementEvent,
  loanEngine,
  loanPostings,
  LOAN_STATUS,
  LoanEventError,
  refundEvent,
  repaymentEvent,
  statusMoveAfter,
  transitionEvent,
  undoDisbursalEvent,
  waiveInterestEvent,
  writeOffEvent,
  type LoanAccount,
  type LoanTerms
} from '../../../../src/capabilities/lending/contract.js';
import {
  accountBalances,
  applyEvent,
  EngineRegistry,
  findAccount,
  openAccount,
  productEngines,
  reconcileAccount,
  statusHistory,
  type AccountContext,
  type AccountEvent,
  type AccountRef,
  type Allocation,
  type Installment
} from '../../../../src/kernel/account/contract.js';
import { addDays, readBusinessDate } from '../../../../src/platform/business-date/index.js';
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
const TENANT = 'alpha';
type CodedError = { code?: string; message: string };

const ngn = (amount: string | number) => Money.of(String(amount), 'NGN');

const scheduleTerms = (overrides: Partial<LoanTerms['schedule']> = {}): LoanTerms['schedule'] => ({
  currency: { code: 'NGN', digits: 2, inMultiplesOf: 0 },
  rounding: 'HALF_EVEN',
  principal: '100000',
  expectedDisbursementDate: '2026-01-15',
  numberOfRepayments: 3,
  repaymentEvery: 1,
  repaymentFrequency: 'MONTHS',
  loanTermFrequency: 3,
  interestRatePerPeriod: '5',
  interestRatePer: 'MONTH',
  interestMethod: 'FLAT',
  amortization: 'EQUAL_INSTALLMENTS',
  interestCalculationPeriod: 'SAME_AS_REPAYMENT_PERIOD',
  allowPartialPeriodInterest: false,
  daysInYear: 'ACTUAL',
  daysInMonth: 'ACTUAL',
  grace: { principalPayment: 0, interestPayment: 0, interestCharged: 0 },
  ...overrides
});

const SERVICE_FEE = { chargeId: 1, time: 'DISBURSEMENT', calculation: 'FLAT', amount: '500', penalty: false } as const;

const termsFor = (accountingRule: LoanTerms['accountingRule'], overrides: Partial<LoanTerms> = {}): LoanTerms => ({
  schedule: scheduleTerms(),
  charges: [SERVICE_FEE],
  accountingRule,
  strategy: 'mifos-standard-strategy',
  ...overrides
});

/** A loan account as the kernel would hand it over, for the pure tests. */
const fakeAccount = (terms: LoanTerms, status: number = LOAN_STATUS.ACTIVE): LoanAccount => ({
  ref: { space: 'LOAN', id: 42 },
  kind: 'LOAN',
  accountNo: '000000042',
  clientId: 1,
  officeId: 1,
  productId: 1,
  currency: 'NGN',
  status,
  statusDate: '2026-01-15',
  submittedOn: '2026-01-15',
  terms,
  version: 1
});

const installment = (number: number, fromDate: string, dueDate: string, due: Record<string, string>, paid: Record<string, string> = {}): Installment => ({
  number,
  fromDate,
  dueDate,
  components: Object.fromEntries(Object.entries(due).map(([k, v]) => [k, ngn(v)])),
  paid: Object.fromEntries(Object.entries(paid).map(([k, v]) => [k, ngn(v)]))
});

const asStrings = (parts: Readonly<Record<string, Money>>) => Object.fromEntries(Object.entries(parts).map(([k, m]) => [k, m.toDb()]));
const balancesOf = (values: Record<string, string>) => new Map(Object.entries(values).map(([k, v]) => [k, ngn(v)]));

/** Adds an allocation to installments' paid amounts, as the lifecycle will store it. */
function pay(installments: readonly Installment[], allocation: Allocation): Installment[] {
  return installments.map((i) => {
    const share = allocation.installments?.find((a) => a.number === i.number);
    if (!share) return i;
    const paid: Record<string, Money> = { ...(i.paid ?? {}) };
    for (const [c, m] of Object.entries(share.parts)) paid[c] = (paid[c] ?? Money.zero('NGN')).plus(m);
    return { ...i, paid };
  });
}

describe('capabilities/lending LoanEngine (P3)', function () {
  this.timeout(120000);

  describe('the engine declaration', function () {
    it('registers for LOAN accounts with Fineract status codes', function () {
      expect(productEngines.get('LOAN')).to.equal(loanEngine);
      expect(() => new EngineRegistry().register(loanEngine)).to.not.throw();
      const { initial, transitions } = loanEngine.statusTransitions;
      expect(initial).to.equal(100);
      expect(transitions.approve).to.include({ to: 200 });
      expect(transitions.disburse).to.include({ to: 300, activates: true });
      expect(transitions.undoDisbursal).to.include({ to: 200, undoesActivation: true });
      expect(transitions.reject).to.include({ to: 500, closes: true });
      expect(transitions.withdraw).to.include({ to: 400, closes: true });
      expect(transitions.close).to.include({ to: 600, closes: true });
      expect(transitions.overpay).to.include({ to: 700 });
      expect(transitions.writeOff).to.include({ to: 601, closes: true });
      expect(transitions.reopen!.from).to.deep.equal([600, 700]);
      expect(loanEngine.statement).to.deep.equal({ roles: ['LOAN_PORTFOLIO'], normal: 'DEBIT', components: ['PRINCIPAL'] });
      expect(loanEngine.openingComponents(termsFor('CASH')).map((c) => c.name)).to.deep.equal(['PRINCIPAL', 'INTEREST', 'FEE', 'PENALTY', 'OVERPAYMENT']);
    });

    it('validates the strategy, the accounting rule and the schedule terms', function () {
      expect(() => loanEngine.validateTerms(termsFor('CASH'))).to.not.throw();
      expect(() => loanEngine.validateTerms(termsFor('CASH', { strategy: 'no-such' as LoanTerms['strategy'] }))).to.throw(/allocation strategy/);
      expect(() => loanEngine.validateTerms(termsFor('BOOK' as LoanTerms['accountingRule']))).to.throw(/accounting rule/);
      expect(() => loanEngine.validateTerms(termsFor('CASH', { schedule: scheduleTerms({ principal: '0' }) }))).to.throw();
    });

    it('schedules from a start date through the schedule engine', function () {
      const installments = loanEngine.schedule!({ account: fakeAccount(termsFor('CASH')), balances: new Map(), startDate: '2026-02-01' });
      expect(installments.map((i) => [i.fromDate, i.dueDate])).to.deep.equal([
        ['2026-02-01', '2026-03-01'],
        ['2026-03-01', '2026-04-01'],
        ['2026-04-01', '2026-05-01']
      ]);
      expect(Money.sum(installments.map((i) => i.components.PRINCIPAL!), 'NGN').toDb()).to.equal('100000.000000');
      expect(installments.every((i) => i.components.INTEREST!.toDb() === '5000.000000')).to.equal(true);
    });
  });

  describe('allocation', function () {
    const two = [
      installment(1, '2026-01-15', '2026-02-15', { PRINCIPAL: '1000', INTEREST: '100', FEE: '10', PENALTY: '5' }),
      installment(2, '2026-02-15', '2026-03-15', { PRINCIPAL: '1000', INTEREST: '100', FEE: '10', PENALTY: '0' })
    ];

    it('pays penalties, fees, interest, then principal, installment by installment (mifos-standard)', function () {
      const a = allocateRepayment('mifos-standard-strategy', two, ngn('1200'));
      expect(asStrings(a.parts)).to.deep.equal({
        PRINCIPAL: '1000.000000',
        INTEREST: '175.000000',
        FEE: '20.000000',
        PENALTY: '5.000000',
        OVERPAYMENT: '0.000000'
      });
      expect(a.installments!.map((i) => [i.number, asStrings(i.parts)])).to.deep.equal([
        [1, { PENALTY: '5.000000', FEE: '10.000000', INTEREST: '100.000000', PRINCIPAL: '1000.000000' }],
        [2, { FEE: '10.000000', INTEREST: '75.000000' }]
      ]);
    });

    it('follows the other strategies’ orders', function () {
      expect(asStrings(allocateRepayment('principal-interest-penalties-fees-order-strategy', two, ngn('1050')).parts)).to.include({ PRINCIPAL: '1000.000000', INTEREST: '50.000000', FEE: '0.000000' });
      expect(asStrings(allocateRepayment('interest-principal-penalties-fees-order-strategy', two, ngn('1050')).parts)).to.include({ INTEREST: '100.000000', PRINCIPAL: '950.000000' });
    });

    it('skips what is paid already and holds the excess as overpayment', function () {
      const paid = [two[0]!, installment(2, '2026-02-15', '2026-03-15', { PRINCIPAL: '1000', INTEREST: '100', FEE: '10' }, { FEE: '10', INTEREST: '100' })];
      const a = allocateRepayment('mifos-standard-strategy', paid, ngn('3000'));
      expect(asStrings(a.parts)).to.deep.equal({ PRINCIPAL: '2000.000000', INTEREST: '100.000000', FEE: '10.000000', PENALTY: '5.000000', OVERPAYMENT: '885.000000' });
    });

    it('refuses zero, negative and sub-kobo amounts', function () {
      expect(() => allocateRepayment('mifos-standard-strategy', two, ngn('0'))).to.throw(RangeError);
      expect(() => allocateRepayment('mifos-standard-strategy', two, ngn('-1'))).to.throw(RangeError);
      expect(() => allocateRepayment('mifos-standard-strategy', two, ngn('1.005'))).to.throw(RangeError);
    });

    it('allocates exactly the amount, never more than is owed per component, oldest installment first', function () {
      const kobo = (max: number) => fc.integer({ min: 0, max: max * 100 }).map((n) => (n / 100).toFixed(2));
      const arbInstallment = fc.record({ PRINCIPAL: kobo(5000), INTEREST: kobo(500), FEE: kobo(50), PENALTY: kobo(20) });
      fc.assert(
        fc.property(
          fc.array(arbInstallment, { minLength: 1, maxLength: 8 }),
          fc.integer({ min: 1, max: 6_000_000 }),
          fc.constantFrom(...ALLOCATION_STRATEGY_CODES),
          (dues, kobos, strategy) => {
            const list = dues.map((d, n) => installment(n + 1, `2026-${String(n + 1).padStart(2, '0')}-01`, `2026-${String(n + 2).padStart(2, '0')}-01`, d));
            const amount = ngn((kobos / 100).toFixed(2));
            const a = allocateRepayment(strategy, list, amount);
            expect(Money.sum(Object.values(a.parts), 'NGN').equals(amount)).to.equal(true);
            for (const c of ['PRINCIPAL', 'INTEREST', 'FEE', 'PENALTY'] as const) {
              const owed = Money.sum(list.map((i) => i.components[c]!), 'NGN');
              expect(a.parts[c].isLessThanOrEqualTo(owed)).to.equal(true);
            }
            if (!a.parts.OVERPAYMENT.isZero()) {
              const owedAll = Money.sum(list.flatMap((i) => Object.values(i.components)), 'NGN');
              expect(amount.minus(a.parts.OVERPAYMENT).equals(owedAll)).to.equal(true);
            }
            const touched = a.installments!.map((i) => i.number);
            expect(touched).to.deep.equal([...touched].sort((x, y) => x - y));
          }
        )
      );
    });
  });

  describe('accrual', function () {
    const schedule = [
      installment(1, '2026-01-01', '2026-01-31', { INTEREST: '300', FEE: '10' }),
      installment(2, '2026-01-31', '2026-03-02', { INTEREST: '300', FEE: '10', PENALTY: '7' })
    ];

    it('accrues interest pro rata and fees and penalties when due', function () {
      expect(asStrings(accruedToDate(schedule, '2026-01-01', 'NGN', 'HALF_EVEN'))).to.deep.equal({ INTEREST: '0.000000', FEE: '0.000000', PENALTY: '0.000000' });
      expect(asStrings(accruedToDate(schedule, '2026-01-11', 'NGN', 'HALF_EVEN'))).to.deep.equal({ INTEREST: '100.000000', FEE: '0.000000', PENALTY: '0.000000' });
      expect(asStrings(accruedToDate(schedule, '2026-01-31', 'NGN', 'HALF_EVEN'))).to.deep.equal({ INTEREST: '300.000000', FEE: '10.000000', PENALTY: '0.000000' });
      expect(asStrings(accruedToDate(schedule, '2026-12-31', 'NGN', 'HALF_EVEN'))).to.deep.equal({ INTEREST: '600.000000', FEE: '20.000000', PENALTY: '7.000000' });
    });

    it('accrues day by day to exactly the scheduled amounts', function () {
      fc.assert(
        fc.property(fc.array(fc.tuple(fc.integer({ min: 1, max: 62 }), fc.integer({ min: 0, max: 10_000_000 })), { minLength: 1, maxLength: 6 }), (periods) => {
          let from = '2026-01-01';
          const list = periods.map(([days, kobo], n) => {
            const due = addDays(from, days);
            const i = installment(n + 1, from, due, { INTEREST: (kobo / 100).toFixed(2) });
            from = due;
            return i;
          });
          let posted = Money.zero('NGN');
          for (let day = '2026-01-01'; day < from; day = addDays(day, 1)) {
            const event = loanEngine.accrue({ account: fakeAccount(termsFor('ACCRUAL_PERIODIC')), balances: new Map(), installments: list, from: day, to: addDays(day, 1) }).event;
            if (!event) continue;
            const amount = ngn((event.data as Record<string, string>).INTEREST!);
            expect(amount.isRoundedToCurrency()).to.equal(true);
            posted = posted.plus(amount);
          }
          expect(posted.equals(Money.sum(list.map((i) => i.components.INTEREST!), 'NGN'))).to.equal(true);
        }),
        { numRuns: 40 }
      );
    });

    it('accrues only under ACCRUAL_PERIODIC', function () {
      for (const rule of ['NONE', 'CASH', 'ACCRUAL_UPFRONT'] as const) {
        expect(loanEngine.accrue({ account: fakeAccount(termsFor(rule)), balances: new Map(), installments: schedule, from: '2026-01-01', to: '2026-12-31' })).to.deep.equal({});
      }
    });
  });

  describe('postings by accounting rule', function () {
    const disbursed = (rule: LoanTerms['accountingRule']) => {
      const account = fakeAccount(termsFor(rule), LOAN_STATUS.APPROVED);
      return loanPostings(account, disbursementEvent(account, { date: '2026-01-15', source: { type: 'LOAN_TRANSACTION', id: 1 } }).event).map(
        (p) => `${p.event}: ${p.parts.map((x) => `${x.part} ${x.amount.toDb()}${x.chargeId ? ` #${x.chargeId}` : ''}`).join(', ')}`
      );
    };

    it('books disbursement, fees and upfront accrual', function () {
      expect(disbursed('ACCRUAL_UPFRONT')).to.deep.equal([
        'DISBURSEMENT: PRINCIPAL 100000.000000',
        'FEE_AT_DISBURSEMENT: FEE 500.000000 #1',
        'ACCRUAL: INTEREST 15000.000000'
      ]);
      expect(disbursed('ACCRUAL_PERIODIC')).to.deep.equal(['DISBURSEMENT: PRINCIPAL 100000.000000', 'ACCRUAL: FEE 500.000000 #1', 'FEE_AT_DISBURSEMENT: FEE 500.000000 #1']);
      expect(disbursed('CASH')).to.deep.equal(['DISBURSEMENT: PRINCIPAL 100000.000000', 'FEE_AT_DISBURSEMENT: FEE 500.000000 #1']);
      expect(disbursed('NONE')).to.deep.equal([]);
    });

    it('waives and writes off receivables only on accrual books', function () {
      const balances = balancesOf({ PRINCIPAL: '1000', INTEREST: '200', FEE: '0', PENALTY: '0', OVERPAYMENT: '0' });
      const source = { type: 'LOAN_TRANSACTION', id: 2 };
      for (const rule of ['CASH', 'ACCRUAL_UPFRONT'] as const) {
        const account = fakeAccount(termsFor(rule));
        const waive = loanPostings(account, waiveInterestEvent(account, { balances, amount: ngn('50'), date: '2026-02-01', source }));
        const writeOff = loanPostings(account, writeOffEvent(account, { balances, date: '2026-02-01', source }));
        if (rule === 'CASH') {
          expect(waive).to.deep.equal([]);
          expect(writeOff.map((p) => p.parts.map((x) => x.part))).to.deep.equal([['PRINCIPAL']]);
        } else {
          expect(waive.map((p) => p.event)).to.deep.equal(['WAIVE_INTEREST']);
          expect(writeOff.map((p) => p.parts.map((x) => x.part))).to.deep.equal([['PRINCIPAL', 'INTEREST']]);
        }
      }
    });
  });

  describe('status moves after money events', function () {
    const account = (status: number) => fakeAccount(termsFor('CASH'), status);
    const owing = balancesOf({ PRINCIPAL: '1', INTEREST: '0', FEE: '0', PENALTY: '0', OVERPAYMENT: '0' });
    const settled = balancesOf({ PRINCIPAL: '0', INTEREST: '0', FEE: '0', PENALTY: '0', OVERPAYMENT: '0' });
    const overpaid = balancesOf({ PRINCIPAL: '0', INTEREST: '0', FEE: '0', PENALTY: '0', OVERPAYMENT: '5' });

    it('closes, overpays, settles and reopens as BR-LN-08 says', function () {
      expect(statusMoveAfter(account(300), owing)).to.equal(undefined);
      expect(statusMoveAfter(account(300), settled)).to.equal('close');
      expect(statusMoveAfter(account(300), overpaid)).to.equal('overpay');
      expect(statusMoveAfter(account(700), overpaid)).to.equal(undefined);
      expect(statusMoveAfter(account(700), settled)).to.equal('settleOverpayment');
      expect(statusMoveAfter(account(700), owing)).to.equal('reopen');
      expect(statusMoveAfter(account(600), owing)).to.equal('reopen');
      expect(statusMoveAfter(account(600), settled)).to.equal(undefined);
    });

    it('refuses repayments outside ACTIVE and OVERPAID, and bad waivers and refunds', function () {
      const source = { type: 'LOAN_TRANSACTION', id: 3 };
      const error = (fn: () => unknown) => {
        try {
          fn();
        } catch (e) {
          expect(e).to.be.instanceOf(LoanEventError);
          return (e as LoanEventError).code;
        }
        expect.fail('expected a LoanEventError');
      };
      expect(error(() => repaymentEvent(account(200), { balances: owing, installments: [], amount: ngn('1'), date: '2026-02-01', source }))).to.equal('error.msg.loan.repayment.not.allowed');
      expect(error(() => waiveInterestEvent(account(300), { balances: owing, amount: ngn('1'), date: '2026-02-01', source }))).to.equal('error.msg.loan.waive.interest.amount.exceeds.outstanding');
      expect(error(() => refundEvent(account(700), { balances: overpaid, amount: ngn('6'), date: '2026-02-01', source }))).to.equal('error.msg.loan.refund.amount.exceeds.overpaid');
      expect(error(() => refundEvent(account(300), { balances: overpaid, amount: ngn('1'), date: '2026-02-01', source }))).to.equal('error.msg.loan.refund.not.allowed');
      const approved = fakeAccount(termsFor('CASH'), 200);
      expect(error(() => disbursementEvent(approved, { date: '2026-01-15', principal: ngn('100000.01'), source }))).to.equal('error.msg.loan.disbursal.amount.exceeds.approved');
    });
  });

  describe('through the account kernel and the ledger', function () {
    function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
      const permissions = req.get('X-Test-Permissions');
      if (permissions !== undefined) req.principal = principal({ actorId: 'admin', tenantKey: TENANT, permissions: permissions.split(',') });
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
            { path: '/loanproducts', routes: LOAN_PRODUCT_ROUTES }
          ]
        })
      );
    const admin = (path: string, body: object) =>
      request(app).post(`${API}${path}`).set('X-Test-Permissions', 'ALL_FUNCTIONS').set('Fineract-Platform-TenantId', TENANT).send(body);

    const GL = {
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
      incomeFromRecoveryAccountId: 33
    };
    const product = (overrides: object) => ({
      name: 'Salary advance',
      shortName: 'SAL',
      currencyCode: 'NGN',
      digitsAfterDecimal: 2,
      inMultiplesOf: 0,
      principal: 100000,
      numberOfRepayments: 3,
      repaymentEvery: 1,
      repaymentFrequencyType: 2,
      interestRatePerPeriod: 5,
      interestRateFrequencyType: 2,
      interestType: 1,
      amortizationType: 1,
      interestCalculationPeriodType: 1,
      transactionProcessingStrategyId: 1,
      accountingRule: 4,
      charges: [{ id: 1 }],
      ...GL,
      locale: 'en',
      ...overrides
    });
    const PRODUCT = { ACCRUAL_UPFRONT: 1, CASH: 2, ACCRUAL_PERIODIC: 3 } as const;

    let businessDate: string;
    let bookedOn: string;
    let commandId = 7000;
    let source = 0;
    const ctx = (tx: TxHandle): AccountContext => ({ tx, commandId: ++commandId, businessDate, principal: principal({ tenantKey: TENANT }) });
    const run = <T>(fn: (c: AccountContext) => Promise<T>) => withTenantTx({ tenant: TENANT, assumeRole: true }, (tx) => fn(ctx(tx)));
    const read = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx({ tenant: TENANT, assumeRole: true }, () => withCapability('kernel', fn));
    const owner = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('kernel', fn));
    const nextSource = () => ({ type: 'LOAN_TRANSACTION', id: ++source });
    const apply = (ref: AccountRef, event: AccountEvent) => run((c) => applyEvent<LoanTerms>(c, ref, event));
    const account = (ref: AccountRef) => read((tx) => findAccount<LoanTerms>(tx, ref)).then((a) => a!);
    const balances = (ref: AccountRef) => read((tx) => accountBalances(tx, ref, 'NGN'));
    const failure = async (p: Promise<unknown>): Promise<CodedError> => {
      const err = await p.then(
        () => undefined,
        (e: unknown) => e as CodedError
      );
      expect(err, 'expected a failure').to.not.equal(undefined);
      return err!;
    };
    /** Each role's net debit on the loan's lines. */
    const roles = (ref: AccountRef) =>
      owner(async (tx) => {
        const rows = await tx.query<{ role: string; net: string }>(
          'SELECT role, sum(debit - credit)::numeric(19,2)::text AS net FROM journal_line WHERE loan_id = $1 GROUP BY role ORDER BY role',
          [ref.id]
        );
        return Object.fromEntries(rows.map((r) => [r.role, r.net]));
      });
    const trialBalanceZero = () =>
      owner(async (tx) => {
        const [row] = await tx.query<{ total: string }>('SELECT coalesce(sum(debit - credit), 0)::text AS total FROM journal_line');
        return Number(row!.total) === 0;
      });

    /** Opens, approves and disburses a loan on `bookedOn`; returns its ref and installments. */
    async function book(rule: keyof typeof PRODUCT): Promise<{ ref: AccountRef; installments: Installment[] }> {
      const terms = termsFor(rule, { schedule: scheduleTerms({ expectedDisbursementDate: bookedOn }) });
      const opened = await run((c) => openAccount(c, { kind: 'LOAN', clientId: 1, officeId: 1, productId: PRODUCT[rule], currency: 'NGN', terms, submittedOn: bookedOn }));
      await apply(opened.ref, transitionEvent('APPROVE', { date: bookedOn, source: nextSource() }));
      const approved = await account(opened.ref);
      const { event, installments } = disbursementEvent(approved, { date: bookedOn, source: nextSource() });
      await apply(opened.ref, event);
      return { ref: opened.ref, installments };
    }

    async function repay(ref: AccountRef, installments: Installment[], amount: string): Promise<Installment[]> {
      const before = await account(ref);
      const { event, allocation } = repaymentEvent(before, { balances: await balances(ref), installments, amount: ngn(amount), date: businessDate, source: nextSource() });
      await apply(ref, event);
      return pay(installments, allocation);
    }

    const owed = async (ref: AccountRef) => {
      const b = await balances(ref);
      return Money.sum(['PRINCIPAL', 'INTEREST', 'FEE', 'PENALTY'].map((c) => b.get(c)!), 'NGN').toDb();
    };

    before(async function () {
      await ensureTestDatabase();
      await dropAppSchemas(getPool());
      await migratePlatform();
      tenantDirectory.invalidate();
      await provisionTenant({ key: TENANT, name: 'Alpha' });
      businessDate = await withTenantTx(TENANT, (tx) => readBusinessDate(tx));
      bookedOn = addDays(businessDate, -100);
      await owner(async (tx) => {
        await tx.execute(
          `INSERT INTO client (account_no, office_id, status, firstname, lastname, submitted_on, activation_date) VALUES ('000000001', 1, 300, 'Ada', 'Okafor', $1, $1)`,
          [bookedOn]
        );
      });
      await admin('/charges', { name: 'Service fee', chargeAppliesTo: 1, currencyCode: 'NGN', amount: 500, chargeTimeType: 1, chargeCalculationType: 1, chargePaymentMode: 0, active: true, locale: 'en' }).expect(200);
      await admin('/loanproducts', product({})).expect(200);
      await admin('/loanproducts', product({ name: 'Cash loan', shortName: 'CSH', accountingRule: 2, receivableInterestAccountId: undefined, receivableFeeAccountId: undefined, receivablePenaltyAccountId: undefined })).expect(200);
      await admin('/loanproducts', product({ name: 'Periodic loan', shortName: 'PER', accountingRule: 3 })).expect(200);
    });

    after(async function () {
      await dropAppSchemas(getPool());
      await closeSequelize();
      await closePools();
    });

    it('books a loan: submitted, approved, disbursed with the fee collected and interest accrued upfront', async function () {
      const { ref } = await book('ACCRUAL_UPFRONT');
      const loan = await account(ref);
      expect(loan.status).to.equal(300);
      expect(loan.activatedOn).to.equal(bookedOn);
      expect((await read((tx) => statusHistory(tx, ref))).map((h) => [h.transition, h.toStatus])).to.deep.equal([
        ['submit', 100],
        ['approve', 200],
        ['disburse', 300]
      ]);
      expect(Object.fromEntries([...(await balances(ref))].map(([k, m]) => [k, m.toDb()]))).to.deep.equal({
        PRINCIPAL: '100000.000000',
        INTEREST: '15000.000000',
        FEE: '0.000000',
        PENALTY: '0.000000',
        OVERPAYMENT: '0.000000'
      });
      expect(await roles(ref)).to.deep.equal({
        FUND_SOURCE: '-99500.00',
        INCOME_FROM_FEES: '-500.00',
        INTEREST_ON_LOANS: '-15000.00',
        INTEREST_RECEIVABLE: '15000.00',
        LOAN_PORTFOLIO: '100000.00'
      });
      expect((await read((tx) => reconcileAccount(tx, ref))).matches).to.equal(true);
      expect(await trialBalanceZero()).to.equal(true);
    });

    it('closes the loan when it is repaid, settling the receivables', async function () {
      const { ref, installments } = await book('ACCRUAL_UPFRONT');
      let left = await repay(ref, installments, '40000');
      expect((await account(ref)).status).to.equal(300);
      expect(await owed(ref)).to.equal('75000.000000');
      left = await repay(ref, left, '75000');
      const loan = await account(ref);
      expect(loan.status).to.equal(600);
      expect(loan.closedOn).to.equal(businessDate);
      expect(await roles(ref)).to.include({ LOAN_PORTFOLIO: '0.00', INTEREST_RECEIVABLE: '0.00' });
      expect((await read((tx) => reconcileAccount(tx, ref))).matches).to.equal(true);
      expect(await trialBalanceZero()).to.equal(true);
      expect(left.every((i) => Object.entries(i.components).every(([c, m]) => (i.paid?.[c] ?? Money.zero('NGN')).equals(m)))).to.equal(true);
    });

    it('holds an overpayment, then closes when it is refunded', async function () {
      const { ref, installments } = await book('ACCRUAL_UPFRONT');
      await repay(ref, installments, '115250');
      expect((await account(ref)).status).to.equal(700);
      expect((await balances(ref)).get('OVERPAYMENT')!.toDb()).to.equal('250.000000');
      const overpaid = await account(ref);
      await apply(ref, refundEvent(overpaid, { balances: await balances(ref), amount: ngn('250'), date: businessDate, source: nextSource() }));
      const loan = await account(ref);
      expect(loan.status).to.equal(600);
      expect(await roles(ref)).to.include({ OVERPAYMENT: '0.00', LOAN_PORTFOLIO: '0.00' });
      expect(await trialBalanceZero()).to.equal(true);
    });

    it('accrues periodically through the engine and settles the receivables on repayment', async function () {
      const { ref, installments } = await book('ACCRUAL_PERIODIC');
      expect(await roles(ref)).to.deep.equal({ FEES_RECEIVABLE: '0.00', FUND_SOURCE: '-99500.00', INCOME_FROM_FEES: '-500.00', LOAN_PORTFOLIO: '100000.00' });
      const loan = await account(ref);
      for (let from = bookedOn; from < businessDate; from = addDays(from, 30)) {
        const to = addDays(from, 30) < businessDate ? addDays(from, 30) : businessDate;
        const { event } = loanEngine.accrue({ account: loan, balances: await balances(ref), installments, from, to });
        if (event) await apply(ref, event);
      }
      expect(await roles(ref)).to.include({ INTEREST_RECEIVABLE: '15000.00', INTEREST_ON_LOANS: '-15000.00' });
      await repay(ref, installments, '115000');
      expect((await account(ref)).status).to.equal(600);
      expect(await roles(ref)).to.include({ INTEREST_RECEIVABLE: '0.00', LOAN_PORTFOLIO: '0.00', FEES_RECEIVABLE: '0.00' });
      expect(await trialBalanceZero()).to.equal(true);
    });

    it('books cash loans without receivables', async function () {
      const { ref, installments } = await book('CASH');
      await repay(ref, installments, '115000');
      expect(await roles(ref)).to.deep.equal({ FUND_SOURCE: '15500.00', INCOME_FROM_FEES: '-500.00', INTEREST_ON_LOANS: '-15000.00', LOAN_PORTFOLIO: '0.00' });
      expect(await trialBalanceZero()).to.equal(true);
    });

    it('undoes a disbursal back to approved, owing nothing', async function () {
      const { ref } = await book('CASH');
      const loan = await account(ref);
      await apply(ref, undoDisbursalEvent(loan, { balances: await balances(ref), date: businessDate, source: nextSource() }));
      const undone = await account(ref);
      expect(undone.status).to.equal(200);
      expect(undone.activatedOn).to.equal(undefined);
      expect(await owed(ref)).to.equal('0.000000');
    });

    it('writes a loan off, closing it as 601', async function () {
      const { ref, installments } = await book('ACCRUAL_UPFRONT');
      await repay(ref, installments, '10000');
      const loan = await account(ref);
      await apply(ref, writeOffEvent(loan, { balances: await balances(ref), date: businessDate, source: nextSource() }));
      const written = await account(ref);
      expect(written.status).to.equal(601);
      expect(await owed(ref)).to.equal('0.000000');
      expect(await roles(ref)).to.include({ LOAN_PORTFOLIO: '0.00', INTEREST_RECEIVABLE: '0.00', LOSSES_WRITTEN_OFF: '105000.00' });
      expect(await trialBalanceZero()).to.equal(true);
    });

    it('refuses moves the status machine does not allow, with Fineract-style codes', async function () {
      const { ref } = await book('CASH');
      expect((await failure(apply(ref, transitionEvent('APPROVE', { date: businessDate, source: nextSource() })))).code).to.equal('error.msg.loan.approval.not.allowed');
      expect((await failure(apply(ref, transitionEvent('REJECT', { date: businessDate, source: nextSource() })))).code).to.equal('error.msg.loan.reject.not.allowed');
    });
  });
});
