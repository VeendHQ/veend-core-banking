/**
 * Periodic accrual for loans under ACCRUAL_PERIODIC (processing §3; Fineract's "Add Periodic Accrual
 * Transactions" job).
 *
 * What a loan has accrued by a date is worked out from its installments alone:
 * - interest: each installment's interest pro rata over the days of its period elapsed by the date, rounded
 *   per installment to the currency (an installment past its due date has accrued all of it);
 * - fees and penalties: in full once their installment falls due.
 * An accrual run for (from, to] posts what was accrued by `to` less what was accrued by `from`. Because each
 * run is a difference of the same running total, the postings never drift from it: this is InterestMath's
 * rounding-remainder carry, with the running total recomputed rather than stored.
 *
 * [A version] Whether Fineract counts the accrual date itself as elapsed, and how it rounds, is checked by
 * the golden journal fixtures (G3).
 */

import { Money, type RoundingMode } from '../../../platform/money/index.js';
import type { Installment } from '../../../kernel/account/contract.js';
import { proRata } from '../../../kernel/interest/contract.js';
import { daysBetween } from '../../../kernel/schedule/contract.js';

export type AccruedComponents = Readonly<Record<'INTEREST' | 'FEE' | 'PENALTY', Money>>;

/** What the installments have accrued by the end of `date`. */
export function accruedToDate(installments: readonly Installment[], date: string, currency: string, rounding: RoundingMode): AccruedComponents {
  let interest = Money.zero(currency);
  let fee = Money.zero(currency);
  let penalty = Money.zero(currency);
  for (const installment of installments) {
    const due = installment.components;
    if (installment.dueDate <= date) {
      interest = interest.plus(due.INTEREST ?? Money.zero(currency));
      fee = fee.plus(due.FEE ?? Money.zero(currency));
      penalty = penalty.plus(due.PENALTY ?? Money.zero(currency));
      continue;
    }
    if (date <= installment.fromDate || !due.INTEREST || due.INTEREST.isZero()) continue;
    const whole = daysBetween(installment.fromDate, installment.dueDate);
    const part = daysBetween(installment.fromDate, date);
    const share = Money.of(proRata(due.INTEREST.amount, part, whole), currency).roundToScale(due.INTEREST.currency.digitsAfterDecimal, rounding);
    interest = interest.plus(share);
  }
  return { INTEREST: interest, FEE: fee, PENALTY: penalty };
}

/** The accrual for (from, to]: positive parts accrue, negative parts adjust (a reduced schedule). */
export function accrualBetween(
  installments: readonly Installment[],
  from: string,
  to: string,
  currency: string,
  rounding: RoundingMode
): AccruedComponents {
  if (to < from) throw new RangeError(`An accrual cannot run backwards, from ${from} to ${to}`);
  const before = accruedToDate(installments, from, currency, rounding);
  const after = accruedToDate(installments, to, currency, rounding);
  return { INTEREST: after.INTEREST.minus(before.INTEREST), FEE: after.FEE.minus(before.FEE), PENALTY: after.PENALTY.minus(before.PENALTY) };
}
