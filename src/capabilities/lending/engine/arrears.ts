/**
 * A loan's arrears as of a business date (05-modules/cob-jobs.md BR-COB-01/02), as Fineract 1.9's
 * `LoanDelinquencyDomainServiceImpl.getOverdueCollectionData` works them out:
 *
 * - An instalment is **overdue** when it is due before `asOf` and not settled. Settled means what is left
 *   on it is at most the product's arrears tolerance (`inArrearsTolerance`; Fineract's delinquency uses
 *   "obligations met", the same with the default tolerance 0). [A version]
 * - **Past-due days** = `asOf` − the oldest overdue instalment's due date, so an instalment due yesterday
 *   is 1 day past due.
 * - **Delinquent days** = past-due days − the product's `graceOnArrearsAgeing`, never below 0; the
 *   delinquency range is looked up by these, and the loan is overdue (BR-COB-02) when they are above 0.
 * - **Delinquent amount** = what is outstanding on the overdue instalments, by component.
 *
 * Pure: the COB arrears step, commands on a loan and `GET /loans/{id}` (Fineract's `delinquent`) all use it.
 */

import { Money } from '../../../platform/money/index.js';
import type { Installment } from '../../../kernel/account/contract.js';
import { outstandingOf, SCHEDULE_COMPONENTS, type ScheduleComponent } from './allocation.js';

export interface ArrearsSettings {
  /** What may stay unpaid on an instalment without it counting as overdue. */
  tolerance: Money;
  /** Days past due before a loan counts as delinquent. */
  graceDays: number;
}

export interface Arrears {
  /** The oldest overdue instalment's due date. */
  overdueSince?: string;
  pastDueDays: number;
  delinquentDays: number;
  /** `overdueSince` + the grace days: the day the loan became (or becomes) delinquent. */
  delinquentDate?: string;
  /** Outstanding on the overdue instalments, by component. */
  overdue: Readonly<Record<ScheduleComponent, Money>>;
  overdueAmount: Money;
  /** The first instalment not settled, overdue or not (Fineract's `possibleNextRepaymentDate`). */
  nextDueDate?: string;
}

const DAY_MS = 86_400_000;
const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
const plusDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** What is left on an instalment, all components. */
export function installmentOutstanding(installment: Installment, currency: string): Money {
  return Money.sum(
    SCHEDULE_COMPONENTS.map((c) => outstandingOf(installment, c, currency)),
    currency
  );
}

export function arrearsOf(installments: readonly Installment[], asOf: string, currency: string, settings: ArrearsSettings): Arrears {
  if (!Number.isInteger(settings.graceDays) || settings.graceDays < 0) throw new RangeError('graceDays must be a whole number of days, 0 or more');
  const zero = Money.zero(currency);
  const overdue: Record<ScheduleComponent, Money> = { PRINCIPAL: zero, INTEREST: zero, FEE: zero, PENALTY: zero };
  let overdueSince: string | undefined;
  let nextDueDate: string | undefined;
  for (const installment of installments) {
    const left = installmentOutstanding(installment, currency);
    if (left.isZero()) continue;
    nextDueDate ??= installment.dueDate;
    if (installment.dueDate >= asOf || !left.isGreaterThan(settings.tolerance)) continue;
    overdueSince ??= installment.dueDate;
    for (const c of SCHEDULE_COMPONENTS) overdue[c] = overdue[c].plus(outstandingOf(installment, c, currency));
  }
  const pastDueDays = overdueSince ? Math.max(0, dayNumber(asOf) - dayNumber(overdueSince)) : 0;
  return {
    ...(overdueSince ? { overdueSince, delinquentDate: plusDays(overdueSince, settings.graceDays) } : {}),
    pastDueDays,
    delinquentDays: Math.max(0, pastDueDays - settings.graceDays),
    overdue,
    overdueAmount: Money.sum(Object.values(overdue), currency),
    ...(nextDueDate ? { nextDueDate } : {})
  };
}

export interface DelinquencyRangeBand {
  id: number;
  classification: string;
  minimumAgeDays: number;
  maximumAgeDays?: number;
}

/**
 * The range of a bucket that holds `delinquentDays` (Fineract's `lookUpDelinquencyRange`): none at 0 days,
 * else the band whose minimum is at most the days and whose maximum (if any) is at least them.
 */
export function rangeFor<R extends DelinquencyRangeBand>(ranges: readonly R[], delinquentDays: number): R | undefined {
  if (delinquentDays <= 0) return undefined;
  return [...ranges]
    .sort((a, b) => a.minimumAgeDays - b.minimumAgeDays)
    .find((r) => r.minimumAgeDays <= delinquentDays && (r.maximumAgeDays === undefined || r.maximumAgeDays >= delinquentDays));
}

/** True when two bands share a day (Fineract refuses such a bucket: `error.msg.loan.delinquency.bucket.ages.overlaped`). */
export function overlaps(a: DelinquencyRangeBand, b: DelinquencyRangeBand): boolean {
  const aMax = a.maximumAgeDays ?? Number.POSITIVE_INFINITY;
  const bMax = b.maximumAgeDays ?? Number.POSITIVE_INFINITY;
  return Math.max(a.minimumAgeDays, b.minimumAgeDays) <= Math.min(aMax, bMax);
}
