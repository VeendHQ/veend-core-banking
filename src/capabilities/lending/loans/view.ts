/**
 * The loan read model's data (05-modules/loan-lifecycle.md FR-LN-10): everything `GET /loans/{id}` shows,
 * read in one lending transaction. The API shapes it as Fineract's `LoanAccountData`.
 */

import { Money } from '../../../platform/money/index.js';
import type { TxHandle } from '../../../platform/tx/index.js';
import { findClient, type Client } from '../../../kernel/clients/contract.js';
import { workingDayCalendar } from '../../../kernel/organisation/contract.js';
import type { ArrearsSettings } from '../engine/arrears.js';
import { loanSchedule } from '../engine/terms.js';
import { loanDelinquencySettings, openTag, type DelinquencyRange } from '../delinquency/store.js';
import { findProduct, type LoanProduct } from '../products/store.js';
import { findLoan, findLoanIds, LOAN_TRANSACTION_TYPE, loanInstallments, loanTransactions, type Loan, type LoanTransaction, type StoredInstallment } from './store.js';

export interface LoanView {
  loan: Loan;
  client: Client;
  product: LoanProduct;
  installments: StoredInstallment[];
  /** Fees due at disbursement: collected (REPAYMENT_AT_DISBURSEMENT) once disbursed, else as the schedule expects them. */
  disbursementFees: Money;
  /** Present when asked for: the loan's transactions, by date then as made. */
  transactions?: LoanTransaction[];
  /** Its product version's arrears tolerance and grace (`inArrearsTolerance`, `graceOnArrearsAgeing`). */
  arrearsSettings: ArrearsSettings;
  /** The delinquency range it is tagged with now, if any (Fineract's `delinquencyRange`). */
  delinquencyRange?: DelinquencyRange;
  /** The latest repayment standing, by date then as made (Fineract's `lastRepaymentDate` / `lastRepaymentAmount`). */
  lastRepayment?: { date: string; amount: Money };
}

export interface LoanViewOptions {
  transactions?: boolean;
}

/** The loan's view, or undefined when there is no such loan. */
export async function loanView(tx: TxHandle, id: number, options: LoanViewOptions = {}): Promise<LoanView | undefined> {
  const loan = await findLoan(tx, id);
  if (!loan) return undefined;
  const currency = loan.account.currency;
  const [client, product, installments, all, settings, tag] = await Promise.all([
    findClient(tx, loan.account.clientId),
    findProduct(tx, loan.productId),
    loanInstallments(tx, id, currency),
    loanTransactions(tx, id, currency),
    loanDelinquencySettings(tx, id),
    openTag(tx, id)
  ]);
  if (!client || !product) throw new Error(`Loan ${id} refers to a missing client or product`);
  let disbursementFees: Money;
  if (loan.disbursedOn !== undefined) {
    disbursementFees = Money.sum(
      all.filter((t) => t.type === LOAN_TRANSACTION_TYPE.REPAYMENT_AT_DISBURSEMENT && !t.reversed).map((t) => t.amount),
      currency
    );
  } else {
    const { schedule } = loan.account.terms;
    const expected = loanSchedule(loan.account.terms, undefined, { calendar: await workingDayCalendar(tx), applyHolidays: false });
    disbursementFees = Money.of(expected.disbursement.charges.toFixed(), currency).roundToScale(schedule.currency.digits, schedule.rounding);
  }
  const repayments = all.filter((t) => t.type === LOAN_TRANSACTION_TYPE.REPAYMENT && !t.reversed);
  const lastRepayment = repayments[repayments.length - 1];
  const arrearsSettings: ArrearsSettings = { tolerance: Money.of(settings?.tolerance ?? '0', currency), graceDays: settings?.graceDays ?? 0 };
  return {
    loan,
    client,
    product,
    installments,
    disbursementFees,
    arrearsSettings,
    ...(tag ? { delinquencyRange: tag.range } : {}),
    ...(lastRepayment ? { lastRepayment: { date: lastRepayment.date, amount: lastRepayment.amount } } : {}),
    ...(options.transactions ? { transactions: all } : {})
  };
}

/** Loan views by filter, newest first, with the number that match. */
export async function loanViews(
  tx: TxHandle,
  filter: { clientId?: number; externalId?: string; limit?: number; offset?: number }
): Promise<{ total: number; views: LoanView[] }> {
  const { total, ids } = await findLoanIds(tx, filter);
  const views: LoanView[] = [];
  for (const id of ids) {
    const view = await loanView(tx, id);
    if (view) views.push(view);
  }
  return { total, views };
}

/** The loan with this external id, if any. */
export async function loanIdByExternalId(tx: TxHandle, externalId: string): Promise<number | undefined> {
  const { ids } = await findLoanIds(tx, { externalId, limit: 1 });
  return ids[0];
}
