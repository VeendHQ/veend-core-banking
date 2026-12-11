/**
 * InterestMath (kernel row `InterestMath`): day-count bases, rate conversion, interest on balances and
 * rounding-remainder carry.
 *
 * The worked figures were computed independently with Python's `decimal` module under the same contexts
 * Fineract 1.9.0 uses (DECIMAL64 for savings, 12 digits for loan rates, 9-place intermediate rounding).
 * They are not golden fixtures from a Fineract instance: those wait for D12 to pin the version.
 */

import { expect } from 'chai';
import fc from 'fast-check';
import {
  actualDaysInYear,
  annualNominalRate,
  averageDailyBalanceInterest,
  compoundingPeriodInterest,
  compoundInterest,
  dailyRate,
  effectiveAnnualRate,
  exact,
  LOAN_DAYS_IN_YEAR,
  loanDaysInYear,
  MathContext,
  nominalAnnualRate,
  periodsInOneYear,
  postingPeriodInterest,
  postWithCarry,
  proRata,
  rateAsFraction,
  ratePerPeriodInYear,
  RemainderCarry,
  simpleInterest,
  type BalanceInterestRule,
  type Decimal
} from '../../../../src/kernel/interest/contract.js';

const RULE: BalanceInterestRule = { rateFraction: rateAsFraction('7.5'), daysInYear: 365 };
const MC12 = new MathContext(12, 'HALF_EVEN');

const str = (d: Decimal) => d.toFixed();
const near = (a: Decimal, b: Decimal, tolerance: string) => a.minus(b).abs().lessThanOrEqualTo(tolerance);

/** Amounts with up to 6 decimal places, as ledger NUMERICs hold them. */
const amount = (min: number, max: number) => fc.integer({ min: min * 1_000_000, max: max * 1_000_000 }).map((n) => exact(n).dividedBy(1_000_000));

describe('kernel/interest (InterestMath)', () => {
  describe('day-count bases', () => {
    it('counts ACTUAL as 365 days for loans, as Fineract 1.9 cumulative schedules do', () => {
      expect(LOAN_DAYS_IN_YEAR.map(loanDaysInYear)).to.deep.equal([365, 360, 364, 365]);
    });

    it('knows leap years for engines that count leap days', () => {
      expect([2023, 2024, 1900, 2000].map(actualDaysInYear)).to.deep.equal([365, 366, 365, 366]);
      expect(() => actualDaysInYear(2024.5)).to.throw(RangeError);
    });

    it('gives the periods in a year the schedule engine used before the move', () => {
      const before = (f: 'DAYS' | 'WEEKS' | 'MONTHS', d: 'ACTUAL' | 360 | 364 | 365, p: 'DAILY' | 'SAME_AS_REPAYMENT_PERIOD') => {
        const perYear = { DAYS: 365, WEEKS: 52, MONTHS: 12 };
        let ppy: number = f === 'DAYS' && d !== 'ACTUAL' ? d : perYear[f];
        if (p === 'DAILY') ppy = d !== 'ACTUAL' ? d : perYear.DAYS;
        return ppy;
      };
      for (const repaymentFrequency of ['DAYS', 'WEEKS', 'MONTHS'] as const) {
        for (const daysInYear of LOAN_DAYS_IN_YEAR) {
          for (const interestCalculationPeriod of ['DAILY', 'SAME_AS_REPAYMENT_PERIOD'] as const) {
            expect(periodsInOneYear({ repaymentFrequency, daysInYear, interestCalculationPeriod })).to.equal(
              before(repaymentFrequency, daysInYear, interestCalculationPeriod)
            );
          }
        }
      }
    });
  });

  describe('rate conversion', () => {
    it('annualises monthly rates', () => {
      expect(str(annualNominalRate('2', 'MONTH'))).to.equal('24');
      expect(str(annualNominalRate('18', 'YEAR'))).to.equal('18');
      expect(() => annualNominalRate('-1', 'YEAR')).to.throw(RangeError);
    });

    it('divides loan rates per period under the 12-digit context', () => {
      expect(str(ratePerPeriodInYear(24, 12, MC12))).to.equal('0.02');
      expect(str(ratePerPeriodInYear(18, 365, MC12))).to.equal('0.000493150684932');
      expect(() => ratePerPeriodInYear(18, 0, MC12)).to.throw(RangeError);
    });

    it('derives the savings fraction and daily rate under DECIMAL64', () => {
      expect(str(rateAsFraction('7.5'))).to.equal('0.075');
      expect(str(dailyRate('0.075', 365))).to.equal('0.0002054794520547945');
    });

    it('converts nominal to effective annual rates and back', () => {
      expect(str(effectiveAnnualRate('0.12', 12))).to.equal('0.126825030131969720661201');
      fc.assert(
        fc.property(fc.integer({ min: 0, max: 100_000 }), fc.constantFrom(1, 2, 4, 12, 52, 365), (bp, n) => {
          const nominal = exact(bp).dividedBy(10_000);
          const back = nominalAnnualRate(effectiveAnnualRate(nominal, n), n);
          expect(near(back, nominal, '1e-28'), `${nominal.toFixed()} → ${back.toFixed()}`).to.equal(true);
          expect(effectiveAnnualRate(nominal, n).greaterThanOrEqualTo(nominal)).to.equal(true);
        })
      );
    });
  });

  describe('interest on balances (Fineract savings arithmetic)', () => {
    it('computes simple interest on a balance, rounded to 9 places', () => {
      expect(str(simpleInterest({ amount: '100000', days: 31 }, RULE))).to.equal('636.98630137');
    });

    it('compounds daily with the power taken in a double', () => {
      expect(str(compoundInterest({ amount: '100000', days: 31 }, RULE))).to.equal('638.953520661');
    });

    it('averages daily balances before applying the rate', () => {
      const result = averageDailyBalanceInterest(
        [
          { amount: '100000', days: 10 },
          { amount: '150000', days: 21 }
        ],
        RULE
      );
      expect(str(result.averageBalance)).to.equal('133870.967741936');
      expect(result.days).to.equal(31);
      expect(str(result.interest)).to.equal('852.739726027');
    });

    it('compounds each balance into the next under daily compounding', () => {
      const interest = compoundingPeriodInterest({
        balances: [
          { amount: '100000', days: 10 },
          { amount: '150000', days: 21 }
        ],
        method: 'DAILY_BALANCE',
        compounding: 'DAILY',
        rule: RULE
      });
      expect(str(interest)).to.equal('855.150851742');
    });

    it('lets a posting period earn on interest compounded in an earlier compounding period', () => {
      const result = postingPeriodInterest({
        compoundingPeriods: [
          { balances: [{ amount: '100000', days: 31 }], compoundsAtEnd: true },
          { balances: [{ amount: '100000', days: 28 }], compoundsAtEnd: true }
        ],
        method: 'DAILY_BALANCE',
        compounding: 'MONTHLY',
        rule: RULE
      });
      expect(str(result.interest)).to.equal('1215.993619816');
      expect(str(result.state.compounded)).to.equal('1215.993619816');
      expect(result.state.uncompounded.isZero()).to.equal(true);
    });

    it('holds interest back from compounding until its compounding period ends', () => {
      const result = postingPeriodInterest({
        compoundingPeriods: [{ balances: [{ amount: '100000', days: 31 }], compoundsAtEnd: false }],
        method: 'DAILY_BALANCE',
        compounding: 'QUARTERLY',
        rule: RULE
      });
      expect(result.state.compounded.isZero()).to.equal(true);
      expect(str(result.state.uncompounded)).to.equal('636.98630137');
    });

    it('applies the minimum balance and the overdraft rate and minimum', () => {
      const rule: BalanceInterestRule = { ...RULE, minBalance: 5000, overdraftRateFraction: rateAsFraction(24), minOverdraft: 1000 };
      expect(simpleInterest({ amount: '4999.99', days: 30 }, rule).isZero()).to.equal(true);
      expect(compoundInterest({ amount: '4999.99', days: 30 }, rule).isZero()).to.equal(true);
      expect(str(simpleInterest({ amount: '-50000', days: 30 }, rule))).to.equal('-986.301369863');
      expect(simpleInterest({ amount: '-500', days: 30 }, rule).isZero()).to.equal(true);
      expect(str(simpleInterest({ amount: '-500', days: 30 }, { ...rule, minOverdraft: 0 }))).to.equal('-9.863013699');
    });

    it('refuses negative or fractional day counts', () => {
      expect(() => simpleInterest({ amount: '1', days: -1 }, RULE)).to.throw(RangeError);
      expect(() => compoundInterest({ amount: '1', days: 1.5 }, RULE)).to.throw(RangeError);
    });

    it('earns about the same simple interest however a constant balance is split', () => {
      fc.assert(
        fc.property(amount(0, 1_000_000_000), fc.integer({ min: 0, max: 400 }), fc.integer({ min: 0, max: 400 }), (bal, a, b) => {
          const whole = simpleInterest({ amount: bal, days: a + b }, RULE);
          const split = simpleInterest({ amount: bal, days: a }, RULE).plus(simpleInterest({ amount: bal, days: b }, RULE));
          expect(near(whole, split, '1e-6'), `${whole.toFixed()} vs ${split.toFixed()}`).to.equal(true);
        })
      );
    });

    it('never earns less compounding than simple on a positive balance', () => {
      fc.assert(
        fc.property(amount(1, 1_000_000_000), fc.integer({ min: 1, max: 400 }), fc.integer({ min: 1, max: 3000 }), (bal, days, bp) => {
          const rule = { ...RULE, rateFraction: exact(bp).dividedBy(10_000) };
          const compound = compoundInterest({ amount: bal, days }, rule);
          const simple = simpleInterest({ amount: bal, days }, rule);
          expect(compound.minus(simple).greaterThanOrEqualTo('-1e-6'), `${compound.toFixed()} < ${simple.toFixed()}`).to.equal(true);
        })
      );
    });

    it('gives the same interest by average and by daily balance when the balance never changes', () => {
      fc.assert(
        fc.property(amount(0, 1_000_000_000), fc.array(fc.integer({ min: 1, max: 40 }), { minLength: 1, maxLength: 6 }), (bal, spans) => {
          const balances = spans.map((days) => ({ amount: bal, days }));
          const byAverage = compoundingPeriodInterest({ balances, method: 'AVERAGE_DAILY_BALANCE', compounding: 'MONTHLY', rule: RULE });
          const byDay = compoundingPeriodInterest({ balances, method: 'DAILY_BALANCE', compounding: 'MONTHLY', rule: RULE });
          expect(near(byAverage, byDay, '1e-6'), `${byAverage.toFixed()} vs ${byDay.toFixed()}`).to.equal(true);
        })
      );
    });
  });

  describe('rounding-remainder carry', () => {
    it('posts sub-kobo accruals once they add up to a kobo', () => {
      const postings = postWithCarry(Array<string>(30).fill('0.004'), 2);
      const total = postings.reduce((s, p) => s.plus(p), exact(0));
      expect(str(total)).to.equal('0.12');
      expect(postings.filter((p) => !p.isZero()).length).to.equal(12);
    });

    it('always posts the rounded total, never more than half a kobo from the exact running total', () => {
      fc.assert(
        fc.property(fc.array(amount(-1000, 1000), { maxLength: 60 }), fc.constantFrom(0, 2, 3), (amounts, digits) => {
          const carry = new RemainderCarry(digits);
          let exactSoFar = exact(0);
          let postedSoFar = exact(0);
          const half = exact(10).pow(-digits).dividedBy(2);
          for (const a of amounts) {
            const post = carry.add(a);
            expect(post.decimalPlaces()).to.be.at.most(digits);
            exactSoFar = exactSoFar.plus(a);
            postedSoFar = postedSoFar.plus(post);
            expect(postedSoFar.minus(exactSoFar).abs().lessThanOrEqualTo(half)).to.equal(true);
          }
          expect(str(postedSoFar)).to.equal(str(exactSoFar.toDecimalPlaces(digits, 6)));
          expect(str(carry.remainder)).to.equal(str(exactSoFar.minus(postedSoFar)));
        })
      );
    });

    it('resumes from saved state with the same postings', () => {
      fc.assert(
        fc.property(fc.array(amount(0, 100), { minLength: 2, maxLength: 40 }), fc.nat(), (amounts, cut) => {
          const at = cut % amounts.length;
          const straight = postWithCarry(amounts, 2).map(str);
          const first = new RemainderCarry(2);
          const head = amounts.slice(0, at).map((a) => str(first.add(a)));
          const second = new RemainderCarry(2, 'HALF_EVEN', JSON.parse(JSON.stringify(first.state())));
          const tail = amounts.slice(at).map((a) => str(second.add(a)));
          expect([...head, ...tail]).to.deep.equal(straight);
        })
      );
    });

    it('refuses saved state that does not add up', () => {
      expect(() => new RemainderCarry(2, 'HALF_EVEN', { exactTotal: '1.004', postedTotal: '1.01' })).to.throw(RangeError);
    });

    it('accrues a period pro rata day by day to exactly its rounded amount', () => {
      fc.assert(
        fc.property(amount(0, 10_000_000), fc.integer({ min: 1, max: 366 }), (interest, days) => {
          const carry = new RemainderCarry(2);
          let posted = exact(0);
          for (let day = 1; day <= days; day++) {
            posted = posted.plus(carry.add(proRata(interest, day, days).minus(proRata(interest, day - 1, days))));
          }
          expect(str(posted)).to.equal(str(interest.toDecimalPlaces(2, 6)));
        })
      );
    });

    it('refuses a part outside the whole', () => {
      expect(() => proRata('100', 31, 30)).to.throw(RangeError);
      expect(() => proRata('100', 1, 0)).to.throw(RangeError);
    });
  });
});
