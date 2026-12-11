/**
 * Overdue penalties (05-modules/charges.md BR-CHG-05, cob-jobs.md BR-COB-06), as Fineract [V] 1.9's
 * "apply charge to overdue loans" COB step (`LoanReadPlatformServiceImpl.retrieveAllOverdueInstallmentsForLoan`,
 * `LoanChargeWritePlatformServiceImpl.applyChargeToOverdueLoanInstallment`). Pure: what to apply on a COB
 * date, given what was applied before.
 *
 * - An instalment not settled draws the product's overdue charge once the COB date is at least its due date
 *   + `penalty-wait-period` days. With `backdate-penalties-enabled` off, only an instalment exactly that many
 *   days past due does (a missed date is not caught up).
 * - The penalty is dated `due date + grace-on-penalty-posting` (Fineract: start − max(1, wait + 1 − grace),
 *   start = due + wait + 1), so with no posting grace it falls in the overdue instalment's own period.
 * - A recurring charge (`feeInterval` and `feeFrequency`) adds an occurrence for each interval from the start
 *   date up to the COB date while the instalment stays unpaid; a one-off charge adds occurrence 1 only.
 *   Occurrences already applied are skipped, so a COB date run twice applies each once.
 * - Amount: flat, or a percentage of what is outstanding on the overdue instalment then (principal, principal
 *   + interest, or interest), within the charge's caps.
 * - Instalments added after maturity to carry penalties (`additional`) draw none (Fineract skips them as
 *   "recalculated interest component" instalments).
 */

import { currencyOf, type Money, type RoundingMode } from '../../../platform/money/index.js';
import type { Installment } from '../../../kernel/account/contract.js';
import { chargeAmount, type ChargeTerms } from '../charges/calculator.js';
import { outstandingOf } from './allocation.js';
import { installmentOutstanding } from './arrears.js';

export interface PenaltySettings {
  /** `penalty-wait-period`. */
  waitDays: number;
  /** `grace-on-penalty-posting`. */
  postingGraceDays: number;
  /** `backdate-penalties-enabled`. */
  backdate: boolean;
}

export interface OverdueCharge extends ChargeTerms {
  id: number;
  /** With `feeFrequency`, the charge recurs every `feeInterval` days (0), weeks (1), months (2) or years (3). */
  feeInterval?: number;
  feeFrequency?: number;
}

export interface PenaltyInstallment extends Installment {
  /** Added after maturity to carry penalties. */
  additional?: boolean;
}

export interface PlannedPenalty {
  /** The overdue instalment that drew it. */
  installment: number;
  occurrence: number;
  /** The penalty's date: the instalment period that holds it carries it. */
  chargeDate: string;
  amount: Money;
}

const DAY_MS = 86_400_000;
const plusDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Java's `LocalDate.plusMonths`: the same day of the month, or the month's last day when it has none. */
function plusMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** Fineract's `DefaultScheduledDateGenerator.getRepaymentPeriodDate` for a charge's fee frequency. */
export function nextOccurrence(date: string, frequency: number, interval: number): string {
  switch (frequency) {
    case 0:
      return plusDays(date, interval);
    case 1:
      return plusDays(date, 7 * interval);
    case 2:
      return plusMonths(date, interval);
    case 3:
      return plusMonths(date, 12 * interval);
    default:
      throw new RangeError(`Unknown fee frequency ${frequency}`);
  }
}

const key = (installment: number, occurrence: number) => `${installment}:${occurrence}`;

/**
 * The penalties to apply on `cobDate`. `applied` holds `installment:occurrence` for this charge's penalties
 * already applied to the loan.
 */
export function overduePenalties(input: {
  readonly installments: readonly PenaltyInstallment[];
  readonly cobDate: string;
  readonly charge: OverdueCharge;
  readonly settings: PenaltySettings;
  readonly applied: ReadonlySet<string>;
  readonly currency: string;
  /** The loan's currency digits and rounding (its schedule's). */
  readonly digits: number;
  readonly rounding: RoundingMode;
}): PlannedPenalty[] {
  const { cobDate, charge, settings, currency } = input;
  const wait = settings.waitDays;
  if (!Number.isInteger(wait) || wait < 0 || !Number.isInteger(settings.postingGraceDays) || settings.postingGraceDays < 0) {
    throw new RangeError('The penalty wait and posting grace must be whole numbers of days, 0 or more');
  }
  const recurring = charge.feeFrequency !== undefined && charge.feeInterval !== undefined && charge.feeInterval > 0;
  const diff = Math.max(1, wait + 1 - settings.postingGraceDays);
  const lastDrawing = plusDays(cobDate, -wait);
  const planned: PlannedPenalty[] = [];
  for (const installment of input.installments) {
    if (installment.additional) continue;
    if (installmentOutstanding(installment, currency).isZero()) continue;
    if (installment.dueDate > lastDrawing) continue;
    if (!settings.backdate && installment.dueDate !== lastDrawing) continue;

    const dates: Array<[number, string]> = [];
    let start = plusDays(installment.dueDate, wait + 1);
    if (!recurring) {
      dates.push([1, plusDays(start, -diff)]);
    } else {
      for (let n = 1; start <= cobDate; n += 1) {
        dates.push([n, plusDays(start, -diff)]);
        start = nextOccurrence(start, charge.feeFrequency!, charge.feeInterval!);
      }
    }
    const base = {
      principal: outstandingOf(installment, 'PRINCIPAL', currency),
      interest: outstandingOf(installment, 'INTEREST', currency)
    };
    for (const [occurrence, chargeDate] of dates) {
      if (input.applied.has(key(installment.number, occurrence))) continue;
      const amount = chargeAmount(charge, base, currencyOf(currency), input.rounding).roundToScale(input.digits, input.rounding);
      if (!amount.isPositive()) continue;
      planned.push({ installment: installment.number, occurrence, chargeDate, amount });
    }
  }
  return planned;
}

export const appliedKey = key;

/**
 * The instalment whose period holds `date` (the first one's from date included, as Fineract's
 * `LoanRepaymentScheduleProcessingWrapper`); undefined after the last due date.
 */
export function installmentHolding(installments: readonly PenaltyInstallment[], date: string): number | undefined {
  const sorted = [...installments].sort((a, b) => a.number - b.number);
  return sorted.find((i, index) => (index === 0 ? i.fromDate <= date : i.fromDate < date) && date <= i.dueDate)?.number;
}
