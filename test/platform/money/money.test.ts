import { expect } from 'chai';
import {
  Dec,
  Money,
  MoneyError,
  currencyOf,
  defineCurrency,
  fineractIdOfRoundingMode,
  roundingModeFromFineractId
} from '../../../src/platform/money/index.js';

const ngn = (v: string) => Money.of(v, 'NGN');

function moneyError(fn: () => unknown): MoneyError {
  try {
    fn();
  } catch (err) {
    expect(err).to.be.instanceOf(MoneyError);
    return err as MoneyError;
  }
  throw new Error('expected a MoneyError');
}

describe('platform/money Money', function () {
  describe('construction', function () {
    it('accepts decimal strings, Decimals, bigints and safe integers', function () {
      expect(ngn('0.1').amount.toFixed()).to.equal('0.1');
      expect(Money.of(new Dec('2.5'), 'NGN').amount.toFixed()).to.equal('2.5');
      expect(Money.of(10n, 'NGN').amount.toFixed()).to.equal('10');
      expect(Money.of(7, 'NGN').amount.toFixed()).to.equal('7');
    });

    it('rejects float numbers and non-decimal strings (N1)', function () {
      expect(moneyError(() => Money.of(0.1, 'NGN')).code).to.equal('INVALID_AMOUNT');
      expect(moneyError(() => Money.of('1e3', 'NGN')).code).to.equal('INVALID_AMOUNT');
      expect(moneyError(() => Money.of('12,000.00', 'NGN')).code).to.equal('INVALID_AMOUNT');
      expect(moneyError(() => Money.of('NaN', 'NGN')).code).to.equal('INVALID_AMOUNT');
    });

    it('rejects unknown currencies', function () {
      expect(() => Money.of('1', 'XYZ')).to.throw(/Unknown currency XYZ/);
    });
  });

  describe('arithmetic keeps full precision', function () {
    it('adds 0.1 + 0.2 exactly', function () {
      expect(ngn('0.1').plus(ngn('0.2')).equals(ngn('0.3'))).to.equal(true);
    });

    it('does not round when multiplying or dividing', function () {
      expect(ngn('100').dividedBy(3).amount.toFixed()).to.equal('33.33333333333333333333333333333333');
      expect(ngn('1000').times('0.0275').amount.toFixed()).to.equal('27.5');
    });

    it('refuses to mix currencies', function () {
      expect(moneyError(() => ngn('1').plus(Money.of('1', 'USD'))).code).to.equal('CURRENCY_MISMATCH');
    });

    it('refuses division by zero', function () {
      expect(moneyError(() => ngn('1').dividedBy(0)).code).to.equal('INVALID_AMOUNT');
    });

    it('sums, compares and picks min/max', function () {
      const total = Money.sum([ngn('1.10'), ngn('2.20'), ngn('3.30')], 'NGN');
      expect(total.equals(ngn('6.6'))).to.equal(true);
      expect(ngn('5').isGreaterThan(ngn('4.99'))).to.equal(true);
      expect(ngn('5').compareTo(ngn('5.000'))).to.equal(0);
      expect(Money.min(ngn('1'), ngn('2')).equals(ngn('1'))).to.equal(true);
      expect(Money.max(ngn('1'), ngn('2')).equals(ngn('2'))).to.equal(true);
    });
  });

  describe('rounding (explicit only)', function () {
    it('rounds half-even by banker\'s rule and half-up away from zero, like java.math.RoundingMode', function () {
      expect(ngn('2.345').round('HALF_EVEN').amount.toFixed()).to.equal('2.34');
      expect(ngn('2.355').round('HALF_EVEN').amount.toFixed()).to.equal('2.36');
      expect(ngn('2.345').round('HALF_UP').amount.toFixed()).to.equal('2.35');
      expect(ngn('-2.345').round('HALF_UP').amount.toFixed()).to.equal('-2.35');
      expect(ngn('2.341').round('UP').amount.toFixed()).to.equal('2.35');
      expect(ngn('2.349').round('DOWN').amount.toFixed()).to.equal('2.34');
      expect(ngn('-2.341').round('FLOOR').amount.toFixed()).to.equal('-2.35');
      expect(ngn('-2.349').round('CEILING').amount.toFixed()).to.equal('-2.34');
    });

    it('rounds to inMultiplesOf after the currency digits', function () {
      const hundreds = defineCurrency('NGN', 0, 100);
      expect(Money.of('1250', hundreds).round('HALF_EVEN').amount.toFixed()).to.equal('1200');
      expect(Money.of('1350', hundreds).round('HALF_EVEN').amount.toFixed()).to.equal('1400');
      expect(Money.of('1250', hundreds).round('HALF_UP').amount.toFixed()).to.equal('1300');
      // Digits first, then multiples: 1249.99 -> 1250 -> 1300. This double rounding is deliberate (it is the
      // order Fineract's Money applies) and is pinned here so a change to it is a visible decision.
      expect(Money.of('1249.99', hundreds).round('HALF_UP').amount.toFixed()).to.equal('1300');
      expect(Money.of('1249.49', hundreds).round('HALF_UP').amount.toFixed()).to.equal('1200');
    });

    it('rounds to an arbitrary scale', function () {
      expect(ngn('1.23456789').roundToScale(6, 'HALF_EVEN').amount.toFixed()).to.equal('1.234568');
    });

    it('maps Fineract rounding-mode ids (java.math.RoundingMode ordinals)', function () {
      expect(roundingModeFromFineractId(6)).to.equal('HALF_EVEN');
      expect(roundingModeFromFineractId(4)).to.equal('HALF_UP');
      expect(fineractIdOfRoundingMode('HALF_DOWN')).to.equal(5);
      expect(() => roundingModeFromFineractId(9)).to.throw(RangeError);
    });
  });

  describe('storage NUMERIC(19,6)', function () {
    it('round-trips exactly', function () {
      expect(Money.fromDb('1234567890123.123456', 'NGN').toDb()).to.equal('1234567890123.123456');
      expect(Money.fromDb('-0.000001', 'NGN').toDb()).to.equal('-0.000001');
      expect(ngn('5').toDb()).to.equal('5.000000');
    });

    it('refuses more than 6 decimals or more than 13 integer digits', function () {
      expect(moneyError(() => ngn('1.0000001').toDb()).code).to.equal('NOT_ROUNDED');
      expect(moneyError(() => ngn('10000000000000').toDb()).code).to.equal('OUT_OF_RANGE');
      expect(moneyError(() => Money.fromDb('1.0000001', 'NGN')).code).to.equal('INVALID_AMOUNT');
      expect(moneyError(() => Money.fromDb(12 as unknown as string, 'NGN')).code).to.equal('INVALID_AMOUNT');
    });
  });

  describe('API serialisation (ADR-012)', function () {
    it('emits a JSON number at currency scale', function () {
      expect(JSON.stringify({ principal: ngn('1500.50') })).to.equal('{"principal":1500.5}');
      expect(ngn('9999999999999.99').toApiNumber()).to.equal(9999999999999.99);
      expect(ngn('-0').toApiNumber()).to.equal(0);
    });

    it('refuses unrounded amounts', function () {
      expect(moneyError(() => ngn('1.005').toApiNumber()).code).to.equal('NOT_ROUNDED');
      expect(moneyError(() => JSON.stringify(ngn('1.005'))).code).to.equal('NOT_ROUNDED');
    });

    it('refuses values a double cannot carry exactly', function () {
      const sixDigits = defineCurrency('NGN', 6);
      expect(moneyError(() => Money.of('1234567890123.123456', sixDigits).toApiNumber()).code).to.equal('OUT_OF_RANGE');
    });
  });

  describe('coercion guard (N1)', function () {
    it('throws when used as a number', function () {
      const m = ngn('1');
      expect(() => (m as unknown as number) * 1).to.throw(MoneyError, /cannot be coerced/);
      expect(() => (m as unknown as number) + 1).to.throw(MoneyError);
      expect(() => (m as unknown as number) < 2).to.throw(MoneyError);
    });

    it('still formats in template strings', function () {
      expect(`${ngn('12.5')}`).to.equal('12.5 NGN');
    });

    it('is immutable', function () {
      const m = ngn('1');
      expect(Object.isFrozen(m)).to.equal(true);
      m.plus(ngn('1'));
      expect(m.amount.toFixed()).to.equal('1');
    });
  });

  describe('currencies', function () {
    it('knows NGN at 2 decimals', function () {
      expect(currencyOf('NGN')).to.deep.equal({ code: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0 });
    });

    it('validates definitions', function () {
      expect(() => defineCurrency('ngn', 2)).to.throw(RangeError);
      expect(() => defineCurrency('NGN', 7)).to.throw(RangeError);
      expect(() => defineCurrency('NGN', 2, -1)).to.throw(RangeError);
    });
  });
});
