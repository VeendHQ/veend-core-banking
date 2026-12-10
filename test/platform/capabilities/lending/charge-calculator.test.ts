/**
 * ChargeCalculator (05-modules/charges.md §7, BR-CHG-01/02): every calculation type, the caps, rounding
 * last with the product's mode, and the inputs each type needs.
 */

import { expect } from 'chai';
import { chargeAmount, ChargeCalculationError, CALCULATION_TYPE, type ChargeBase, type ChargeTerms } from '../../../../src/capabilities/lending/contract.js';
import { currencyOf, defineCurrency, Money, type RoundingMode } from '../../../../src/platform/money/index.js';

describe('capabilities/lending charge calculator (P2)', function () {
  const NGN = currencyOf('NGN');
  const ngn = (v: string) => Money.of(v, NGN);
  const base = { principal: ngn('10000'), interest: ngn('1500'), disbursement: ngn('8000') };
  const calc = (terms: ChargeTerms, b: ChargeBase = base, rounding: RoundingMode = 'HALF_EVEN') => chargeAmount(terms, b, NGN, rounding).toString();

  it('FLAT is the amount itself, rounded to the currency', function () {
    expect(calc({ calculationType: CALCULATION_TYPE.FLAT, amount: '250' })).to.equal('250 NGN');
    expect(calc({ calculationType: CALCULATION_TYPE.FLAT, amount: '250.125' })).to.equal('250.12 NGN');
    expect(calc({ calculationType: CALCULATION_TYPE.FLAT, amount: '250.125' }, base, 'HALF_UP')).to.equal('250.13 NGN');
  });

  it('takes each percentage type on its own base', function () {
    expect(calc({ calculationType: CALCULATION_TYPE.PERCENT_OF_AMOUNT, amount: '2' })).to.equal('200 NGN');
    expect(calc({ calculationType: CALCULATION_TYPE.PERCENT_OF_AMOUNT_AND_INTEREST, amount: '2' })).to.equal('230 NGN');
    expect(calc({ calculationType: CALCULATION_TYPE.PERCENT_OF_INTEREST, amount: '10' })).to.equal('150 NGN');
    expect(calc({ calculationType: CALCULATION_TYPE.PERCENT_OF_DISBURSEMENT_AMOUNT, amount: '1.5' })).to.equal('120 NGN');
  });

  it('uses the principal for a disbursement percentage when no disbursed amount is given', function () {
    expect(calc({ calculationType: CALCULATION_TYPE.PERCENT_OF_DISBURSEMENT_AMOUNT, amount: '1.5' }, { principal: ngn('10000'), interest: ngn('0'), disbursement: undefined as never })).to.equal(
      '150 NGN'
    );
  });

  it('applies the caps to the computed percentage (BR-CHG-02)', function () {
    const pct = { calculationType: CALCULATION_TYPE.PERCENT_OF_AMOUNT, amount: '2' } as const;
    expect(calc({ ...pct, minCap: '500' })).to.equal('500 NGN');
    expect(calc({ ...pct, maxCap: '150' })).to.equal('150 NGN');
    expect(calc({ ...pct, minCap: '100', maxCap: '300' })).to.equal('200 NGN');
  });

  it('rounds last: caps compare the unrounded amount, and the result is rounded with the given mode', function () {
    // 1.25% of 1001 = 12.5125; HALF_EVEN to 12.51, UP to 12.52.
    const terms = { calculationType: CALCULATION_TYPE.PERCENT_OF_AMOUNT, amount: '1.25' } as const;
    const b = { principal: ngn('1001') };
    expect(calc(terms, b)).to.equal('12.51 NGN');
    expect(calc(terms, b, 'UP')).to.equal('12.52 NGN');
    // A max cap of 12.512 keeps 12.512 (below 12.5125), then rounds to 12.51.
    expect(calc({ ...terms, maxCap: '12.512' }, b, 'UP')).to.equal('12.52 NGN');
  });

  it('rounds to the currency multiple', function () {
    const RND = defineCurrency('XTS', 2, 5);
    expect(chargeAmount({ calculationType: CALCULATION_TYPE.FLAT, amount: '12' }, {}, RND, 'HALF_EVEN').toString()).to.equal('10 XTS');
    expect(chargeAmount({ calculationType: CALCULATION_TYPE.FLAT, amount: '13' }, {}, RND, 'HALF_EVEN').toString()).to.equal('15 XTS');
  });

  it('refuses a percentage without its base, or a base in another currency', function () {
    expect(() => calc({ calculationType: CALCULATION_TYPE.PERCENT_OF_INTEREST, amount: '1' }, { principal: ngn('1') } as never)).to.throw(ChargeCalculationError, /interest/);
    expect(() =>
      chargeAmount({ calculationType: CALCULATION_TYPE.PERCENT_OF_AMOUNT, amount: '1' }, { principal: Money.of('100', currencyOf('USD')) }, NGN, 'HALF_EVEN')
    ).to.throw(ChargeCalculationError, /USD/);
  });
});
