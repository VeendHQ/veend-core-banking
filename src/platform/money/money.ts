/**
 * Money (N1, ADR-002, data-architecture §2).
 *
 * - An immutable decimal amount in one currency. Arithmetic keeps full precision; it never rounds.
 * - Rounding happens only where a spec says so, with an explicit mode: `round(mode)` to the currency
 *   (digits, then `inMultiplesOf`), or `roundToScale(scale, mode)`.
 * - Storage is NUMERIC(19,6): `fromDb` / `toDb` round-trip exactly and refuse values that would not fit.
 * - The API emits amounts as JSON numbers at currency scale (ADR-012): `toApiNumber()` / `toJSON()`
 *   refuse unrounded amounts and any value a double cannot carry exactly.
 * - Coercing Money to a JS number (`money * 1`, `money + 1`, `money < other`) throws at run time;
 *   the lint rules in eslint-rules/money.js catch it at review time.
 */

import { type Currency, currencyOf, sameCurrency } from './currency.js';
import { Dec, type DecimalInput, ROUNDING_MODES, type RoundingMode, toDec } from './decimal.js';

export type MoneyErrorCode = 'CURRENCY_MISMATCH' | 'NOT_ROUNDED' | 'OUT_OF_RANGE' | 'INVALID_AMOUNT' | 'COERCION';

export class MoneyError extends Error {
  constructor(readonly code: MoneyErrorCode, message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

/** NUMERIC(19,6): 13 integer digits and 6 decimals. */
export const STORAGE_SCALE = 6;
const STORAGE_LIMIT = new Dec('1e13');
const DB_NUMERIC = /^-?\d{1,13}(\.\d{1,6})?$/;

type CurrencyRef = Currency | string;

function resolve(currency: CurrencyRef): Currency {
  return typeof currency === 'string' ? currencyOf(currency) : currency;
}

export class Money {
  private constructor(
    readonly amount: Dec,
    readonly currency: Currency
  ) {
    Object.freeze(this);
  }

  /* ---------- construction ---------- */

  static of(amount: DecimalInput, currency: CurrencyRef): Money {
    try {
      return new Money(toDec(amount, 'amount'), resolve(currency));
    } catch (err) {
      if (err instanceof TypeError) throw new MoneyError('INVALID_AMOUNT', err.message);
      throw err;
    }
  }

  static zero(currency: CurrencyRef): Money {
    return new Money(new Dec(0), resolve(currency));
  }

  /** Parse a NUMERIC(19,6) value as node-postgres returns it (a string). */
  static fromDb(value: string, currency: CurrencyRef): Money {
    if (typeof value !== 'string' || !DB_NUMERIC.test(value)) {
      throw new MoneyError('INVALID_AMOUNT', `"${String(value)}" is not a NUMERIC(19,6) value`);
    }
    return new Money(new Dec(value), resolve(currency));
  }

  static sum(items: readonly Money[], currency: CurrencyRef): Money {
    return items.reduce((total, m) => total.plus(m), Money.zero(currency));
  }

  static min(a: Money, b: Money): Money {
    return a.isLessThanOrEqualTo(b) ? a : b;
  }

  static max(a: Money, b: Money): Money {
    return a.isGreaterThanOrEqualTo(b) ? a : b;
  }

  /* ---------- arithmetic (full precision) ---------- */

  plus(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.amount.plus(other.amount), this.currency);
  }

  minus(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.amount.minus(other.amount), this.currency);
  }

  times(factor: DecimalInput): Money {
    return new Money(this.amount.times(toDec(factor, 'factor')), this.currency);
  }

  dividedBy(divisor: DecimalInput): Money {
    const d = toDec(divisor, 'divisor');
    if (d.isZero()) throw new MoneyError('INVALID_AMOUNT', 'Division by zero');
    return new Money(this.amount.dividedBy(d), this.currency);
  }

  negated(): Money {
    return new Money(this.amount.negated(), this.currency);
  }

  abs(): Money {
    return new Money(this.amount.abs(), this.currency);
  }

  /* ---------- rounding (explicit only) ---------- */

  /**
   * Round to the currency: first to `digitsAfterDecimal`, then to the nearest `inMultiplesOf` when set.
   * [A version] Some Fineract releases apply `inMultiplesOf` only for zero-digit currencies and positive
   * amounts; the golden fixtures (P2) decide whether the schedule engine needs that variant.
   */
  round(mode: RoundingMode): Money {
    const rm = ROUNDING_MODES[mode];
    let amount = this.amount.toDecimalPlaces(this.currency.digitsAfterDecimal, rm);
    if (this.currency.inMultiplesOf > 0) {
      const multiple = new Dec(this.currency.inMultiplesOf);
      amount = amount.dividedBy(multiple).toDecimalPlaces(0, rm).times(multiple);
    }
    return new Money(amount, this.currency);
  }

  roundToScale(scale: number, mode: RoundingMode): Money {
    if (!Number.isInteger(scale) || scale < 0) throw new RangeError('scale must be a non-negative integer');
    return new Money(this.amount.toDecimalPlaces(scale, ROUNDING_MODES[mode]), this.currency);
  }

  isRoundedToCurrency(): boolean {
    return this.amount.decimalPlaces() <= this.currency.digitsAfterDecimal;
  }

  /* ---------- comparison ---------- */

  isZero(): boolean {
    return this.amount.isZero();
  }

  isPositive(): boolean {
    return this.amount.greaterThan(0);
  }

  isNegative(): boolean {
    return this.amount.lessThan(0);
  }

  compareTo(other: Money): -1 | 0 | 1 {
    this.assertSameCurrency(other);
    return this.amount.comparedTo(other.amount) as -1 | 0 | 1;
  }

  equals(other: Money): boolean {
    return sameCurrency(this.currency, other.currency) && this.amount.equals(other.amount);
  }

  isGreaterThan(other: Money): boolean {
    return this.compareTo(other) > 0;
  }

  isGreaterThanOrEqualTo(other: Money): boolean {
    return this.compareTo(other) >= 0;
  }

  isLessThan(other: Money): boolean {
    return this.compareTo(other) < 0;
  }

  isLessThanOrEqualTo(other: Money): boolean {
    return this.compareTo(other) <= 0;
  }

  /* ---------- serialisation ---------- */

  /** Exact NUMERIC(19,6) text for a query parameter. Refuses values that would be rounded or overflow. */
  toDb(): string {
    if (this.amount.decimalPlaces() > STORAGE_SCALE) {
      throw new MoneyError(
        'NOT_ROUNDED',
        `${this.amount.toFixed()} has more than ${STORAGE_SCALE} decimals; round it before storing`
      );
    }
    if (this.amount.abs().greaterThanOrEqualTo(STORAGE_LIMIT)) {
      throw new MoneyError('OUT_OF_RANGE', `${this.amount.toFixed()} does not fit NUMERIC(19,6)`);
    }
    return this.amount.toFixed(STORAGE_SCALE);
  }

  /** The amount as a JSON number at currency scale (ADR-012). Never rounds: round first. */
  toApiNumber(): number {
    if (!this.isRoundedToCurrency()) {
      throw new MoneyError(
        'NOT_ROUNDED',
        `${this.amount.toFixed()} ${this.currency.code} is not at currency scale; round it before serialising`
      );
    }
    if (this.amount.isZero()) return 0;
    const n = Number(this.amount.toFixed());
    if (!new Dec(String(n)).equals(this.amount)) {
      throw new MoneyError('OUT_OF_RANGE', `${this.amount.toFixed()} cannot be represented exactly as a JSON number`);
    }
    return n;
  }

  toJSON(): number {
    return this.toApiNumber();
  }

  /** Plain decimal text, full precision. For logs and messages, not for storage or the API. */
  toString(): string {
    return `${this.amount.toFixed()} ${this.currency.code}`;
  }

  [Symbol.toPrimitive](hint: string): string {
    if (hint === 'string') return this.toString();
    throw new MoneyError('COERCION', 'Money cannot be coerced to a number (N1); use plus/minus/compareTo');
  }

  private assertSameCurrency(other: Money): void {
    if (!sameCurrency(this.currency, other.currency)) {
      throw new MoneyError('CURRENCY_MISMATCH', `Cannot combine ${this.currency.code} with ${other.currency.code}`);
    }
  }
}
