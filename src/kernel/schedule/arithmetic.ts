/**
 * Fineract's schedule arithmetic, reproduced exactly (BR-SCH-06, golden parity with Fineract 1.9.0).
 *
 * Fineract does not compute schedules at one uniform precision. To match it to the kobo, this module
 * copies each kind of step:
 * - `MathContext(12, mode)` (`MoneyHelper.getMathContext()`): rates are divided and multiplied to 12
 *   significant digits (`mcDivide`, `mcMultiply`).
 * - Exact BigDecimal arithmetic everywhere else (`exact`, 100 significant digits, far beyond what any
 *   amount × rate product needs).
 * - Its `Money` type rounds on construction (`of`): to the currency's digits with the rounding mode, and
 *   for zero-digit currencies with `inMultiplesOf` first to the nearest multiple, computed in doubles,
 *   ties going up. `dividedBy` divides at the amount's own scale (the currency's digits);
 *   `multiplyRetainScale` rounds the exact product; `roundToMultiplesOf` rounds half up to a multiple.
 * - The equal-instalment payment (PMT) is computed in IEEE doubles (`FinanicalFunctions.pmt`), and a
 *   double reaches BigDecimal through its shortest decimal form (`BigDecimal.valueOf(double)`).
 *
 * [A version] Java's `Double.toString` on Java 17 is not always the shortest form JavaScript prints, and
 * `Math.pow` may differ in the last bit between JVMs; either can only change a result that sits on a
 * rounding tie. The golden fixtures (ADR-009) are the check.
 */

import { ROUNDING_MODES, type RoundingMode } from '../../platform/money/index.js';
import { exact, MathContext, type Decimal } from '../interest/contract.js';

/** The exact, MathContext and double-conversion helpers now live in InterestMath; re-exported for the engine. */
export { exact, fromDouble, ZERO, type Decimal } from '../interest/contract.js';

/** The currency as the schedule sees it: the product's digits and multiple. */
export interface ScheduleCurrency {
  readonly code: string;
  readonly digits: number;
  readonly inMultiplesOf: number;
}

export class ScheduleArithmetic {
  private readonly rm: (typeof ROUNDING_MODES)[RoundingMode];
  /** `MoneyHelper.getMathContext()`: 12 digits, the product's rounding mode. */
  readonly mc: MathContext;

  constructor(
    readonly currency: ScheduleCurrency,
    readonly rounding: RoundingMode
  ) {
    this.rm = ROUNDING_MODES[rounding];
    this.mc = new MathContext(12, rounding);
  }

  /** `BigDecimal.divide(divisor, MathContext(12, mode))`. */
  mcDivide(a: Decimal, b: Decimal | number): Decimal {
    return this.mc.divide(a, b);
  }

  /** `BigDecimal.multiply(factor, MathContext(12, mode))`. */
  mcMultiply(a: Decimal, b: Decimal | number): Decimal {
    return this.mc.multiply(a, b);
  }

  /** `Money.of(currency, amount)`. */
  of(amount: Decimal): Decimal {
    let scaled = exact(amount);
    const { digits, inMultiplesOf } = this.currency;
    if (digits === 0 && inMultiplesOf > 0) {
      const asDouble = scaled.toNumber();
      if (asDouble > 0) scaled = exact(String(roundToMultipleDouble(asDouble, inMultiplesOf)));
    }
    return scaled.toDecimalPlaces(digits, this.rm);
  }

  /** `Money.plus(BigDecimal)` and `Money.plus(Money)`: the exact sum, then `of`. */
  plus(money: Decimal, other: Decimal): Decimal {
    return other.isZero() ? money : this.of(money.plus(other));
  }

  minus(money: Decimal, other: Decimal): Decimal {
    return other.isZero() ? money : this.of(money.minus(other));
  }

  /** `Money.multipliedBy(x)`: the exact product, then `of`. */
  multipliedBy(money: Decimal, factor: Decimal | number): Decimal {
    return this.of(money.times(exact(factor)));
  }

  /** `Money.dividedBy(n, mode)`: divided at the currency's scale with the mode, then `of`. */
  dividedBy(money: Decimal, divisor: Decimal | number): Decimal {
    const d = exact(divisor);
    if (d.equals(1)) return money;
    return this.of(money.dividedBy(d).toDecimalPlaces(this.currency.digits, this.rm));
  }

  /** `Money.multiplyRetainScale(x, mode)`: the exact product rounded to the currency's digits, then `of`. */
  multiplyRetainScale(money: Decimal, factor: Decimal | number): Decimal {
    const f = exact(factor);
    if (f.equals(1)) return money;
    return this.of(money.times(f).toDecimalPlaces(this.currency.digits, this.rm));
  }

  /** `Money.roundToMultiplesOf(money, n)`: to the nearest multiple of `n`, half up, then `of`. */
  roundToMultiplesOf(money: Decimal, multiple: number): Decimal {
    if (multiple <= 0) return this.of(money);
    const m = exact(multiple);
    return this.of(money.dividedBy(m).toDecimalPlaces(0, ROUNDING_MODES.HALF_UP).times(m));
  }
}

/** Fineract `Money.roundToMultiplesOf(double, Integer)`: the nearer of floor and ceiling, ties up. */
export function roundToMultipleDouble(value: number, multiple: number): number {
  if (value === 0 || multiple === 0) return 0;
  const ceilingOf = value < 0 && multiple > 0 ? Number.NaN : Math.ceil(value / multiple) * multiple;
  const floorOf = value < 0 && multiple > 0 ? Number.NaN : Math.floor(value / multiple) * multiple;
  return ceilingOf - value > value - floorOf ? floorOf : ceilingOf;
}

/**
 * Fineract `FinanicalFunctions.pmt(rate, n, -balance, 0, false)` in doubles: the level payment that repays
 * `balanceDouble` over `periods` at `rate` per period.
 */
export function pmtDouble(rateDouble: number, periods: number, balanceDouble: number): number {
  const pv = -balanceDouble;
  if (rateDouble === 0) return (-1 * pv) / periods;
  const r1 = rateDouble + 1;
  return (pv * Math.pow(r1, periods) * rateDouble) / (1 - Math.pow(r1, periods));
}

