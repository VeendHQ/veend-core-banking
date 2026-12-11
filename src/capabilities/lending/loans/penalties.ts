/**
 * Overdue penalties by close of business (05-modules/charges.md BR-CHG-05, cob-jobs.md BR-COB-06), the
 * PENALTIES step (slot 30) of lending's COB. What to apply is the pure planner's (engine/penalties.ts);
 * this applies it to a loan:
 *
 * - The charge: the first overdue-instalment charge (time type 9) on the loan's product, as Fineract's
 *   `findFirst` over the product's charges. A product without one draws no penalties.
 * - Each penalty is recorded in `loan_overdue_charge` and added to the penalty due of the instalment whose
 *   period holds its date. A date after the last due date goes on an additional instalment (created after
 *   maturity, or extended to the new date), as Fineract's `addInstallmentIfPenaltyAppliedAfterLastDueDate`.
 * - The loan owes it from the COB date (a CHARGE_APPLIED event raises its PENALTY balance). Under
 *   ACCRUAL_UPFRONT and CASH the run books one accrual transaction (type 10) for the day's penalties, dated
 *   the COB date, which posts the income under upfront accrual (Fineract's charge-applied accrual); under
 *   ACCRUAL_PERIODIC the day's periodic accrual (slot 40) books them. [A version] Fineract dates the upfront
 *   accrual on the penalty's own date; the COB date keeps journals out of closed periods.
 * - Existing repayments are replayed against the new schedule (Fineract reprocesses the loan's
 *   transactions after adding a charge), so a penalty on an instalment paid in part is paid first where the
 *   strategy says so.
 * - Event `loan.overdue_charge_applied` per penalty.
 */

import { applyEvent } from '../../../kernel/account/contract.js';
import type { CobItemContext } from '../../../platform/cob/index.js';
import { CONFIGURATION, type Configuration } from '../../../platform/configuration/store.js';
import { Money } from '../../../platform/money/index.js';
import type { TxHandle } from '../../../platform/tx/index.js';
import { findCharge } from '../charges/store.js';
import { TIME_TYPE, type Charge } from '../charges/types.js';
import { overdueChargeEvent } from '../engine/events.js';
import { appliedKey, installmentHolding, overduePenalties, type PenaltySettings, type PlannedPenalty } from '../engine/penalties.js';
import { LOAN_STATUS } from '../engine/status.js';
import type { LoanTerms } from '../engine/terms.js';
import { findProduct } from '../products/store.js';
import { accountContext, actorOf } from './commands.js';
import { getLoan, insertTransaction, LOAN_TRANSACTION_TYPE, loanInstallments, type Loan, type StoredInstallment } from './store.js';
import { replayLoan } from './transactions.js';

/** The settings the PENALTIES step reads. */
export const PENALTY_SETTINGS = [CONFIGURATION.PENALTY_WAIT_PERIOD, CONFIGURATION.GRACE_ON_PENALTY_POSTING, CONFIGURATION.BACKDATE_PENALTIES_ENABLED] as const;

/** Fineract's defaults when a setting is missing; a disabled day count counts as 0. */
export function penaltySettings(settings: ReadonlyMap<string, Configuration>): PenaltySettings {
  const days = (name: string, fallback: number) => {
    const s = settings.get(name);
    if (!s) return fallback;
    return s.enabled ? (s.value ?? 0) : 0;
  };
  return {
    waitDays: days(CONFIGURATION.PENALTY_WAIT_PERIOD, 2),
    postingGraceDays: days(CONFIGURATION.GRACE_ON_PENALTY_POSTING, 0),
    backdate: settings.get(CONFIGURATION.BACKDATE_PENALTIES_ENABLED)?.enabled ?? true
  };
}

export interface OverdueChargeRecord {
  id: number;
  chargeId: number;
  installmentNumber: number;
  occurrence: number;
  chargeDate: string;
  appliedToInstallment: number;
  amount: Money;
  cobDate: string;
  accrualTransactionId?: number;
}

interface OverdueChargeRow {
  id: string;
  charge_id: string;
  installment_number: number;
  occurrence: number;
  charge_date: string;
  applied_to_installment: number;
  amount: string;
  cob_date: string;
  accrual_transaction_id: string | null;
}

/** The loan's active overdue penalties, oldest first. */
export async function loanOverdueCharges(tx: TxHandle, loanId: number, currency: string): Promise<OverdueChargeRecord[]> {
  const rows = await tx.query<OverdueChargeRow>(
    `SELECT id, charge_id, installment_number, occurrence, to_char(charge_date, 'YYYY-MM-DD') AS charge_date, applied_to_installment,
            amount::text AS amount, to_char(cob_date, 'YYYY-MM-DD') AS cob_date, accrual_transaction_id
       FROM loan_overdue_charge WHERE loan_id = $1 AND active ORDER BY id`,
    [loanId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    chargeId: Number(r.charge_id),
    installmentNumber: r.installment_number,
    occurrence: r.occurrence,
    chargeDate: r.charge_date,
    appliedToInstallment: r.applied_to_installment,
    amount: Money.fromDb(r.amount, currency),
    cobDate: r.cob_date,
    ...(r.accrual_transaction_id !== null ? { accrualTransactionId: Number(r.accrual_transaction_id) } : {})
  }));
}

/** Overdue penalties applied but not yet booked as income (ACCRUAL_PERIODIC: for the day's accrual). */
export async function unaccruedOverdueCharges(tx: TxHandle, loanId: number, currency: string): Promise<OverdueChargeRecord[]> {
  return (await loanOverdueCharges(tx, loanId, currency)).filter((c) => c.accrualTransactionId === undefined);
}

export async function markOverdueChargesAccrued(tx: TxHandle, ids: readonly number[], transactionId: number): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute('UPDATE loan_overdue_charge SET accrual_transaction_id = $2 WHERE id = ANY($1::bigint[])', [ids.map(String), transactionId]);
}

/**
 * Installments with the overdue penalties on them taken out: what the schedule itself makes due, for the
 * periodic accrual, which books overdue penalties when they are applied instead.
 */
export function withoutOverdueCharges<I extends StoredInstallment>(installments: readonly I[], charges: readonly OverdueChargeRecord[], currency: string): I[] {
  const by = new Map<number, Money>();
  for (const c of charges) by.set(c.appliedToInstallment, (by.get(c.appliedToInstallment) ?? Money.zero(currency)).plus(c.amount));
  return installments.map((i) => {
    const extra = by.get(i.number);
    if (!extra) return i;
    return { ...i, components: { ...i.components, PENALTY: (i.components.PENALTY ?? Money.zero(currency)).minus(extra) } };
  });
}

/** The product's overdue charge (Fineract: the first of its charges with time type 9). */
async function productOverdueCharge(tx: TxHandle, loan: Loan): Promise<Charge | undefined> {
  const product = await findProduct(tx, loan.productId);
  for (const id of product?.terms.charges ?? []) {
    const charge = await findCharge(tx, id);
    if (charge && charge.timeType === TIME_TYPE.OVERDUE_INSTALLMENT && charge.penalty) return charge;
  }
  return undefined;
}

/** Put `p` on the instalment holding its date, adding or extending the additional instalment after maturity. */
async function placePenalty(tx: TxHandle, loanId: number, installments: StoredInstallment[], p: PlannedPenalty): Promise<number> {
  let target = installmentHolding(installments, p.chargeDate);
  if (target === undefined) {
    const last = installments[installments.length - 1]!;
    if (last.additional) {
      await tx.execute('UPDATE loan_installment SET due_date = $3 WHERE loan_id = $1 AND number = $2', [loanId, last.number, p.chargeDate]);
      installments[installments.length - 1] = { ...last, dueDate: p.chargeDate };
      target = last.number;
    } else {
      target = last.number + 1;
      await tx.execute('INSERT INTO loan_installment (loan_id, number, from_date, due_date, additional) VALUES ($1, $2, $3, $4, true)', [
        loanId,
        target,
        last.dueDate,
        p.chargeDate
      ]);
      const zero = Money.zero(p.amount.currency.code);
      const none = { PRINCIPAL: zero, INTEREST: zero, FEE: zero, PENALTY: zero };
      installments.push({
        number: target,
        fromDate: last.dueDate,
        dueDate: p.chargeDate,
        components: none,
        paid: none,
        settled: { paid: none, waived: none, writtenOff: none },
        additional: true
      });
    }
  }
  await tx.execute('UPDATE loan_installment SET penalty_due = penalty_due + $3, completed_on = NULL WHERE loan_id = $1 AND number = $2', [loanId, target, p.amount.toDb()]);
  const index = installments.findIndex((i) => i.number === target);
  const at = installments[index]!;
  installments[index] = { ...at, components: { ...at.components, PENALTY: (at.components.PENALTY ?? Money.zero(p.amount.currency.code)).plus(p.amount) } };
  return target;
}

/** Step PENALTIES (slot 30). */
export async function applyOverduePenalties(ctx: CobItemContext): Promise<void> {
  const { tx, itemId, cobDate, commandId } = ctx;
  const loan = await getLoan(tx, itemId, { lock: true });
  const account = loan.account;
  if (account.status !== LOAN_STATUS.ACTIVE || !loan.disbursedOn) return;
  const charge = await productOverdueCharge(tx, loan);
  if (!charge || charge.currencyCode !== account.currency) return;
  const currency = account.currency;
  const applied = new Set((await loanOverdueCharges(tx, loan.id, currency)).filter((c) => c.chargeId === charge.id).map((c) => appliedKey(c.installmentNumber, c.occurrence)));
  const installments = await loanInstallments(tx, loan.id, currency);
  const { schedule } = (account.terms as LoanTerms);
  const planned = overduePenalties({
    installments,
    cobDate,
    charge: {
      id: charge.id,
      calculationType: charge.calculationType,
      amount: charge.amount,
      ...(charge.minCap !== undefined ? { minCap: charge.minCap } : {}),
      ...(charge.maxCap !== undefined ? { maxCap: charge.maxCap } : {}),
      ...(charge.feeInterval !== undefined ? { feeInterval: charge.feeInterval } : {}),
      ...(charge.feeFrequency !== undefined ? { feeFrequency: charge.feeFrequency } : {})
    },
    settings: penaltySettings(ctx.settings),
    applied,
    currency,
    digits: schedule.currency.digits,
    rounding: schedule.rounding
  }).sort((a, b) => (a.chargeDate < b.chargeDate ? -1 : a.chargeDate > b.chargeDate ? 1 : a.installment - b.installment || a.occurrence - b.occurrence));
  if (planned.length === 0) return;

  const total = Money.sum(planned.map((p) => p.amount), currency);
  // Upfront and cash books: one accrual transaction for the day's penalties (Fineract's charge-applied accrual).
  let accrualId: number | undefined;
  if (account.terms.accountingRule !== 'ACCRUAL_PERIODIC') {
    const outstanding = Money.sum([...loan.balances.entries()].filter(([c]) => c !== 'OVERPAYMENT').map(([, m]) => m), currency).plus(total);
    accrualId = await insertTransaction(tx, {
      loanId: loan.id,
      type: LOAN_TRANSACTION_TYPE.ACCRUAL,
      date: cobDate,
      amount: total,
      penalty: total,
      outstandingAfter: outstanding,
      commandId,
      createdBy: actorOf(ctx.principal)
    });
  }
  const source = accrualId !== undefined ? { type: 'LOAN_TRANSACTION', id: accrualId } : { type: 'LOAN', id: loan.id };
  for (const p of planned) {
    const target = await placePenalty(tx, loan.id, installments, p);
    await tx.execute(
      `INSERT INTO loan_overdue_charge (loan_id, charge_id, installment_number, occurrence, charge_date, applied_to_installment, amount, cob_date,
                                        accrual_transaction_id, command_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [loan.id, charge.id, p.installment, p.occurrence, p.chargeDate, target, p.amount.toDb(), cobDate, accrualId ?? null, commandId]
    );
    const current = await getLoan(tx, loan.id);
    await applyEvent<LoanTerms>(accountContext(ctx), account.ref, overdueChargeEvent(current.account, { amount: p.amount, date: cobDate, source }));
    ctx.emit({
      type: 'loan.overdue_charge_applied',
      aggregate: { type: 'loan', id: loan.id },
      data: { loanId: loan.id, chargeId: charge.id, installment: p.installment, occurrence: p.occurrence, chargeDate: p.chargeDate, appliedToInstallment: target, amount: p.amount.toDb() }
    });
  }
  await replayLoan(ctx, await getLoan(tx, loan.id, { lock: true }));
}
