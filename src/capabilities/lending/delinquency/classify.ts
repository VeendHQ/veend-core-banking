/**
 * Classify a loan's arrears as of a business date (05-modules/cob-jobs.md BR-COB-01..03, FR-COB-07/08),
 * as Fineract's `setLoanDelinquencyTag` does:
 *
 * - Works out the loan's past-due and delinquent days (engine/arrears.ts, with its product version's
 *   `inArrearsTolerance` and `graceOnArrearsAgeing`) and stores them in `loan_delinquency`.
 * - Looks the delinquent days up in the product's delinquency bucket. When the range changes, the open
 *   tag is lifted on `asOf` and a new one added on `asOf` (Fineract's tag history); `loan.delinquency_changed`
 *   is emitted with the previous and current range.
 * - Emits `loan.overdue` when the loan becomes delinquent (delinquent days go from 0 to above 0; BR-COB-02:
 *   on the transition only) and `loan.overdue_cleared` when it stops being.
 * - A loan that is not active (closed, overpaid, written off, or back to approved) has no arrears: its tag
 *   is lifted.
 * - Never back in time: a loan already classified as of a later date (a command while COB catches up on
 *   earlier dates) is left as it is.
 *
 * Called by the COB arrears step (as of the COB date + 1, the business date Fineract's step uses) and after
 * every command on a loan (as of the business date), so a payment lifts a range at once.
 */

import { addDays } from '../../../platform/business-date/index.js';
import { Money } from '../../../platform/money/index.js';
import type { OutboxEventInput } from '../../../platform/outbox/index.js';
import type { TxHandle } from '../../../platform/tx/index.js';
import { arrearsOf, rangeFor } from '../engine/arrears.js';
import { LOAN_STATUS } from '../engine/status.js';
import { getLoan, loanInstallments } from '../loans/store.js';
import { addTag, findBucket, findLoanDelinquency, liftTag, loanDelinquencySettings, openTag, saveLoanDelinquency, type DelinquencyRange, type LoanDelinquency } from './store.js';

export interface ClassifyContext {
  tx: TxHandle;
  commandId: number;
  emit(event: OutboxEventInput): void;
}

export interface Classified {
  pastDueDays: number;
  delinquentDays: number;
  range?: DelinquencyRange;
  /** True when the range changed. */
  changed: boolean;
}

const rangeRef = (r: DelinquencyRange | undefined) => (r ? { id: r.id, classification: r.classification } : null);

export async function classifyLoan(ctx: ClassifyContext, loanId: number, asOf: string): Promise<Classified> {
  const { tx } = ctx;
  const loan = await getLoan(tx, loanId);
  const currency = loan.account.currency;
  const settings = await loanDelinquencySettings(tx, loanId);
  if (!settings) throw new Error(`Loan ${loanId} has no product version`);
  const active = loan.account.status === LOAN_STATUS.ACTIVE && loan.disbursedOn !== undefined;
  const arrears = arrearsOf(active ? await loanInstallments(tx, loanId, currency) : [], asOf, currency, {
    tolerance: Money.of(settings.tolerance, currency),
    graceDays: settings.graceDays
  });
  const bucket = settings.bucketId !== undefined ? await findBucket(tx, settings.bucketId) : undefined;
  const range = bucket ? rangeFor(bucket.ranges, arrears.delinquentDays) : undefined;

  const before: LoanDelinquency | undefined = await findLoanDelinquency(tx, loanId, currency);
  if (before && before.asOf > asOf) {
    // Already classified as of a later day (a command while COB catches up on earlier dates): never go back.
    const current = before.rangeId !== undefined ? bucket?.ranges.find((r) => r.id === before.rangeId) : undefined;
    return { pastDueDays: before.pastDueDays, delinquentDays: before.delinquentDays, ...(current ? { range: current } : {}), changed: false };
  }
  const next: LoanDelinquency = {
    loanId,
    asOf,
    pastDueDays: arrears.pastDueDays,
    delinquentDays: arrears.delinquentDays,
    ...(arrears.overdueSince ? { overdueSince: arrears.overdueSince } : {}),
    overdue: arrears.overdue,
    ...(range ? { rangeId: range.id } : {})
  };
  // A loan never classified and with nothing past due needs no row.
  if (before || arrears.pastDueDays > 0) await saveLoanDelinquency(tx, next);

  const aggregate = { type: 'loan', id: loanId } as const;
  const wasDelinquent = (before?.delinquentDays ?? 0) > 0;
  if (!wasDelinquent && arrears.delinquentDays > 0) {
    ctx.emit({
      type: 'loan.overdue',
      aggregate,
      data: { loanId, asOf, overdueSince: arrears.overdueSince, delinquentDays: arrears.delinquentDays, overdueAmount: arrears.overdueAmount.toDb() }
    });
  } else if (wasDelinquent && arrears.delinquentDays === 0) {
    ctx.emit({ type: 'loan.overdue_cleared', aggregate, data: { loanId, asOf } });
  }

  const open = await openTag(tx, loanId);
  if ((open?.range.id ?? undefined) === (range?.id ?? undefined)) {
    return { pastDueDays: arrears.pastDueDays, delinquentDays: arrears.delinquentDays, ...(range ? { range } : {}), changed: false };
  }
  if (open) await liftTag(tx, open.id, asOf);
  if (range) await addTag(tx, loanId, range.id, asOf, ctx.commandId);
  ctx.emit({
    type: 'loan.delinquency_changed',
    aggregate,
    data: { loanId, asOf, previous: rangeRef(open?.range), current: rangeRef(range), delinquentDays: arrears.delinquentDays, pastDueDays: arrears.pastDueDays }
  });
  return { pastDueDays: arrears.pastDueDays, delinquentDays: arrears.delinquentDays, ...(range ? { range } : {}), changed: true };
}

/** The business date COB for `cobDate` classifies as of (Fineract's COB step uses the business date). */
export const classificationDateFor = (cobDate: string): string => addDays(cobDate, 1);
