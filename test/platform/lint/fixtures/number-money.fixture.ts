// @ts-nocheck - lint fixture: lines marked "expect:" must be reported, all others must not.

let amount = 5; // expect: money/no-number-money
export const doubled = amount * 1; // expect: money/no-number-money
export function repay(principalAmount: number): void {} // expect: money/no-number-money
export interface LoanRow {
  outstandingBalance: number; // expect: money/no-number-money
  termInMonths: number;
}
export class Charge {
  fee = 0; // expect: money/no-number-money
  chargeId = 1;
}
amount = 6;

// Allowed: not money-named, or not numbers
export const interestRate = 0.05;
export const loanCount = 3 * 2;
export const amountText = '5.00';
export const numberOfRepayments: number = 12;
