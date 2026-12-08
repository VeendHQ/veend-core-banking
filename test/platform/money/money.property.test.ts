/**
 * Property tests for Money (S2 acceptance: NUMERIC(19,6) round-trip exact).
 */

import { expect } from 'chai';
import fc from 'fast-check';
import { Dec, Money, ROUNDING_MODES, type RoundingMode } from '../../../src/platform/money/index.js';

const LIMIT = 10n ** 19n - 1n; // NUMERIC(19,6) holds |value| < 10^13 with 6 decimals: 19 digits in all

/** Any NUMERIC(19,6) value, as the canonical text Postgres returns. */
const numeric196 = fc.bigInt({ min: -LIMIT, max: LIMIT }).map((units) => {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(7, '0');
  const text = `${digits.slice(0, -6)}.${digits.slice(-6)}`;
  return negative && units !== 0n ? `-${text}` : text;
});

/** Any amount at NGN scale that fits NUMERIC(19,6). */
const ngnAmount = fc.bigInt({ min: -(10n ** 15n - 1n), max: 10n ** 15n - 1n }).map((kobo) => new Dec(kobo.toString()).dividedBy(100));

const modes = fc.constantFrom(...(Object.keys(ROUNDING_MODES) as RoundingMode[]));

describe('platform/money Money properties', function () {
  it('round-trips every NUMERIC(19,6) value exactly through fromDb/toDb', function () {
    fc.assert(
      fc.property(numeric196, (text) => {
        expect(Money.fromDb(text, 'NGN').toDb()).to.equal(text);
      }),
      { numRuns: 2000 }
    );
  });

  it('serialises every NGN-scale amount to a JSON number that parses back to the same decimal', function () {
    fc.assert(
      fc.property(ngnAmount, (amount) => {
        const n = Money.of(amount, 'NGN').toApiNumber();
        const parsed = new Dec(String(JSON.parse(JSON.stringify(n))));
        expect(parsed.equals(amount)).to.equal(true);
      }),
      { numRuns: 2000 }
    );
  });

  it('plus and minus are exact inverses', function () {
    fc.assert(
      fc.property(numeric196, numeric196, (a, b) => {
        const x = Money.fromDb(a, 'NGN');
        const y = Money.fromDb(b, 'NGN');
        expect(x.plus(y).minus(y).equals(x)).to.equal(true);
      })
    );
  });

  it('a sum does not depend on the order of its terms', function () {
    fc.assert(
      fc.property(fc.array(numeric196, { maxLength: 30 }), (texts) => {
        const items = texts.map((t) => Money.fromDb(t, 'NGN'));
        const forward = Money.sum(items, 'NGN');
        const backward = Money.sum([...items].reverse(), 'NGN');
        expect(forward.equals(backward)).to.equal(true);
      })
    );
  });

  it('rounding is idempotent, lands at currency scale and moves the value by less than one kobo', function () {
    const oneKobo = Money.of('0.01', 'NGN');
    fc.assert(
      fc.property(numeric196, modes, (text, mode) => {
        const x = Money.fromDb(text, 'NGN');
        const r = x.round(mode);
        expect(r.isRoundedToCurrency()).to.equal(true);
        expect(r.round(mode).equals(r)).to.equal(true);
        expect(r.minus(x).abs().isLessThan(oneKobo)).to.equal(true);
      }),
      { numRuns: 2000 }
    );
  });

  it('HALF_EVEN never moves a value by more than half a kobo', function () {
    const halfKobo = Money.of('0.005', 'NGN');
    fc.assert(
      fc.property(numeric196, (text) => {
        const x = Money.fromDb(text, 'NGN');
        expect(x.round('HALF_EVEN').minus(x).abs().isLessThanOrEqualTo(halfKobo)).to.equal(true);
      })
    );
  });
});
