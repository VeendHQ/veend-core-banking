/**
 * Stub deposit engines for the account kernel's tests: a CASA engine (one LEDGER component held by holds,
 * with an optional minimum balance or overdraft limit as its floor; deposits and withdrawals posted against
 * SAVINGS_CONTROL) and a term deposit that takes no holds. The real deposit engines arrive in P6-A.
 */

import type { ProductEngine } from '../../../../src/kernel/account/contract.js';
import { DomainRuleError } from '../../../../src/platform/commands/errors.js';
import { Money } from '../../../../src/platform/money/index.js';

export interface CasaTerms {
  accountingRule: 'CASH' | 'NONE';
  /** Kept beyond the holds (FR-SAV-06). */
  minimumBalance?: string;
  /** How far LEDGER may go below zero (a current account's overdraft). */
  overdraftLimit?: string;
}

/** A stub CASA engine: one LEDGER component held by holds, deposits and withdrawals posted against SAVINGS_CONTROL. */
export const casa: ProductEngine<CasaTerms> = {
  kind: 'CASA',
  resource: 'savingsaccount',
  validateTerms(terms) {
    if (terms?.accountingRule !== 'CASH' && terms?.accountingRule !== 'NONE') {
      throw new DomainRuleError('error.msg.savingsaccount.accountingRule.invalid', 'Unknown accounting rule');
    }
  },
  openingComponents: (terms) => [{ name: 'LEDGER', allowNegative: terms.overdraftLimit !== undefined }, { name: 'ACCRUED' }],
  statusTransitions: {
    initial: 100,
    transitions: {
      approve: { from: [100], to: 200 },
      activate: { from: [200], to: 300, activates: true },
      close: { from: [300], to: 600, closes: true, refusal: 'error.msg.savingsaccount.close.not.allowed' }
    }
  },
  statement: { roles: ['SAVINGS_CONTROL'], normal: 'CREDIT', components: ['LEDGER'] },
  holds: {
    component: 'LEDGER',
    floor: (account) =>
      account.terms.minimumBalance !== undefined
        ? Money.of(account.terms.minimumBalance, account.currency)
        : account.terms.overdraftLimit !== undefined
          ? Money.of(account.terms.overdraftLimit, account.currency).negated()
          : Money.zero(account.currency)
  },
  accrue: () => ({}),
  postingRequests(account, event) {
    const amount = event.movements?.LEDGER;
    if (!amount || amount.isZero()) return [];
    return [{ event: amount.isPositive() ? 'DEPOSIT' : 'WITHDRAWAL', accountingRule: account.terms.accountingRule, parts: [{ part: 'TOTAL', amount: amount.abs() }] }];
  }
};

/** A stub term deposit: no holds. */
export const termDeposit: ProductEngine<CasaTerms> = {
  ...casa,
  kind: 'TERM_DEPOSIT',
  resource: 'fixeddepositaccount',
  holds: undefined
};
