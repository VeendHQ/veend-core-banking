/**
 * Lending's close of business (05-modules/cob-jobs.md FR-COB-02/03, BR-COB-05).
 *
 * - Target LOAN: active (300), overpaid (700) and written-off (601) loans activated on or before the COB
 *   date (FR-COB-02; written-off loans stay in for recovery tracking).
 * - Step ACCRUAL (slot 40): an active ACCRUAL_PERIODIC loan accrues its interest, fees and penalties from
 *   its last accrual (or its disbursement) through the COB date, as the LoanEngine's `accrue` computes them
 *   (InterestMath, through the schedule). It books one accrual transaction (type 10) on the COB date and
 *   its postings (Dr receivable, Cr income); nothing when there is nothing to accrue. A loan accrues at
 *   most once per date (a unique index), so a step run again for the date books nothing new.
 * - Loan commands name their loan for inline COB (`LOAN_COB`), so a loan behind the latest COB date is
 *   closed before the command runs.
 *
 * The other loan steps (due check, arrears, penalties, classification, NPA, invariants) follow in P4.
 */

import { COB_STEP_ORDER, cobRegistry, type CobItemContext } from '../../../platform/cob/index.js';
import { Money } from '../../../platform/money/index.js';
import { listAccountIds, productEngines } from '../../../kernel/account/contract.js';
import type { LoanTerms } from '../engine/terms.js';
import { LOAN_STATUS } from '../engine/status.js';
import { applyEvent } from '../../../kernel/account/contract.js';
import { actorOf } from './commands.js';
import { getLoan, insertTransaction, LOAN_TRANSACTION_TYPE, loanInstallments, loanTransactions } from './store.js';

/** Statuses COB closes (FR-COB-02). */
export const COB_LOAN_STATUSES = [LOAN_STATUS.ACTIVE, LOAN_STATUS.OVERPAID, LOAN_STATUS.WRITTEN_OFF] as const;

/** For loan command definitions: the loan inline COB closes first. */
export const LOAN_COB = { target: 'LOAN', itemId: (payload: { loanId?: number }) => payload.loanId } as const;

/** Accrue an active ACCRUAL_PERIODIC loan through the COB date (BR-COB-05). */
export async function accrueLoan(ctx: CobItemContext): Promise<void> {
  const { tx, itemId, cobDate, commandId, principal } = ctx;
  const loan = await getLoan(tx, itemId, { lock: true });
  const account = loan.account;
  if (account.status !== LOAN_STATUS.ACTIVE || account.terms.accountingRule !== 'ACCRUAL_PERIODIC' || !loan.disbursedOn) return;
  const currency = account.currency;
  const accruals = (await loanTransactions(tx, loan.id, currency)).filter((t) => t.type === LOAN_TRANSACTION_TYPE.ACCRUAL && !t.reversed);
  const from = accruals.reduce((latest, t) => (t.date > latest ? t.date : latest), loan.disbursedOn);
  if (cobDate <= from) return;
  const installments = await loanInstallments(tx, loan.id, currency);
  const { event } = productEngines.get<LoanTerms>('LOAN').accrue({ account, balances: loan.balances, installments, from, to: cobDate });
  if (!event) return;
  const parts = Object.fromEntries(Object.entries(event.data ?? {}).map(([k, v]) => [k, Money.fromDb(String(v), currency)]));
  const zero = Money.zero(currency);
  const amount = Money.sum(Object.values(parts), currency);
  const outstanding = Money.sum([...loan.balances.entries()].filter(([c]) => c !== 'OVERPAYMENT').map(([, m]) => m), currency);
  const id = await insertTransaction(tx, {
    loanId: loan.id,
    type: LOAN_TRANSACTION_TYPE.ACCRUAL,
    date: cobDate,
    amount,
    interest: parts.INTEREST ?? zero,
    fee: parts.FEE ?? zero,
    penalty: parts.PENALTY ?? zero,
    outstandingAfter: outstanding,
    commandId,
    createdBy: actorOf(principal)
  });
  await applyEvent<LoanTerms>(
    { tx, commandId, businessDate: ctx.businessDate, principal, emit: (e) => ctx.emit(e) },
    account.ref,
    { ...event, valueDate: cobDate, source: { type: 'LOAN_TRANSACTION', id } }
  );
}

if (!cobRegistry.target('LOAN')) {
  cobRegistry.registerTarget({
    name: 'LOAN',
    capability: 'lending',
    eligible: (tx, cobDate, range) =>
      listAccountIds(tx, { kind: 'LOAN', statuses: COB_LOAN_STATUSES, activatedBy: cobDate, ...(range ? { fromId: range.fromId, toId: range.toId } : {}) })
  });
  cobRegistry.registerStep({ target: 'LOAN', name: 'ACCRUAL', order: COB_STEP_ORDER.ACCRUAL, capability: 'lending', run: accrueLoan });
}
