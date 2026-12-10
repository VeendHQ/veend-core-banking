/**
 * ChargeCalculator (05-modules/charges.md §7): pure, used by the schedule engine, loan creation and COB.
 *
 * - BR-CHG-01, as Fineract's `calculateInstallmentCharge`: FLAT is the amount itself. The percentage
 *   types take a base: PERCENT_OF_AMOUNT the principal (an installment's principal for an instalment fee,
 *   the approved principal at disbursement), PERCENT_OF_AMOUNT_AND_INTEREST principal plus interest,
 *   PERCENT_OF_INTEREST the interest, PERCENT_OF_DISBURSEMENT_AMOUNT the disbursed amount.
 * - BR-CHG-02: the caps apply to the computed percentage, and rounding comes last, to the currency's
 *   digits (and `inMultiplesOf`) with the product's rounding mode.
 * - Each call computes one amount independently, as Fineract does per installment, so remainders are
 *   never carried between installments (charges §12).
 */

import { Money, type Currency, type DecimalInput, type RoundingMode } from '../../../platform/money/index.js';
import { CALCULATION_TYPE, type ChargeCalculationType } from './types.js';

export interface ChargeTerms {
  calculationType: ChargeCalculationType;
  /** The flat amount, or the percentage (2 for 2%). */
  amount: DecimalInput;
  minCap?: DecimalInput;
  maxCap?: DecimalInput;
}

/** The amounts a percentage applies to. */
export interface ChargeBase {
  principal?: Money;
  interest?: Money;
  /** The disbursed amount (PERCENT_OF_DISBURSEMENT_AMOUNT); the principal when absent. */
  disbursement?: Money;
}

export class ChargeCalculationError extends Error {
  readonly name = 'ChargeCalculationError';
}

function baseFor(type: ChargeCalculationType, base: ChargeBase): Money {
  const need = (m: Money | undefined, what: string): Money => {
    if (!m) throw new ChargeCalculationError(`Calculation type ${type} needs the ${what}`);
    return m;
  };
  switch (type) {
    case CALCULATION_TYPE.PERCENT_OF_AMOUNT:
      return need(base.principal, 'principal');
    case CALCULATION_TYPE.PERCENT_OF_AMOUNT_AND_INTEREST:
      return need(base.principal, 'principal').plus(need(base.interest, 'interest'));
    case CALCULATION_TYPE.PERCENT_OF_INTEREST:
      return need(base.interest, 'interest');
    case CALCULATION_TYPE.PERCENT_OF_DISBURSEMENT_AMOUNT:
      return need(base.disbursement ?? base.principal, 'disbursed amount');
    default:
      throw new ChargeCalculationError(`Calculation type ${type} has no base`);
  }
}

/** The charge's amount in `currency`, rounded with `rounding`. */
export function chargeAmount(terms: ChargeTerms, base: ChargeBase, currency: Currency, rounding: RoundingMode): Money {
  if (terms.calculationType === CALCULATION_TYPE.FLAT) return Money.of(terms.amount, currency).round(rounding);
  let amount = baseFor(terms.calculationType, base).times(terms.amount).dividedBy(100);
  if (amount.currency.code !== currency.code) throw new ChargeCalculationError(`The base is in ${amount.currency.code}, the charge in ${currency.code}`);
  amount = Money.of(amount.amount, currency);
  if (terms.minCap !== undefined) amount = Money.max(amount, Money.of(terms.minCap, currency));
  if (terms.maxCap !== undefined) amount = Money.min(amount, Money.of(terms.maxCap, currency));
  return amount.round(rounding);
}
