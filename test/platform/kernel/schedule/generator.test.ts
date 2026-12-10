/**
 * Schedule engine (05-modules/loan-schedule-engine.md; P2): flat and declining-balance schedules,
 * grace, charges, rounding to multiples, due dates across month ends and non-working days, and the
 * invariants every schedule keeps. Pure: no database.
 *
 * The expected figures are worked by hand from Fineract 1.9.0's generators, not recorded from a
 * Fineract instance: the golden fixtures (D12) replace them as the parity check.
 */

import { expect } from 'chai';
import fc from 'fast-check';
import {
  parseRecurrence,
  REPAYMENT_RESCHEDULE_TYPES as R,
  type Calendar,
  type RepaymentRescheduleType
} from '../../../../src/kernel/organisation/contract.js';
import {
  generateSchedule,
  ScheduleError,
  type LoanSchedule,
  type ScheduleCharge,
  type ScheduleTerms
} from '../../../../src/kernel/schedule/contract.js';
import { ZERO } from '../../../../src/kernel/schedule/arithmetic.js';
import { adjustToSeedDay, daysBetween, monthsBetween, plusMonths, weeksBetween } from '../../../../src/kernel/schedule/dates.js';

/** ₦100,000 over three months at 5% a month, flat, equal instalments: veend-tenant's salary product. */
const base: ScheduleTerms = {
  currency: { code: 'NGN', digits: 2, inMultiplesOf: 0 },
  rounding: 'HALF_EVEN',
  principal: '100000',
  expectedDisbursementDate: '2024-01-15',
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
  grace: { principalPayment: 0, interestPayment: 0, interestCharged: 0 }
};

const terms = (overrides: Partial<ScheduleTerms>): ScheduleTerms => ({ ...base, ...overrides });

/** Each period as [due date, principal, interest, fee, total, balance]. */
const rows = (s: LoanSchedule) =>
  s.periods.map((p) => [p.dueDate, p.principal.toFixed(), p.interest.toFixed(), p.fee.toFixed(), p.total.toFixed(), p.balanceOutstanding.toFixed()]);

const weekdays = parseRecurrence('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR');
const calendar = (policy: RepaymentRescheduleType): Calendar => ({
  workingDays: { days: weekdays, repaymentRescheduleType: policy, extendTermForDailyRepayments: false, extendTermForRepaymentsOnHolidays: false },
  holidays: []
});

describe('kernel/schedule', function () {
  describe('dates (Java LocalDate semantics)', function () {
    it('clamps month arithmetic to the month end and realigns to a seed day after the 28th', function () {
      expect(plusMonths('2024-01-31', 1)).to.equal('2024-02-29');
      expect(plusMonths('2023-01-31', 1)).to.equal('2023-02-28');
      expect(plusMonths('2024-12-31', 2)).to.equal('2025-02-28');
      expect(adjustToSeedDay('2024-03-29', '2024-01-31', 'MONTHS')).to.equal('2024-03-31');
      expect(adjustToSeedDay('2024-04-29', '2024-01-31', 'MONTHS')).to.equal('2024-04-30');
      expect(adjustToSeedDay('2024-03-15', '2024-01-15', 'MONTHS')).to.equal('2024-03-15');
    });

    it('counts whole units between dates, truncating as LocalDate.until does', function () {
      expect(daysBetween('2024-01-15', '2024-04-15')).to.equal(91);
      expect(weeksBetween('2024-01-15', '2024-01-28')).to.equal(1);
      expect(monthsBetween('2024-01-31', '2024-02-29')).to.equal(0);
      expect(monthsBetween('2024-01-15', '2024-04-15')).to.equal(3);
      expect(monthsBetween('2024-01-15', '2024-04-14')).to.equal(2);
    });
  });

  describe('flat interest', function () {
    it('spreads principal and interest evenly, putting the rounding remainder in the last period', function () {
      const s = generateSchedule(base);
      expect(rows(s)).to.deep.equal([
        ['2024-02-15', '33333.33', '5000', '0', '38333.33', '66666.67'],
        ['2024-03-15', '33333.33', '5000', '0', '38333.33', '33333.34'],
        ['2024-04-15', '33333.34', '5000', '0', '38333.34', '0']
      ]);
      expect(s.periods[0]).to.include({ fromDate: '2024-01-15', daysInPeriod: 31 });
      expect(s.loanTermInDays).to.equal(91);
      expect(s.totalInterestCharged.toFixed()).to.equal('15000');
      expect(s.totalRepaymentExpected.toFixed()).to.equal('115000');
    });

    it('keeps the seed day after a short month: Jan 31 falls due Feb 29, then on the 29th', function () {
      const s = generateSchedule(terms({ expectedDisbursementDate: '2024-01-31', numberOfRepayments: 4, loanTermFrequency: 4 }));
      expect(s.periods.map((p) => p.dueDate)).to.deep.equal(['2024-02-29', '2024-03-29', '2024-04-29', '2024-05-29']);
    });

    it('starts from repaymentsStartingFromDate when given, and seeds later dates from it', function () {
      const s = generateSchedule(terms({ repaymentsStartingFromDate: '2024-02-28' }));
      expect(s.periods.map((p) => p.dueDate)).to.deep.equal(['2024-02-28', '2024-03-28', '2024-04-28']);
      expect(s.periods[0]!.fromDate).to.equal('2024-01-15');
    });

    it('averages interest over the periods that pay it when there is grace', function () {
      const s = generateSchedule(terms({ numberOfRepayments: 6, loanTermFrequency: 6, grace: { principalPayment: 1, interestPayment: 2, interestCharged: 0 } }));
      expect(rows(s).map((r) => [r[1], r[2]])).to.deep.equal([
        ['0', '0'],
        ['20000', '0'],
        ['20000', '7500'],
        ['20000', '7500'],
        ['20000', '7500'],
        ['20000', '7500']
      ]);
      expect(s.totalInterestCharged.toFixed()).to.equal('30000');
    });

    it('charges no interest at 0%', function () {
      const s = generateSchedule(terms({ interestRatePerPeriod: '0' }));
      expect(s.totalInterestCharged.toFixed()).to.equal('0');
      expect(s.totalRepaymentExpected.toFixed()).to.equal('100000');
    });

    it('makes a one-period loan of principal plus one period of interest', function () {
      const s = generateSchedule(terms({ numberOfRepayments: 1, loanTermFrequency: 1 }));
      expect(rows(s)).to.deep.equal([['2024-02-15', '100000', '5000', '0', '105000', '0']]);
    });
  });

  describe('declining balance', function () {
    it('pays an equal instalment (EMI), settling the last period exactly', function () {
      const s = generateSchedule(terms({ interestMethod: 'DECLINING_BALANCE', numberOfRepayments: 12, loanTermFrequency: 12, interestRatePerPeriod: '3' }));
      expect(rows(s)[0]).to.deep.equal(['2024-02-15', '7046.21', '3000', '0', '10046.21', '92953.79']);
      expect(rows(s)[1]).to.deep.equal(['2024-03-15', '7257.6', '2788.61', '0', '10046.21', '85696.19']);
      expect(rows(s)[11]).to.deep.equal(['2025-01-15', '9753.58', '292.61', '0', '10046.19', '0']);
      expect(s.periods.slice(0, 11).every((p) => p.total.toFixed() === '10046.21')).to.equal(true);
      expect(s.totalInterestCharged.toFixed()).to.equal('20554.5');
    });

    it('pays equal principal with interest on the balance', function () {
      const s = generateSchedule(terms({ interestMethod: 'DECLINING_BALANCE', amortization: 'EQUAL_PRINCIPAL' }));
      expect(rows(s).map((r) => [r[1], r[2], r[4]])).to.deep.equal([
        ['33333.33', '5000', '38333.33'],
        ['33333.33', '3333.33', '36666.66'],
        ['33333.34', '1666.67', '35000.01']
      ]);
    });

    it('accrues no interest in an interest-charged grace period and recomputes the EMI over the rest', function () {
      const s = generateSchedule(
        terms({ interestMethod: 'DECLINING_BALANCE', numberOfRepayments: 6, loanTermFrequency: 6, grace: { principalPayment: 1, interestPayment: 1, interestCharged: 1 } })
      );
      expect(rows(s)[0]).to.deep.equal(['2024-02-15', '0', '0', '0', '0', '100000']);
      expect(s.periods.slice(1).every((p) => p.total.toFixed() === '23097.48')).to.equal(true);
      expect(s.totalInterestCharged.toFixed()).to.equal('15487.4');
    });

    it('rounds the instalment up to the product multiple, leaving the remainder to the last period', function () {
      const s = generateSchedule(terms({ interestMethod: 'DECLINING_BALANCE', installmentAmountInMultiplesOf: 100, numberOfRepayments: 5, loanTermFrequency: 5 }));
      expect(s.periods.slice(0, 4).map((p) => p.total.toFixed())).to.deep.equal(['23100', '23100', '23100', '23100']);
      expect(s.periods[4]!.total.toFixed()).to.equal('23086.08');
    });

    it('computes daily interest on weekly repayments with a 365-day year', function () {
      const s = generateSchedule(
        terms({
          interestMethod: 'DECLINING_BALANCE',
          repaymentFrequency: 'WEEKS',
          numberOfRepayments: 4,
          loanTermFrequency: 4,
          interestCalculationPeriod: 'DAILY',
          interestRatePerPeriod: '120',
          interestRatePer: 'YEAR'
        })
      );
      expect(s.periods.map((p) => p.dueDate)).to.deep.equal(['2024-01-22', '2024-01-29', '2024-02-05', '2024-02-12']);
      // 100,000 × 120% × 7 / 365.
      expect(s.periods[0]!.interest.toFixed()).to.equal('2301.37');
      expect(s.totalInterestCharged.toFixed()).to.equal('5818.86');
    });

    it('lets daily interest exceed the instalment in a 31-day month, as Fineract does: principal goes negative', function () {
      // The EMI is sized on 30-day months; at 14.32% a month, 31 days of interest is more than it.
      const s = generateSchedule(
        terms({ principal: '1000', expectedDisbursementDate: '2025-01-01', interestMethod: 'DECLINING_BALANCE', numberOfRepayments: 26, loanTermFrequency: 26, interestRatePerPeriod: '14.32', interestCalculationPeriod: 'DAILY' })
      );
      expect(rows(s)[0]).to.deep.equal(['2025-02-01', '-0.01', '145.95', '0', '145.94', '1000.01']);
      expect(s.periods.at(-1)!.balanceOutstanding.toFixed()).to.equal('0');
    });
  });

  describe('charges', function () {
    const serviceFee: ScheduleCharge = { chargeId: 1, time: 'DISBURSEMENT', calculation: 'PERCENT_OF_AMOUNT', amount: '2', penalty: false, minCap: '500', maxCap: '5000' };
    const instalmentFee: ScheduleCharge = { chargeId: 2, time: 'INSTALMENT_FEE', calculation: 'PERCENT_OF_AMOUNT_AND_INTEREST', amount: '1.5', penalty: false };

    it('takes disbursement fees at disbursement and instalment fees in every period', function () {
      const s = generateSchedule(base, [serviceFee, instalmentFee]);
      expect(s.disbursement.charges.toFixed()).to.equal('2000');
      // 1.5% of (33,333.33 + 5,000).
      expect(s.periods.map((p) => p.fee.toFixed())).to.deep.equal(['575', '575', '575']);
      expect(s.totalFeeChargesCharged.toFixed()).to.equal('3725');
      expect(s.totalRepaymentExpected.toFixed()).to.equal('118725');
    });

    it('applies the min and max caps to percentage disbursement fees', function () {
      expect(generateSchedule(terms({ principal: '10000' }), [serviceFee]).disbursement.charges.toFixed()).to.equal('500');
      expect(generateSchedule(terms({ principal: '400000' }), [serviceFee]).disbursement.charges.toFixed()).to.equal('5000');
    });

    it('puts a specified-due-date charge in the period whose window holds its date, as a penalty when it is one', function () {
      const late: ScheduleCharge = { chargeId: 3, time: 'SPECIFIED_DUE_DATE', calculation: 'FLAT', amount: '1000', penalty: true, dueDate: '2024-03-15' };
      const s = generateSchedule(base, [late]);
      expect(s.periods.map((p) => p.penalty.toFixed())).to.deep.equal(['0', '1000', '0']);
      expect(s.totalPenaltyChargesCharged.toFixed()).to.equal('1000');
      expect(s.periods[1]!.total.toFixed()).to.equal('39333.33');
    });
  });

  describe('working days', function () {
    // Disbursed Wednesday 17 Jan 2024: due dates fall on Sat 17 Feb, Sun 17 Mar and Wed 17 Apr.
    const midweek = terms({ expectedDisbursementDate: '2024-01-17' });

    it('moves a due date on a non-working day per the tenant policy', function () {
      const dues = (policy: RepaymentRescheduleType) => generateSchedule(midweek, [], { calendar: calendar(policy) }).periods.map((p) => p.dueDate);
      expect(dues(R.SAME_DAY)).to.deep.equal(['2024-02-17', '2024-03-17', '2024-04-17']);
      expect(dues(R.MOVE_TO_NEXT_WORKING_DAY)).to.deep.equal(['2024-02-19', '2024-03-18', '2024-04-17']);
      expect(dues(R.MOVE_TO_PREVIOUS_WORKING_DAY)).to.deep.equal(['2024-02-16', '2024-03-15', '2024-04-17']);
    });

    it('starts the next period from the moved date, keeping the unmoved date as the seed', function () {
      const s = generateSchedule(midweek, [], { calendar: calendar(R.MOVE_TO_NEXT_WORKING_DAY) });
      expect(s.periods[1]!.fromDate).to.equal('2024-02-19');
      expect(s.periods[2]!.fromDate).to.equal('2024-03-18');
    });
  });

  describe('refusals', function () {
    it('refuses principal grace covering every period', function () {
      expect(() => generateSchedule(terms({ grace: { principalPayment: 3, interestPayment: 0, interestCharged: 0 } }))).to.throw(ScheduleError);
    });

    it('refuses flat interest grace covering every period', function () {
      expect(() => generateSchedule(terms({ grace: { principalPayment: 0, interestPayment: 2, interestCharged: 1 } }))).to.throw(ScheduleError);
    });
  });

  describe('invariants', function () {
    const arbitraryTerms = fc.record({
      principal: fc.integer({ min: 1000, max: 50_000_000 }).map(String),
      day: fc.integer({ min: 1, max: 31 }),
      month: fc.integer({ min: 1, max: 12 }),
      n: fc.integer({ min: 1, max: 36 }),
      every: fc.integer({ min: 1, max: 3 }),
      frequency: fc.constantFrom('DAYS' as const, 'WEEKS' as const, 'MONTHS' as const),
      rate: fc.integer({ min: 0, max: 1500 }).map((r) => (r / 100).toString()),
      method: fc.constantFrom('FLAT' as const, 'DECLINING_BALANCE' as const),
      amortization: fc.constantFrom('EQUAL_INSTALLMENTS' as const, 'EQUAL_PRINCIPAL' as const),
      daily: fc.boolean()
    });

    type Drawn = typeof arbitraryTerms extends fc.Arbitrary<infer T> ? T : never;
    const toTerms = (a: Drawn): ScheduleTerms => {
      const day = Math.min(a.day, 28);
      return terms({
        principal: a.principal,
        expectedDisbursementDate: `2025-${String(a.month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
        numberOfRepayments: a.n,
        repaymentEvery: a.every,
        repaymentFrequency: a.frequency,
        loanTermFrequency: a.n * a.every,
        interestRatePerPeriod: a.rate,
        interestMethod: a.method,
        amortization: a.amortization,
        interestCalculationPeriod: a.daily && a.method === 'DECLINING_BALANCE' ? 'DAILY' : 'SAME_AS_REPAYMENT_PERIOD'
      });
    };

    it('repays exactly the principal, on strictly later dates, with no negative parts', function () {
      fc.assert(
        fc.property(arbitraryTerms, (a) => {
          const t = toTerms(a);
          const s = generateSchedule(t);
          expect(s.periods).to.have.length(t.numberOfRepayments);
          expect(s.totalPrincipalExpected.toFixed()).to.equal(t.principal);
          expect(s.periods.reduce((sum, p) => sum.plus(p.principal), ZERO).toFixed()).to.equal(t.principal);
          expect(s.periods.at(-1)!.balanceOutstanding.toFixed()).to.equal('0');
          let previous = t.expectedDisbursementDate;
          for (const p of s.periods) {
            expect(p.dueDate > previous, `${p.dueDate} after ${previous}`).to.equal(true);
            expect(p.interest.isNegative() || p.balanceOutstanding.isNegative()).to.equal(false);
            // Daily interest can exceed the instalment in a long month (see the quirk test above).
            if (t.interestCalculationPeriod !== 'DAILY') expect(p.principal.isNegative()).to.equal(false);
            expect(p.principal.decimalPlaces()).to.be.at.most(2);
            expect(p.interest.decimalPlaces()).to.be.at.most(2);
            previous = p.dueDate;
          }
        }),
        { numRuns: 300 }
      );
    });

    it('gives the same schedule for the same terms', function () {
      fc.assert(
        fc.property(arbitraryTerms, (a) => {
          const t = toTerms(a);
          expect(rows(generateSchedule(t))).to.deep.equal(rows(generateSchedule(t)));
        }),
        { numRuns: 50 }
      );
    });
  });
});
