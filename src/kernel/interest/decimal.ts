/**
 * Decimal helpers shared by every interest calculation.
 *
 * Fineract does its interest arithmetic in Java `BigDecimal`, sometimes exactly, sometimes under a
 * `MathContext` (a significant-digit limit and a rounding mode), and in a few places in `double`. To
 * reproduce its figures to the kobo we keep the same three regimes:
 * - `exact()`: 100 significant digits, which no interest calculation here comes near, so it behaves like an
 *   unbounded `BigDecimal`.
 * - `MathContext`: each operation rounds its result to `precision` significant digits, as
 *   `BigDecimal.divide(x, mc)` and `multiply(x, mc)` do. Operands are never rounded first.
 * - `fromDouble()`: turns a JavaScript number into a decimal the way `BigDecimal.valueOf(double)` does,
 *   from its shortest decimal form.
 */

import { Dec, ROUNDING_MODES, type RoundingMode } from '../../platform/money/index.js';

export type Decimal = InstanceType<typeof Dec>;
export type DecimalLike = Decimal | string | number;

const Exact = Dec.clone({ precision: 100, rounding: ROUNDING_MODES.HALF_EVEN });

export function exact(value: DecimalLike): Decimal {
  return new Exact(value);
}

export const ZERO = exact(0);

/**
 * `BigDecimal.valueOf(double)`: the shortest decimal that reads back as the same double.
 *
 * Java 17's `Double.toString` sometimes printed one digit more than the shortest form (JDK-4511638, fixed
 * in Java 19). Fineract 1.9 runs on Java 17, so a rare value can differ in its 17th significant digit.
 */
export function fromDouble(value: number): Decimal {
  if (!Number.isFinite(value)) throw new RangeError(`${value} is not a finite number`);
  return exact(String(value));
}

/** Java's `MathContext`: results rounded to `precision` significant digits. */
export class MathContext {
  /** `MathContext.DECIMAL64`: 16 digits, HALF_EVEN. Fineract's savings interest runs under it. */
  static readonly DECIMAL64 = new MathContext(16, 'HALF_EVEN');

  private readonly D: typeof Dec;

  constructor(
    readonly precision: number,
    readonly rounding: RoundingMode
  ) {
    if (!Number.isInteger(precision) || precision < 1) throw new RangeError(`precision must be a positive integer, got ${precision}`);
    this.D = Dec.clone({ precision, rounding: ROUNDING_MODES[rounding] });
  }

  divide(a: DecimalLike, b: DecimalLike): Decimal {
    return exact(new this.D(a).dividedBy(new this.D(b)));
  }

  multiply(a: DecimalLike, b: DecimalLike): Decimal {
    return exact(new this.D(a).times(new this.D(b)));
  }

  add(a: DecimalLike, b: DecimalLike): Decimal {
    return exact(new this.D(a).plus(new this.D(b)));
  }
}

/** `setScale(scale, rounding)`. */
export function setScale(value: DecimalLike, scale: number, rounding: RoundingMode): Decimal {
  return exact(value).toDecimalPlaces(scale, ROUNDING_MODES[rounding]);
}
