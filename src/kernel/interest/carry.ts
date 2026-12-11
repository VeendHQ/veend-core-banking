/**
 * Rounding-remainder carry: post interest in rounded pieces without the pieces drifting from the total.
 *
 * Accruals are posted daily or monthly, but each piece must be a whole number of kobo. Rounding each piece
 * on its own lets the error build up: 30 days of ₦0.004 rounds to ₦0.00 every day and ₦0.12 never gets
 * posted. Instead each posting is the rounded running total minus what has already been posted, so the
 * sub-kobo remainder carries into the next piece. However the total is split, the postings always add up
 * to the rounded total, and the running total posted is never more than half a kobo from the exact one.
 *
 * This is the same arithmetic as Fineract's periodic loan accrual, which posts "accrued to date, rounded"
 * minus "already accrued".
 */

import { ROUNDING_MODES, type RoundingMode } from '../../platform/money/index.js';
import { exact, ZERO, type Decimal, type DecimalLike } from './decimal.js';

/** What a carry needs persisted between postings, as strings so it survives JSON and NUMERIC columns. */
export interface CarryState {
  readonly exactTotal: string;
  readonly postedTotal: string;
}

export class RemainderCarry {
  private exactSoFar: Decimal;
  private postedSoFar: Decimal;
  private readonly rm: (typeof ROUNDING_MODES)[RoundingMode];

  /**
   * @param digits decimal places of the postings (the currency's, 2 for NGN).
   * @param rounding the tenant's rounding mode.
   */
  constructor(
    readonly digits: number,
    readonly rounding: RoundingMode = 'HALF_EVEN',
    state?: CarryState
  ) {
    if (!Number.isInteger(digits) || digits < 0) throw new RangeError(`digits must be a non-negative integer, got ${digits}`);
    this.rm = ROUNDING_MODES[rounding];
    this.exactSoFar = exact(state?.exactTotal ?? 0);
    this.postedSoFar = exact(state?.postedTotal ?? 0);
    if (!this.postedSoFar.equals(this.round(this.exactSoFar))) {
      throw new RangeError(`postedTotal ${this.postedSoFar.toFixed()} is not exactTotal ${this.exactSoFar.toFixed()} rounded`);
    }
  }

  private round(value: Decimal): Decimal {
    return value.toDecimalPlaces(this.digits, this.rm);
  }

  /** Adds an exact amount and returns the rounded amount to post now (zero, or negative, is possible). */
  add(amount: DecimalLike): Decimal {
    this.exactSoFar = this.exactSoFar.plus(exact(amount));
    const target = this.round(this.exactSoFar);
    const post = target.minus(this.postedSoFar);
    this.postedSoFar = target;
    return post;
  }

  get exactTotal(): Decimal {
    return this.exactSoFar;
  }

  get postedTotal(): Decimal {
    return this.postedSoFar;
  }

  /** The exact amount accrued but not yet posted (negative when rounding posted ahead of it). */
  get remainder(): Decimal {
    return this.exactSoFar.minus(this.postedSoFar);
  }

  state(): CarryState {
    return { exactTotal: this.exactSoFar.toFixed(), postedTotal: this.postedSoFar.toFixed() };
  }
}

/** Splits exact amounts into rounded postings that add up to their rounded total. */
export function postWithCarry(amounts: readonly DecimalLike[], digits: number, rounding: RoundingMode = 'HALF_EVEN'): Decimal[] {
  const carry = new RemainderCarry(digits, rounding);
  return amounts.map((amount) => carry.add(amount));
}

/** `amount × part ÷ whole`, exact: the share of a period's interest earned after `part` of its `whole` days. */
export function proRata(amount: DecimalLike, part: number, whole: number): Decimal {
  if (!Number.isInteger(whole) || whole < 1) throw new RangeError(`whole must be a positive integer, got ${whole}`);
  if (!Number.isInteger(part) || part < 0 || part > whole) throw new RangeError(`part must be an integer from 0 to ${whole}, got ${part}`);
  if (part === whole) return exact(amount);
  return part === 0 ? ZERO : exact(amount).times(part).dividedBy(whole);
}
