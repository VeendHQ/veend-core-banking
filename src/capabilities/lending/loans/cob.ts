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
 * - Step DUE (slot 10, FR-COB-08): `loan.installment_due` for each unsettled instalment of an active loan
 *   that falls due on the day after the COB date (the business day COB opens).
 * - Step ARREARS (slot 20, BR-COB-01..03): the loan's past-due and delinquent days, its delinquency range
 *   and tag history, as of the day after the COB date, as Fineract's COB step classifies by the business
 *   date (delinquency/classify.ts). Written-off and overpaid loans have their tag lifted.
 * - Loan commands name their loan for inline COB (`LOAN_COB`), so a loan behind the latest COB date is
 *   closed before the command runs.
 *
 * - Step PENALTIES (slot 30, charges BR-CHG-05): the product's overdue charge on instalments past due by
 *   `penalty-wait-period` days (loans/penalties.ts). Under ACCRUAL_PERIODIC the ACCRUAL step books the
 *   penalties applied since the last accrual with the day's interest; overdue penalties are left out of
 *   the schedule-based accrual, which would otherwise book them again when their instalment falls due.
 *
 * The other loan steps (NPA, invariants) follow in P4.
 */

import { COB_STEP_ORDER, cobRegistry, type CobItemContext } from '../../../platform/cob/index.js';
import { classificationDateFor, classifyLoan } from '../delinquency/classify.js';
import { snapshotLoans } from './snapshots.js';
import { installmentOutstanding } from '../engine/arrears.js';
import { Money } from '../../../platform/money/index.js';
import { listAccountIds, productEngines } from '../../../kernel/account/contract.js';
import type { LoanTerms } from '../engine/terms.js';
import { LOAN_STATUS } from '../engine/status.js';
import { applyEvent } from '../../../kernel/account/contract.js';
import { actorOf } from './commands.js';
import { checkLoanIntegrity, loanOnIntegrityHold, reportIntegrityHolds } from './integrity.js';
import { classifyNpa } from './npa.js';
import { applyOverduePenalties, loanOverdueCharges, markOverdueChargesAccrued, PENALTY_SETTINGS, withoutOverdueCharges } from './penalties.js';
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
  // Overdue penalties are booked when applied (below), not by their instalment's due date.
  const overdueCharges = await loanOverdueCharges(tx, loan.id, currency);
  const installments = withoutOverdueCharges(await loanInstallments(tx, loan.id, currency), overdueCharges, currency);
  const { event: scheduled } = productEngines.get<LoanTerms>('LOAN').accrue({ account, balances: loan.balances, installments, from, to: cobDate });
  const zero = Money.zero(currency);
  const parts: Record<string, Money> = { INTEREST: zero, FEE: zero, PENALTY: zero };
  for (const [k, v] of Object.entries(scheduled?.data ?? {})) parts[k] = Money.fromDb(String(v), currency);
  const pending = overdueCharges.filter((c) => c.accrualTransactionId === undefined);
  if (pending.length > 0) parts.PENALTY = (parts.PENALTY ?? zero).plus(Money.sum(pending.map((c) => c.amount), currency));
  if (Object.values(parts).every((m) => m.isZero())) return;
  const event = {
    type: 'ACCRUAL',
    valueDate: cobDate,
    source: { type: 'LOAN_ACCRUAL', id: loan.id },
    // On an NPA loan the interest goes to suspense, not income (loans/npa.ts).
    data: { ...Object.fromEntries(Object.entries(parts).map(([k, m]) => [k, m.toDb()])), ...(loan.npa ? { suspended: true } : {}) }
  };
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
  await markOverdueChargesAccrued(
    tx,
    pending.map((c) => c.id),
    id
  );
  await applyEvent<LoanTerms>(
    { tx, commandId, businessDate: ctx.businessDate, principal, emit: (e) => ctx.emit(e) },
    account.ref,
    { ...event, valueDate: cobDate, source: { type: 'LOAN_TRANSACTION', id } }
  );
}

/** Announce instalments falling due on the business day COB opens (FR-COB-08). */
export async function announceDueInstallments(ctx: CobItemContext): Promise<void> {
  const { tx, itemId } = ctx;
  const loan = await getLoan(tx, itemId);
  if (loan.account.status !== LOAN_STATUS.ACTIVE) return;
  const day = classificationDateFor(ctx.cobDate);
  for (const i of await loanInstallments(tx, loan.id, loan.account.currency)) {
    if (i.dueDate !== day) continue;
    const amount = installmentOutstanding(i, loan.account.currency);
    if (amount.isZero()) continue;
    ctx.emit({ type: 'loan.installment_due', aggregate: { type: 'loan', id: loan.id }, data: { loanId: loan.id, installment: i.number, dueDate: i.dueDate, amount: amount.toDb() } });
  }
}

/** Classify the loan's arrears as of the business day COB opens (BR-COB-01..03). */
export async function classifyLoanArrears(ctx: CobItemContext): Promise<void> {
  await classifyLoan(ctx, ctx.itemId, classificationDateFor(ctx.cobDate));
}

if (!cobRegistry.target('LOAN')) {
  cobRegistry.registerTarget({
    name: 'LOAN',
    capability: 'lending',
    eligible: (tx, cobDate, range) =>
      listAccountIds(tx, { kind: 'LOAN', statuses: COB_LOAN_STATUSES, activatedBy: cobDate, ...(range ? { fromId: range.fromId, toId: range.toId } : {}) }),
    // A loan on integrity hold is skipped until released (BR-COB-07; loans/integrity.ts).
    held: loanOnIntegrityHold
  });
  cobRegistry.registerStep({ target: 'LOAN', name: 'DUE', order: COB_STEP_ORDER.DUE, capability: 'lending', run: announceDueInstallments });
  cobRegistry.registerStep({ target: 'LOAN', name: 'ARREARS', order: COB_STEP_ORDER.ARREARS, capability: 'lending', run: classifyLoanArrears });
  cobRegistry.registerStep({
    target: 'LOAN',
    name: 'PENALTIES',
    order: COB_STEP_ORDER.PENALTIES,
    capability: 'lending',
    settings: PENALTY_SETTINGS,
    run: applyOverduePenalties
  });
  cobRegistry.registerStep({ target: 'LOAN', name: 'ACCRUAL', order: COB_STEP_ORDER.ACCRUAL, capability: 'lending', run: accrueLoan });
  cobRegistry.registerStep({ target: 'LOAN', name: 'NPA', order: COB_STEP_ORDER.NPA, capability: 'lending', run: classifyNpa });
  cobRegistry.registerStep({ target: 'LOAN', name: 'INVARIANTS', order: COB_STEP_ORDER.INVARIANTS, capability: 'lending', run: checkLoanIntegrity });
}
if (!cobRegistry.tenantSteps().some((s) => s.name === 'INTEGRITY_HOLDS')) {
  cobRegistry.registerTenantStep({ name: 'INTEGRITY_HOLDS', order: 80, capability: 'lending', run: reportIntegrityHolds });
}
// FR-COB-04: the per-loan report snapshot, after the loans are closed and before the trial-balance check.
if (!cobRegistry.tenantSteps().some((s) => s.name === 'REPORT_SNAPSHOTS')) {
  cobRegistry.registerTenantStep({ name: 'REPORT_SNAPSHOTS', order: 85, capability: 'lending', run: snapshotLoans });
}
