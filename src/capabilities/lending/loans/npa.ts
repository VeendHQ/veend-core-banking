/**
 * Non-performing loans and interest in suspense (05-modules/cob-jobs.md BR-COB-04, FR-COB-09;
 * writeoff-provisioning.md BR-WO-04c).
 *
 * - The NPA flag, as Fineract [V] 1.9's "Update Non Performing Assets" job: an active loan is NPA while its
 *   oldest overdue instalment is more than its product's `overdueDaysForNPA` days past due, as of the day
 *   close of business classifies it for (the COB date + 1, as the arrears step). A product without
 *   `overdueDaysForNPA` has no NPA loans. The flag clears when the loan no longer qualifies (Fineract's
 *   `accountMovesOutOfNPAOnlyOnArrearsCompletion` is off; Fineract-Mod does not offer it). Step NPA (slot 60)
 *   sets it; event `loan.npa_changed`.
 * - Interest in suspense (accrual rules only): while a loan is NPA, every bit of interest it owes that was
 *   booked (its INTEREST_RECEIVABLE balance) is held in INTEREST_IN_SUSPENSE instead of income. The amount
 *   is reconciled to that target: on the day the loan becomes NPA (booked interest moved out of income), at
 *   each later close of business (a periodic accrual books straight into suspense), after every repayment,
 *   reversal, waiver or refund on it (collected interest goes back to income), and when it is cured
 *   (everything goes back). A write-off takes the suspended interest off the receivable against the
 *   suspense (loans/transactions.ts), so it is neither income nor a loss.
 * - The entries' source is `LOAN_INTEREST_SUSPENSE` (journal `transactionId` `LOAN_INTEREST_SUSPENSE-<loan id>`),
 *   and undoing the disbursement reverses them.
 */

import { applyEvent } from '../../../kernel/account/contract.js';
import { loanRoleBalances } from '../../../kernel/accounting/contract.js';
import { addDays } from '../../../platform/business-date/index.js';
import type { CobItemContext } from '../../../platform/cob/index.js';
import { Money } from '../../../platform/money/index.js';
import type { TxHandle } from '../../../platform/tx/index.js';
import { classificationDateFor } from '../delinquency/classify.js';
import { findLoanDelinquency } from '../delinquency/store.js';
import { interestSuspenseEvent } from '../engine/events.js';
import { LOAN_STATUS } from '../engine/status.js';
import type { LoanTerms } from '../engine/terms.js';
import { accountContext, type LoanWriteContext } from './commands.js';
import { getLoan, type Loan } from './store.js';

export const INTEREST_SUSPENSE_SOURCE = 'LOAN_INTEREST_SUSPENSE';

/**
 * Fineract's NPA test: the oldest overdue instalment (`overdueSince`) is more than `npaDays` days before
 * `asOf`. No NPA days, no NPA.
 */
export function isNonPerforming(input: { readonly overdueSince?: string; readonly asOf: string; readonly npaDays?: number }): boolean {
  if (input.npaDays === undefined || input.overdueSince === undefined) return false;
  return input.overdueSince < addDays(input.asOf, -input.npaDays);
}

/** The loan's product version's `overdueDaysForNPA`, when it has one. */
async function npaDaysOf(tx: TxHandle, loanId: number): Promise<number | undefined> {
  const [row] = await tx.query<{ days: number | null }>(
    `SELECT (v.terms ->> 'overdueDaysForNpa')::int AS days
       FROM loan l JOIN loan_product_version v ON v.product_id = l.product_id AND v.version = l.product_version
      WHERE l.id = $1`,
    [loanId]
  );
  return row?.days ?? undefined;
}

async function hasSuspenseAccount(tx: TxHandle, productId: number): Promise<boolean> {
  const [row] = await tx.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM loan_product_gl_mapping WHERE product_id = $1 AND role = 'INTEREST_IN_SUSPENSE' AND payment_type_id IS NULL AND charge_id IS NULL",
    [productId]
  );
  return Number(row!.n) > 0;
}

/**
 * Move the loan's interest in suspense to what it should be: its booked, unpaid interest while it is an
 * active NPA loan, nothing otherwise. Posts the difference on `date`; returns the amount now suspended.
 */
export async function syncInterestSuspense(ctx: LoanWriteContext, loanId: number, date: string): Promise<Money | undefined> {
  const { tx } = ctx;
  const loan = await getLoan(tx, loanId);
  const rule = loan.account.terms.accountingRule;
  if (rule !== 'ACCRUAL_PERIODIC' && rule !== 'ACCRUAL_UPFRONT') return undefined;
  const currency = loan.account.currency;
  const ledger = await loanRoleBalances(tx, loan.id, currency);
  const suspended = (ledger.get('INTEREST_IN_SUSPENSE') ?? Money.zero(currency)).negated();
  const receivable = Money.max(ledger.get('INTEREST_RECEIVABLE') ?? Money.zero(currency), Money.zero(currency));
  const target = loan.npa && loan.account.status === LOAN_STATUS.ACTIVE ? receivable : Money.zero(currency);
  const change = target.minus(suspended);
  if (change.isZero()) return suspended;
  if (!(await hasSuspenseAccount(tx, loan.account.productId))) {
    // A product made before INTEREST_IN_SUSPENSE was required: the loan is flagged, nothing is suspended,
    // and operations are told so they can map the account.
    ctx.emit({
      type: 'loan.interest_suspense_unmapped',
      aggregate: { type: 'loan', id: loan.id },
      data: { loanId: loan.id, productId: loan.account.productId, date, wouldSuspend: change.toDb() }
    });
    return suspended;
  }
  await applyEvent<LoanTerms>(accountContext(ctx), loan.account.ref, interestSuspenseEvent({ change, date, source: { type: INTEREST_SUSPENSE_SOURCE, id: loan.id } }));
  ctx.emit({
    type: 'loan.interest_suspense_changed',
    aggregate: { type: 'loan', id: loan.id },
    data: { loanId: loan.id, date, change: change.toDb(), suspended: target.toDb() }
  });
  return target;
}

/** Step NPA (slot 60): set or clear the flag as of the classification day, then reconcile the suspense. */
export async function classifyNpa(ctx: CobItemContext): Promise<void> {
  const { tx, itemId, cobDate } = ctx;
  const loan: Loan = await getLoan(tx, itemId, { lock: true });
  if (loan.account.status !== LOAN_STATUS.ACTIVE) return;
  const asOf = classificationDateFor(cobDate);
  const delinquency = await findLoanDelinquency(tx, loan.id, loan.account.currency);
  const npa = isNonPerforming({
    ...(delinquency?.overdueSince !== undefined ? { overdueSince: delinquency.overdueSince } : {}),
    asOf,
    npaDays: await npaDaysOf(tx, loan.id)
  });
  if (npa !== loan.npa) {
    await tx.execute('UPDATE loan SET npa = $2, npa_since = $3, updated_at = now() WHERE id = $1', [loan.id, npa, npa ? cobDate : null]);
    ctx.emit({
      type: 'loan.npa_changed',
      aggregate: { type: 'loan', id: loan.id },
      data: { loanId: loan.id, npa, date: cobDate, pastDueDays: delinquency?.pastDueDays ?? 0, ...(delinquency?.overdueSince ? { overdueSince: delinquency.overdueSince } : {}) }
    });
  }
  if (npa || loan.npa) await syncInterestSuspense(ctx, loan.id, cobDate);
}
