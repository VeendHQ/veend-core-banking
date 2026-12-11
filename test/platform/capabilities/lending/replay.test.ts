/**
 * Repayment replay (loan-transactions.md FR-TXN-04, BR-TXN-06, BR-TXN-08; processing §2), pure:
 * re-allocation in value-date order, arrival order not mattering, completion dates, and the delta
 * postings a changed allocation makes.
 */

import { expect } from 'chai';
import fc from 'fast-check';
import {
  allocateRepayment,
  ALLOCATION_STRATEGY_CODES,
  loanPostings,
  LOAN_STATUS,
  portionsDelta,
  reallocatedRepaymentEvent,
  repaymentMovements,
  replayRepayments,
  replayTransactions,
  SCHEDULE_COMPONENTS,
  settlementEvent,
  writeOffEvent,
  type LoanAccount,
  type LoanTerms
} from '../../../../src/capabilities/lending/contract.js';
import type { Installment } from '../../../../src/kernel/account/contract.js';
import { Money } from '../../../../src/platform/money/index.js';

const ngn = (amount: string | number) => Money.of(String(amount), 'NGN');
const STRATEGY = 'mifos-standard-strategy' as const;

const installment = (number: number, dueDate: string, due: Record<string, string>, settled: Record<string, string> = {}): Installment => ({
  number,
  fromDate: `2026-0${number}-01`,
  dueDate,
  components: Object.fromEntries(Object.entries(due).map(([k, v]) => [k, ngn(v)])),
  paid: Object.fromEntries(Object.entries(settled).map(([k, v]) => [k, ngn(v)]))
});

/** Three monthly installments of 1,000 principal and 100 interest. */
const SCHEDULE: Installment[] = [
  installment(1, '2026-02-01', { PRINCIPAL: '1000', INTEREST: '100' }),
  installment(2, '2026-03-01', { PRINCIPAL: '1000', INTEREST: '100' }),
  installment(3, '2026-04-01', { PRINCIPAL: '1000', INTEREST: '100' })
];

const strings = (p: Readonly<Record<string, Money>>) => Object.fromEntries(Object.entries(p).map(([k, m]) => [k, m.toDb()]));

const account = (status: number, accountingRule: LoanTerms['accountingRule'] = 'ACCRUAL_UPFRONT'): LoanAccount =>
  ({
    ref: { space: 'LOAN', id: 1 },
    kind: 'LOAN',
    productId: 1,
    officeId: 1,
    clientId: 1,
    currency: 'NGN',
    status,
    terms: { accountingRule, strategy: STRATEGY } as unknown as LoanTerms,
    version: 1
  }) as unknown as LoanAccount;

describe('capabilities/lending repayment replay (P3)', function () {
  it('allocates in value-date order whatever the order of arrival', function () {
    // Y (2026-03-05, 1,100) was booked first; X (2026-02-05, 1,100) arrives later but is dated earlier.
    const replay = replayRepayments(
      STRATEGY,
      SCHEDULE,
      [
        { id: 10, date: '2026-03-05', amount: ngn(1100) },
        { id: 11, date: '2026-02-05', amount: ngn(1100) }
      ],
      'NGN'
    );
    expect(replay.transactions.map((r) => r.id)).to.deep.equal([11, 10]);
    const [x, y] = replay.transactions;
    // X settles installment 1, Y installment 2: as if they had arrived in date order.
    expect(strings(x!.portions)).to.include({ PRINCIPAL: '1000.000000', INTEREST: '100.000000', OVERPAYMENT: '0.000000' });
    expect(strings(y!.portions)).to.include({ PRINCIPAL: '1000.000000', INTEREST: '100.000000' });
    expect(x!.outstandingAfter.toDb()).to.equal('2000.000000');
    expect(y!.outstandingAfter.toDb()).to.equal('1000.000000');
    expect(replay.installments.map((i) => i.completedOn)).to.deep.equal(['2026-02-05', '2026-03-05', null]);
    expect(replay.settledOn).to.equal(undefined);
  });

  it('breaks a tie of value dates by booking sequence (BR-TXN-06)', function () {
    const replay = replayRepayments(
      STRATEGY,
      SCHEDULE,
      [
        { id: 2, date: '2026-02-01', amount: ngn(50) },
        { id: 1, date: '2026-02-01', amount: ngn(150) }
      ],
      'NGN'
    );
    expect(replay.transactions.map((r) => [r.id, strings(r.portions).INTEREST, strings(r.portions).PRINCIPAL])).to.deep.equal([
      [1, '100.000000', '50.000000'],
      [2, '0.000000', '50.000000']
    ]);
  });

  it('dates the settlement on the repayment that cleared the loan, and holds any excess as overpayment', function () {
    const replay = replayRepayments(
      STRATEGY,
      SCHEDULE,
      [
        { id: 1, date: '2026-02-01', amount: ngn(2000) },
        { id: 2, date: '2026-03-10', amount: ngn(1500) }
      ],
      'NGN'
    );
    expect(replay.settledOn).to.equal('2026-03-10');
    expect(strings(replay.transactions[1]!.portions).OVERPAYMENT).to.equal('200.000000');
    expect(replay.installments.map((i) => i.completedOn)).to.deep.equal(['2026-02-01', '2026-03-10', '2026-03-10']);
  });

  it('starts from what write-offs settled, keeping the completion date of an installment they cleared', function () {
    const waived = [installment(1, '2026-02-01', { PRINCIPAL: '0', INTEREST: '100' }, { INTEREST: '100' }), ...SCHEDULE.slice(1)];
    const replay = replayRepayments(STRATEGY, waived, [{ id: 1, date: '2026-02-02', amount: ngn(100) }], 'NGN');
    expect(strings(replay.transactions[0]!.portions)).to.include({ INTEREST: '100.000000', PRINCIPAL: '0.000000' });
    expect(replay.installments[0]).to.not.have.property('completedOn');
    expect(strings(replay.installments[0]!.paid).INTEREST).to.equal('0.000000');
    expect(strings(replay.installments[1]!.paid).INTEREST).to.equal('100.000000');
  });

  it('refuses a repayment listed twice or in another currency', function () {
    expect(() =>
      replayRepayments(
        STRATEGY,
        SCHEDULE,
        [
          { id: 1, date: '2026-02-01', amount: ngn(1) },
          { id: 1, date: '2026-02-02', amount: ngn(1) }
        ],
        'NGN'
      )
    ).to.throw(RangeError, /twice/);
    expect(() => replayRepayments(STRATEGY, SCHEDULE, [{ id: 1, date: '2026-02-01', amount: Money.of('1', 'USD') }], 'NGN')).to.throw(RangeError, /USD/);
  });

  it('matches allocating each repayment in turn, for any strategy and amounts', function () {
    fc.assert(
      fc.property(
        fc.constantFrom(...ALLOCATION_STRATEGY_CODES),
        fc.array(fc.integer({ min: 1, max: 200000 }), { minLength: 1, maxLength: 6 }),
        (strategy, kobo) => {
          const repayments = kobo.map((k, i) => ({ id: i + 1, date: `2026-02-${String(i + 1).padStart(2, '0')}`, amount: ngn((k / 100).toFixed(2)) }));
          const replay = replayRepayments(strategy, SCHEDULE, repayments, 'NGN');
          let state = SCHEDULE.map((i) => ({ ...i, paid: { ...(i.paid ?? {}) } }));
          repayments.forEach((r, n) => {
            const allocation = allocateRepayment(strategy, state, r.amount);
            expect(strings(replay.transactions[n]!.portions)).to.deep.equal(strings(allocation.parts));
            state = state.map((i) => {
              const parts = allocation.installments?.find((p) => p.number === i.number)?.parts ?? {};
              const paid: Record<string, Money> = { ...i.paid };
              for (const [c, m] of Object.entries(parts)) paid[c] = (paid[c] ?? ngn(0)).plus(m);
              return { ...i, paid };
            });
          });
        }
      ),
      { numRuns: 150 }
    );
  });

  it('gives each repayment the same allocation whatever order they arrived in (property)', function () {
    const dated = fc
      .uniqueArray(fc.integer({ min: 1, max: 90 }), { minLength: 1, maxLength: 7 })
      .chain((days) => fc.tuple(fc.constant(days), fc.array(fc.integer({ min: 1, max: 150000 }), { minLength: days.length, maxLength: days.length })))
      .chain(([days, kobo]) => fc.tuple(fc.constant(days), fc.constant(kobo), fc.shuffledSubarray(days.map((_, i) => i), { minLength: days.length })));
    fc.assert(
      fc.property(dated, ([days, kobo, arrival]) => {
        const dateOf = (i: number) => new Date(Date.UTC(2026, 1, 1) + days[i]! * 86400000).toISOString().slice(0, 10);
        const item = (i: number, id: number) => ({ id, date: dateOf(i), amount: ngn((kobo[i]! / 100).toFixed(2)) });
        // Ids are the booking sequence: in value-date order, and in the shuffled arrival order.
        const byDate = days.map((_, i) => i).sort((a, b) => days[a]! - days[b]!);
        const inOrder = replayRepayments(STRATEGY, SCHEDULE, byDate.map((i, n) => item(i, n + 1)), 'NGN');
        const shuffled = replayRepayments(STRATEGY, SCHEDULE, arrival.map((i, n) => item(i, n + 1)), 'NGN');
        const keyed = (r: typeof inOrder, ids: number[]) =>
          r.transactions.map((x) => [ids[x.id - 1], strings(x.portions), x.outstandingAfter.toDb()]).sort((a, b) => Number(a[0]) - Number(b[0]));
        expect(keyed(shuffled, arrival)).to.deep.equal(keyed(inOrder, byDate));
        expect(shuffled.installments).to.deep.equal(inOrder.installments);
        expect(shuffled.settledOn).to.equal(inOrder.settledOn);
      }),
      { numRuns: 200 }
    );
  });

  it('never pays more than is due nor loses money (property)', function () {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 250000 }), { minLength: 1, maxLength: 8 }), (kobo) => {
        const repayments = kobo.map((k, i) => ({ id: i + 1, date: `2026-03-${String((i % 28) + 1).padStart(2, '0')}`, amount: ngn((k / 100).toFixed(2)) }));
        const replay = replayRepayments(STRATEGY, SCHEDULE, repayments, 'NGN');
        for (const r of replay.transactions) {
          const total = Object.values(r.portions).reduce((s, m) => s.plus(m), ngn(0));
          expect(total.toDb()).to.equal(repayments.find((x) => x.id === r.id)!.amount.toDb());
        }
        replay.installments.forEach((i, n) => {
          for (const c of SCHEDULE_COMPONENTS) {
            const due = SCHEDULE[n]!.components[c] ?? ngn(0);
            expect(i.paid[c].isGreaterThan(due)).to.equal(false);
          }
        });
        const outstanding = replay.transactions.map((r) => r.outstandingAfter);
        outstanding.forEach((m, n) => {
          expect(m.isNegative()).to.equal(false);
          if (n > 0) expect(m.isGreaterThan(outstanding[n - 1]!)).to.equal(false);
        });
      }),
      { numRuns: 200 }
    );
  });

  describe('waivers and refunds in the sequence (FR-TXN-06, FR-TXN-07)', function () {
    it('waives interest in due-date order, as of the waiver\'s date', function () {
      const replay = replayTransactions(
        STRATEGY,
        SCHEDULE,
        [
          { id: 1, date: '2026-02-01', amount: ngn(50) },
          { id: 2, date: '2026-02-02', amount: ngn(120), kind: 'WAIVE_INTEREST' }
        ],
        'NGN'
      );
      expect(replay.transactions.map((t) => [t.kind, strings(t.portions).INTEREST])).to.deep.equal([
        ['REPAYMENT', '50.000000'],
        ['WAIVE_INTEREST', '120.000000']
      ]);
      expect(replay.installments.map((i) => strings(i.waived).INTEREST)).to.deep.equal(['50.000000', '70.000000', '0.000000']);
      expect(replay.transactions[1]).to.not.have.property('shortfall');
    });

    it('reports what a waiver or refund can no longer do where the order puts it', function () {
      const waiver = replayTransactions(
        STRATEGY,
        SCHEDULE,
        [
          { id: 2, date: '2026-02-05', amount: ngn(300), kind: 'WAIVE_INTEREST' },
          { id: 3, date: '2026-02-01', amount: ngn(1100) }
        ],
        'NGN'
      );
      // The earlier-dated repayment paid installment 1's interest: 200 is left to waive, not 300.
      expect(waiver.transactions[1]!.shortfall!.toDb()).to.equal('100.000000');
      const refund = replayTransactions(
        STRATEGY,
        SCHEDULE,
        [
          { id: 1, date: '2026-02-01', amount: ngn(10) },
          { id: 2, date: '2026-02-02', amount: ngn(5), kind: 'REFUND' }
        ],
        'NGN'
      );
      expect(refund.transactions[1]!.shortfall!.toDb()).to.equal('5.000000');
    });

    it('refunds from the overpayment held, the loan closed on the refund that emptied it', function () {
      const replay = replayTransactions(
        STRATEGY,
        SCHEDULE,
        [
          { id: 1, date: '2026-02-01', amount: ngn(3400) },
          { id: 2, date: '2026-02-03', amount: ngn(60), kind: 'REFUND' },
          { id: 3, date: '2026-02-04', amount: ngn(40), kind: 'REFUND' }
        ],
        'NGN'
      );
      expect(replay.settledOn).to.equal('2026-02-01');
      expect(replay.closedOn).to.equal('2026-02-04');
      expect(replay.overpaid.toDb()).to.equal('0.000000');
      expect(replay.transactions.map((t) => strings(t.portions).OVERPAYMENT)).to.deep.equal(['100.000000', '60.000000', '40.000000']);
      const partly = replayTransactions(STRATEGY, SCHEDULE, [{ id: 1, date: '2026-02-01', amount: ngn(3400) }, { id: 2, date: '2026-02-03', amount: ngn(60), kind: 'REFUND' }], 'NGN');
      expect(partly).to.not.have.property('closedOn');
      expect(partly.overpaid.toDb()).to.equal('40.000000');
    });

    it('closes once a waiver and repayments clear what was owed; a waiver never settles principal', function () {
      const replay = replayTransactions(
        STRATEGY,
        SCHEDULE,
        [
          { id: 1, date: '2026-02-01', amount: ngn(300), kind: 'WAIVE_INTEREST' },
          { id: 2, date: '2026-02-02', amount: ngn(3000) }
        ],
        'NGN'
      );
      expect(replay.closedOn).to.equal('2026-02-02');
      const waivedLast = replayTransactions(
        STRATEGY,
        [installment(1, '2026-02-01', { PRINCIPAL: '1000', INTEREST: '100' })],
        [
          { id: 1, date: '2026-02-01', amount: ngn(1000), kind: 'REPAYMENT' },
          { id: 2, date: '2026-02-01', amount: ngn(100), kind: 'WAIVE_INTEREST' }
        ],
        'NGN'
      );
      // The repayment paid interest first, so 100 of principal is left and nothing more to waive.
      expect(waivedLast.transactions[1]!.shortfall!.toDb()).to.equal('100.000000');
    });
  });

  describe('delta postings', function () {
    const before = { PRINCIPAL: ngn(0), INTEREST: ngn(100), FEE: ngn(0), PENALTY: ngn(0), OVERPAYMENT: ngn(0) };
    const after = { PRINCIPAL: ngn(100), INTEREST: ngn(0), FEE: ngn(0), PENALTY: ngn(0), OVERPAYMENT: ngn(0) };

    it('works out the difference and the balance movements it makes', function () {
      const delta = portionsDelta(before, after);
      expect(strings(delta)).to.deep.equal({ PRINCIPAL: '100.000000', INTEREST: '-100.000000' });
      expect(strings(repaymentMovements(delta))).to.deep.equal({ PRINCIPAL: '-100.000000', INTEREST: '100.000000' });
      expect(strings(repaymentMovements({ OVERPAYMENT: ngn(5) }))).to.deep.equal({ OVERPAYMENT: '5.000000' });
    });

    it('posts the parts that grew as REPAYMENT and the parts that shrank as REPAYMENT_ADJUSTMENT', function () {
      const event = reallocatedRepaymentEvent({ delta: portionsDelta(before, after), date: '2026-03-05', paymentTypeId: 1, source: { type: 'LOAN_TRANSACTION', id: 7 } });
      expect(event).to.include({ type: 'REPAYMENT_REALLOCATED', valueDate: '2026-03-05', paymentTypeId: 1 });
      expect(event.movements).to.equal(undefined);
      const postings = loanPostings(account(LOAN_STATUS.ACTIVE), event);
      expect(postings.map((p) => [p.event, p.parts.map((x) => [x.part, x.amount.toDb()])])).to.deep.equal([
        ['REPAYMENT', [['PRINCIPAL', '100.000000']]],
        ['REPAYMENT_ADJUSTMENT', [['INTEREST', '100.000000']]]
      ]);
      expect(loanPostings(account(LOAN_STATUS.ACTIVE, 'NONE'), event)).to.deep.equal([]);
    });
  });

  describe('write-off postings (decided 2026-12-11, option (a))', function () {
    const owing = new Map([
      ['PRINCIPAL', ngn(1000)],
      ['INTEREST', ngn(300)],
      ['FEE', ngn(20)],
      ['PENALTY', ngn(0)],
      ['OVERPAYMENT', ngn(0)]
    ]);
    const src = { type: 'LOAN_TRANSACTION', id: 9 };
    const lines = (rule: LoanTerms['accountingRule'], booked?: Record<string, Money>) =>
      loanPostings(account(LOAN_STATUS.ACTIVE, rule), writeOffEvent(account(LOAN_STATUS.ACTIVE, rule), { balances: owing, date: '2026-03-01', source: src, ...(booked ? { booked } : {}) })).map(
        (p) => [p.event, p.parts.map((x) => [x.part, x.amount.toDb()])]
      );

    it('takes everything owed off the balances, but posts as a loss only what was booked', function () {
      const event = writeOffEvent(account(LOAN_STATUS.ACTIVE, 'ACCRUAL_PERIODIC'), { balances: owing, date: '2026-03-01', source: src, booked: { INTEREST: ngn(100), FEE: ngn(20) } });
      expect(strings(event.movements!)).to.deep.equal({ PRINCIPAL: '-1000.000000', INTEREST: '-300.000000', FEE: '-20.000000' });
      expect(lines('ACCRUAL_PERIODIC', { INTEREST: ngn(100), FEE: ngn(20) })).to.deep.equal([
        ['WRITEOFF', [['PRINCIPAL', '1000.000000'], ['INTEREST', '100.000000'], ['FEE', '20.000000']]]
      ]);
      // Nothing booked: principal only. Booked beyond what is owed: capped at what is owed.
      expect(lines('ACCRUAL_PERIODIC', {})).to.deep.equal([['WRITEOFF', [['PRINCIPAL', '1000.000000']]]]);
      expect(lines('ACCRUAL_UPFRONT', { INTEREST: ngn(999), FEE: ngn(20) })).to.deep.equal([
        ['WRITEOFF', [['PRINCIPAL', '1000.000000'], ['INTEREST', '300.000000'], ['FEE', '20.000000']]]
      ]);
      expect(lines('CASH', { INTEREST: ngn(100) })).to.deep.equal([['WRITEOFF', [['PRINCIPAL', '1000.000000']]]]);
    });

    it('refuses a loan that is not active', function () {
      expect(() => writeOffEvent(account(LOAN_STATUS.CLOSED), { balances: owing, date: '2026-03-01', source: src })).to.throw(/active/);
    });
  });

  describe('the status after a replay', function () {
    const balances = (values: Record<string, string>) => new Map(Object.entries(values).map(([k, v]) => [k, ngn(v)]));
    const src = { type: 'LOAN', id: 1 };

    it('closes on the settling repayment, reopens on the business date, and otherwise stays', function () {
      const settled = balances({ PRINCIPAL: '0', INTEREST: '0', FEE: '0', PENALTY: '0', OVERPAYMENT: '0' });
      expect(settlementEvent(account(LOAN_STATUS.ACTIVE), { balances: settled, settledOn: '2026-03-10', date: '2026-04-01', source: src })).to.deep.include({
        transition: 'close',
        valueDate: '2026-03-10'
      });
      const owing = balances({ PRINCIPAL: '10', INTEREST: '0', FEE: '0', PENALTY: '0', OVERPAYMENT: '0' });
      expect(settlementEvent(account(LOAN_STATUS.CLOSED), { balances: owing, date: '2026-04-01', source: src })).to.deep.include({
        transition: 'reopen',
        valueDate: '2026-04-01'
      });
      expect(settlementEvent(account(LOAN_STATUS.ACTIVE), { balances: owing, date: '2026-04-01', source: src })).to.equal(undefined);
      const over = balances({ PRINCIPAL: '0', INTEREST: '0', FEE: '0', PENALTY: '0', OVERPAYMENT: '5' });
      expect(settlementEvent(account(LOAN_STATUS.ACTIVE), { balances: over, settledOn: '2026-03-10', date: '2026-04-01', source: src })).to.deep.include({
        transition: 'overpay'
      });
      // A refund that empties the overpayment closes on its date; an undone refund restores the overpayment.
      expect(settlementEvent(account(LOAN_STATUS.OVERPAID), { balances: settled, settledOn: '2026-03-10', closedOn: '2026-03-20', date: '2026-04-01', source: src })).to.deep.include({
        transition: 'settleOverpayment',
        valueDate: '2026-03-20'
      });
      expect(settlementEvent(account(LOAN_STATUS.CLOSED), { balances: over, date: '2026-04-01', source: src })).to.deep.include({
        transition: 'reopenOverpaid',
        valueDate: '2026-04-01'
      });
    });
  });
});
