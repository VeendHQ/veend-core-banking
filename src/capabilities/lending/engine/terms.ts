/**
 * A loan's terms as the account kernel stores them (`financial_account.terms`), and the schedule they give.
 *
 * The terms are frozen at approval (FR-LN-02). Disbursement regenerates the schedule from the actual date and
 * amount (BR-LN-06), which `loanSchedule` does from the same terms.
 */

import { Money } from '../../../platform/money/index.js';
import type { PostingAccountingRule } from '../../../kernel/accounting/contract.js';
import type { Installment } from '../../../kernel/account/contract.js';
import { generateSchedule, type LoanSchedule, type ScheduleCharge, type ScheduleOptions, type ScheduleTerms } from '../../../kernel/schedule/contract.js';
import { TRANSACTION_PROCESSING_STRATEGIES } from '../products/terms.js';

export type AllocationStrategyCode =
  | 'mifos-standard-strategy'
  | 'principal-interest-penalties-fees-order-strategy'
  | 'interest-principal-penalties-fees-order-strategy';

export const ALLOCATION_STRATEGY_CODES: readonly AllocationStrategyCode[] = TRANSACTION_PROCESSING_STRATEGIES.map(
  (s) => s.code as AllocationStrategyCode
);

export const LOAN_ACCOUNTING_RULES: readonly PostingAccountingRule[] = ['NONE', 'CASH', 'ACCRUAL_PERIODIC', 'ACCRUAL_UPFRONT'];

export interface LoanTerms {
  /** The schedule terms, principal and expected disbursement date included. */
  readonly schedule: ScheduleTerms;
  /** The loan's charges as the schedule takes them. */
  readonly charges: readonly ScheduleCharge[];
  readonly accountingRule: PostingAccountingRule;
  readonly strategy: AllocationStrategyCode;
}

export class LoanTermsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoanTermsError';
  }
}

/** Checks what the schedule engine does not: the strategy and the accounting rule. Then generates once. */
export function validateLoanTerms(terms: LoanTerms): void {
  if (!ALLOCATION_STRATEGY_CODES.includes(terms.strategy)) throw new LoanTermsError(`Unknown allocation strategy ${String(terms.strategy)}`);
  if (!LOAN_ACCOUNTING_RULES.includes(terms.accountingRule)) throw new LoanTermsError(`Unknown accounting rule ${String(terms.accountingRule)}`);
  generateSchedule(terms.schedule, terms.charges);
}

/**
 * The loan's schedule, regenerated from the disbursement when one is given (BR-LN-06): the actual date
 * replaces the expected one, and a smaller disbursed amount replaces the principal.
 */
export function loanSchedule(
  terms: LoanTerms,
  disbursement?: { readonly date: string; readonly principal?: string },
  options: ScheduleOptions = {}
): LoanSchedule {
  const schedule: ScheduleTerms = disbursement
    ? { ...terms.schedule, expectedDisbursementDate: disbursement.date, principal: disbursement.principal ?? terms.schedule.principal }
    : terms.schedule;
  return generateSchedule(schedule, terms.charges, options);
}

/** The schedule's repayment periods as the kernel's installments: what falls due, by balance component. */
export function installmentsOf(schedule: LoanSchedule, currency: string): Installment[] {
  return schedule.periods.map((p) => ({
    number: p.period,
    fromDate: p.fromDate,
    dueDate: p.dueDate,
    components: {
      PRINCIPAL: Money.of(p.principal, currency),
      INTEREST: Money.of(p.interest, currency),
      FEE: Money.of(p.fee, currency),
      PENALTY: Money.of(p.penalty, currency)
    }
  }));
}
