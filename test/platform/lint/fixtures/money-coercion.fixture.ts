// @ts-nocheck - lint fixture: lines marked "expect:" must be reported, all others must not.
import { Dec, Money } from '../../../../src/platform/money/index.js';

const money = Money.of('100.00', 'NGN');
const other = Money.of('1.00', 'NGN');
const rate = new Dec('0.05');
let total = Money.zero('NGN');

export const a = money * 1; // expect: money/no-coercion
export const b = money + other; // expect: money/no-coercion
export const c = money < other; // expect: money/no-coercion
export const d = 'Total: ' + money; // expect: money/no-coercion
export const e = rate * 100; // expect: money/no-coercion
export const f = -money; // expect: money/no-coercion
export const g = Number(money); // expect: money/no-coercion
export const h = parseFloat(rate); // expect: money/no-coercion
total += money; // expect: money/no-coercion

// Allowed
export const ok1 = money.plus(other).times(rate);
export const ok2 = money.isLessThan(other);
export const ok3 = `Total: ${money}`;
export const ok4 = money === other;
export const ok5 = 3 * 4;
