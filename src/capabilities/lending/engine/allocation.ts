/**
 * Repayment allocation (05-modules/loan-transactions.md FR-TXN-03, BR-TXN-04).
 *
 * Installments are paid in due-date order, the overdue and due ones first, then future ones. Within each
 * installment the strategy's component order applies before moving to the next. Whatever is left over is
 * overpayment. The three strategies are the ones loan products offer (`TRANSACTION_PROCESSING_STRATEGIES`):
 * - `mifos-standard-strategy`: penalties, fees, interest, principal (Fineract's
 *   `FineractStyleLoanRepaymentScheduleTransactionProcessor`).
 * - `principal-interest-penalties-fees-order-strategy` and `interest-principal-penalties-fees-order-strategy`:
 *   the orders their names give.
 *
 * [A version] Fineract handles late, on-time and in-advance installments in separate passes; for the
 * strategies above they reduce to this one ordered pass. The golden allocation fixtures (G3) are the check.
 */

import { Money } from '../../../platform/money/index.js';
import type { Allocation, Installment } from '../../../kernel/account/contract.js';
import type { AllocationStrategyCode } from './terms.js';

export const SCHEDULE_COMPONENTS = ['PRINCIPAL', 'INTEREST', 'FEE', 'PENALTY'] as const;
export type ScheduleComponent = (typeof SCHEDULE_COMPONENTS)[number];

export const COMPONENT_ORDER: Readonly<Record<AllocationStrategyCode, readonly ScheduleComponent[]>> = Object.freeze({
  'mifos-standard-strategy': ['PENALTY', 'FEE', 'INTEREST', 'PRINCIPAL'],
  'principal-interest-penalties-fees-order-strategy': ['PRINCIPAL', 'INTEREST', 'PENALTY', 'FEE'],
  'interest-principal-penalties-fees-order-strategy': ['INTEREST', 'PRINCIPAL', 'PENALTY', 'FEE']
});

/** What is still owed on an installment for a component: due less paid. */
export function outstandingOf(installment: Installment, component: ScheduleComponent, currency: string): Money {
  const due = installment.components[component] ?? Money.zero(currency);
  const paid = installment.paid?.[component] ?? Money.zero(currency);
  const left = due.minus(paid);
  if (left.isNegative()) throw new RangeError(`Installment ${installment.number} has more ${component} paid than due`);
  return left;
}

/**
 * Splits `amount` over the installments by the strategy's order. Returns the parts by component (with any
 * excess as OVERPAYMENT) and the same split by installment.
 */
export function allocateRepayment(
  strategy: AllocationStrategyCode,
  installments: readonly Installment[],
  amount: Money
): Allocation & { parts: Readonly<Record<ScheduleComponent | 'OVERPAYMENT', Money>> } {
  const currency = amount.currency.code;
  if (!amount.isPositive()) throw new RangeError('A repayment must be greater than zero');
  if (!amount.isRoundedToCurrency()) throw new RangeError(`A repayment must be in whole ${currency} minor units`);
  const order = COMPONENT_ORDER[strategy];
  if (!order) throw new RangeError(`Unknown allocation strategy ${String(strategy)}`);

  const zero = Money.zero(currency);
  const totals: Record<ScheduleComponent, Money> = { PRINCIPAL: zero, INTEREST: zero, FEE: zero, PENALTY: zero };
  const byInstallment: { number: number; parts: Record<string, Money> }[] = [];
  let left = amount;

  const sorted = [...installments].sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.number - b.number));
  for (const installment of sorted) {
    if (left.isZero()) break;
    const parts: Record<string, Money> = {};
    for (const component of order) {
      const owed = outstandingOf(installment, component, currency);
      if (owed.isZero() || left.isZero()) continue;
      const paid = Money.min(owed, left);
      parts[component] = paid;
      totals[component] = totals[component].plus(paid);
      left = left.minus(paid);
    }
    if (Object.keys(parts).length > 0) byInstallment.push({ number: installment.number, parts });
  }
  return { parts: { ...totals, OVERPAYMENT: left }, installments: byInstallment };
}
