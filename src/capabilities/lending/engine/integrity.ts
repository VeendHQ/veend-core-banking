/**
 * Loan invariants (05-modules/cob-jobs.md BR-COB-07; data-architecture §4), pure: what a loan's three
 * records must agree on.
 *
 * - SCHEDULE_<component>: the account's balance of each schedule component (what the borrower owes) equals
 *   the sum over its instalments of due − paid − waived − written off.
 * - PORTFOLIO: under any accounting rule but NONE, the loan's LOAN_PORTFOLIO lines net to its principal
 *   balance (BR-COB-07's GL check).
 * - OVERPAYMENT: under any rule but NONE, its OVERPAYMENT lines net (credit) to its overpayment balance.
 * - RECEIVABLE_<component>: under ACCRUAL_UPFRONT, which books everything the borrower will owe when it is
 *   owed, each receivable role nets to the matching balance. Accrual-periodic receivables follow the days
 *   accrued, so they are not compared.
 */

import { Money } from '../../../platform/money/index.js';
import type { Installment } from '../../../kernel/account/contract.js';
import { outstandingOf, SCHEDULE_COMPONENTS } from './allocation.js';

export interface IntegrityIssue {
  check: string;
  /** What the reference record says (the instalments; the account balance for a GL check). */
  expected: string;
  actual: string;
}

const RECEIVABLE: Readonly<Record<'INTEREST' | 'FEE' | 'PENALTY', string>> = {
  INTEREST: 'INTEREST_RECEIVABLE',
  FEE: 'FEES_RECEIVABLE',
  PENALTY: 'PENALTIES_RECEIVABLE'
};

export function integrityIssues(input: {
  readonly accountingRule: 'NONE' | 'CASH' | 'ACCRUAL_PERIODIC' | 'ACCRUAL_UPFRONT';
  readonly currency: string;
  /** The kernel account's balances, by component. */
  readonly balances: ReadonlyMap<string, Money>;
  readonly installments: readonly Installment[];
  /** The loan's journal lines, net debit by role. */
  readonly ledger: ReadonlyMap<string, Money>;
}): IntegrityIssue[] {
  const { currency } = input;
  const zero = Money.zero(currency);
  const balance = (c: string) => input.balances.get(c) ?? zero;
  const role = (r: string) => input.ledger.get(r) ?? zero;
  const issues: IntegrityIssue[] = [];
  const compare = (check: string, expected: Money, actual: Money) => {
    if (!expected.equals(actual)) issues.push({ check, expected: expected.toDb(), actual: actual.toDb() });
  };

  for (const c of SCHEDULE_COMPONENTS) {
    let owed = zero;
    for (const i of input.installments) {
      try {
        owed = owed.plus(outstandingOf(i, c, currency));
      } catch {
        // More paid than due on an instalment: report it, keep checking.
        issues.push({ check: `INSTALLMENT_${i.number}_${c}`, expected: (i.components[c] ?? zero).toDb(), actual: (i.paid?.[c] ?? zero).toDb() });
      }
    }
    compare(`SCHEDULE_${c}`, owed, balance(c));
  }
  if (input.accountingRule === 'NONE') return issues;
  compare('PORTFOLIO', balance('PRINCIPAL'), role('LOAN_PORTFOLIO'));
  compare('OVERPAYMENT', balance('OVERPAYMENT'), role('OVERPAYMENT').negated());
  if (input.accountingRule === 'ACCRUAL_UPFRONT') {
    for (const c of ['INTEREST', 'FEE', 'PENALTY'] as const) compare(`RECEIVABLE_${c}`, balance(c), role(RECEIVABLE[c]));
  }
  return issues;
}
