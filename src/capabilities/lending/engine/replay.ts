/**
 * Transaction replay (processing §2; 05-modules/loan-transactions.md FR-TXN-04, -06, -07, BR-TXN-06, -08).
 *
 * The loan's repayments, interest waivers and overpayment refunds are applied again from the start, in
 * `(value date, id)` order, over the installments as write-offs left them. The result is what each would
 * have done had they all arrived in value-date order, so arrival order never matters. Every new
 * transaction and every reversal goes through it; the lifecycle then posts only the difference against
 * what each transaction did before (delta postings).
 *
 * - A repayment is allocated by the loan's strategy; any excess goes to the overpayment held.
 * - A waiver takes interest off the installments in due-date order.
 * - A refund takes from the overpayment held.
 * A waiver or refund that no longer fits where the order puts it (a backdated repayment paid the interest
 * it waived, a reversal removed the overpayment it refunded) does what it can and reports a `shortfall`;
 * the lifecycle refuses such a change, so waivers and refunds never change amount.
 *
 * Replaying from the start gives the same result as replaying from the changed date D: a transaction's
 * effect depends only on those before it in the order.
 *
 * Pure: no I/O, no clock.
 */

import { Money } from '../../../platform/money/index.js';
import type { Installment } from '../../../kernel/account/contract.js';
import { allocateRepayment, outstandingOf, SCHEDULE_COMPONENTS, type ScheduleComponent } from './allocation.js';
import type { AllocationStrategyCode } from './terms.js';

export const REPLAY_PARTS = [...SCHEDULE_COMPONENTS, 'OVERPAYMENT'] as const;
export type ReplayPart = (typeof REPLAY_PARTS)[number];
export type Portions = Readonly<Record<ReplayPart, Money>>;

export const REPLAY_KINDS = ['REPAYMENT', 'WAIVE_INTEREST', 'REFUND'] as const;
export type ReplayKind = (typeof REPLAY_KINDS)[number];

export interface ReplayTransaction {
  readonly id: number;
  readonly date: string;
  readonly amount: Money;
  /** Default REPAYMENT. */
  readonly kind?: ReplayKind;
}

export interface ReplayedTransaction {
  readonly id: number;
  readonly kind: ReplayKind;
  /**
   * What it did, by part. A repayment: what it paid of each component, OVERPAYMENT for the excess held. A
   * waiver: INTEREST waived. A refund: OVERPAYMENT taken from what is held.
   */
  readonly portions: Portions;
  /** Principal still owed after it (Fineract's outstandingLoanBalance). */
  readonly outstandingAfter: Money;
  /** For a waiver or refund: the part of its amount that no longer fits (never set for a repayment). */
  readonly shortfall?: Money;
}

export interface ReplayedInstallment {
  readonly number: number;
  /** What repayments paid, by component. */
  readonly paid: Readonly<Record<ScheduleComponent, Money>>;
  /** What waivers waived, by component (interest only so far). */
  readonly waived: Readonly<Record<ScheduleComponent, Money>>;
  /**
   * The value date of the transaction that settled it (BR-TXN-08); null while anything is owed; undefined
   * when it was settled before any transaction (by write-offs), which keep their own date.
   */
  readonly completedOn?: string | null;
}

export interface Replay {
  /** In replay order. */
  readonly transactions: readonly ReplayedTransaction[];
  /** Installments settled before any transaction (by write-offs) keep their own completion date. */
  readonly installments: readonly ReplayedInstallment[];
  /** The value date of the transaction after which nothing was owed; undefined while something is. */
  readonly settledOn?: string;
  /** The value date from which nothing was owed and nothing held: the loan is closed; undefined otherwise. */
  readonly closedOn?: string;
  /** The overpayment held at the end. */
  readonly overpaid: Money;
}

/** Replay order (BR-TXN-06): by value date, then by booking sequence. */
export function replayOrder<T extends { readonly date: string; readonly id: number }>(a: T, b: T): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id;
}

const zeroParts = (currency: string): Record<ScheduleComponent, Money> =>
  Object.fromEntries(SCHEDULE_COMPONENTS.map((c) => [c, Money.zero(currency)])) as Record<ScheduleComponent, Money>;

const noPortions = (currency: string): Record<ReplayPart, Money> =>
  Object.fromEntries(REPLAY_PARTS.map((p) => [p, Money.zero(currency)])) as Record<ReplayPart, Money>;

/**
 * Replay `transactions` over `installments`. Each installment's `paid` must hold only what is settled other
 * than by these transactions (written off); their share is worked out here.
 */
export function replayTransactions(
  strategy: AllocationStrategyCode,
  installments: readonly Installment[],
  transactions: readonly ReplayTransaction[],
  currency: string
): Replay {
  const ordered = [...transactions].sort(replayOrder);
  const ids = new Set<number>();
  for (const t of ordered) {
    if (ids.has(t.id)) throw new RangeError(`Transaction ${t.id} is listed twice`);
    ids.add(t.id);
    if (t.amount.currency.code !== currency) throw new RangeError(`Transaction ${t.id} is in ${t.amount.currency.code}, not ${currency}`);
    if (!t.amount.isPositive()) throw new RangeError(`Transaction ${t.id} must be greater than zero`);
  }

  // The working state: what is settled on each installment, starting from write-offs.
  const state = installments.map((i) => ({
    number: i.number,
    dueDate: i.dueDate,
    fromDate: i.fromDate,
    components: i.components,
    settled: { ...zeroParts(currency), ...(i.paid ?? {}) } as Record<ScheduleComponent, Money>,
    paid: zeroParts(currency),
    waived: zeroParts(currency),
    completedOn: undefined as string | undefined
  }));
  const byDueDate = [...state].sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.number - b.number));
  const outstanding = (s: (typeof state)[number], c: ScheduleComponent) => outstandingOf({ ...s, paid: s.settled }, c, currency);
  const owedOn = (s: (typeof state)[number]) => SCHEDULE_COMPONENTS.reduce((sum, c) => sum.plus(outstanding(s, c)), Money.zero(currency));
  const owedInAll = () => state.reduce((sum, s) => sum.plus(owedOn(s)), Money.zero(currency));
  const settledAtStart = new Set(state.filter((s) => owedOn(s).isZero()).map((s) => s.number));

  let principalOwed = state.reduce((sum, s) => sum.plus(outstanding(s, 'PRINCIPAL')), Money.zero(currency));
  let held = Money.zero(currency);
  let settledOn: string | undefined;
  let closedOn: string | undefined;
  const replayed: ReplayedTransaction[] = [];

  const settle = (s: (typeof state)[number], date: string) => {
    if (s.completedOn === undefined && !settledAtStart.has(s.number) && owedOn(s).isZero()) s.completedOn = date;
  };

  for (const t of ordered) {
    const kind = t.kind ?? 'REPAYMENT';
    const portions = noPortions(currency);
    let shortfall: Money | undefined;
    if (kind === 'REPAYMENT') {
      const view: Installment[] = state.map((s) => ({ number: s.number, fromDate: s.fromDate, dueDate: s.dueDate, components: s.components, paid: s.settled }));
      const allocation = allocateRepayment(strategy, view, t.amount);
      for (const part of allocation.installments ?? []) {
        const s = state.find((x) => x.number === part.number)!;
        for (const [component, amount] of Object.entries(part.parts) as [ScheduleComponent, Money][]) {
          s.settled[component] = s.settled[component].plus(amount);
          s.paid[component] = s.paid[component].plus(amount);
        }
        settle(s, t.date);
      }
      for (const p of REPLAY_PARTS) portions[p] = allocation.parts[p];
      held = held.plus(allocation.parts.OVERPAYMENT);
    } else if (kind === 'WAIVE_INTEREST') {
      let left = t.amount;
      for (const s of byDueDate) {
        if (left.isZero()) break;
        const owed = outstanding(s, 'INTEREST');
        if (owed.isZero()) continue;
        const waived = Money.min(owed, left);
        s.settled.INTEREST = s.settled.INTEREST.plus(waived);
        s.waived.INTEREST = s.waived.INTEREST.plus(waived);
        left = left.minus(waived);
        settle(s, t.date);
      }
      portions.INTEREST = t.amount.minus(left);
      if (!left.isZero()) shortfall = left;
    } else {
      const refunded = Money.min(held, t.amount);
      held = held.minus(refunded);
      portions.OVERPAYMENT = refunded;
      const left = t.amount.minus(refunded);
      if (!left.isZero()) shortfall = left;
    }
    principalOwed = principalOwed.minus(portions.PRINCIPAL);
    const owed = owedInAll();
    if (settledOn === undefined && owed.isZero()) settledOn = t.date;
    const closedNow = owed.isZero() && held.isZero();
    if (closedNow && closedOn === undefined) closedOn = t.date;
    if (!closedNow) closedOn = undefined;
    replayed.push({ id: t.id, kind, portions, outstandingAfter: principalOwed, ...(shortfall ? { shortfall } : {}) });
  }

  return {
    transactions: replayed,
    installments: state.map((s) => ({
      number: s.number,
      paid: s.paid,
      waived: s.waived,
      ...(settledAtStart.has(s.number) ? {} : { completedOn: s.completedOn ?? null })
    })),
    ...(settledOn !== undefined ? { settledOn } : {}),
    ...(closedOn !== undefined ? { closedOn } : {}),
    overpaid: held
  };
}

/** Repayments only: `replayTransactions` with every transaction a REPAYMENT. */
export function replayRepayments(
  strategy: AllocationStrategyCode,
  installments: readonly Installment[],
  repayments: readonly ReplayTransaction[],
  currency: string
): Replay {
  return replayTransactions(strategy, installments, repayments.map((r) => ({ ...r, kind: 'REPAYMENT' as const })), currency);
}

/** `after - before`, part by part; zero parts are left out. */
export function portionsDelta(before: Portions, after: Portions): Partial<Record<ReplayPart, Money>> {
  const delta: Partial<Record<ReplayPart, Money>> = {};
  for (const part of REPLAY_PARTS) {
    const d = after[part].minus(before[part]);
    if (!d.isZero()) delta[part] = d;
  }
  return delta;
}

/** The balance movements a transaction's portions make (a refund takes OVERPAYMENT down). */
export function transactionMovements(kind: ReplayKind, portions: Partial<Record<ReplayPart, Money>>): Record<string, Money> {
  if (kind !== 'REFUND') return repaymentMovements(portions);
  const refunded = portions.OVERPAYMENT;
  return refunded === undefined || refunded.isZero() ? {} : { OVERPAYMENT: refunded.negated() };
}

/** The balance movements a repayment's portions make: each schedule component down, OVERPAYMENT up. */
export function repaymentMovements(portions: Partial<Record<ReplayPart, Money>>): Record<string, Money> {
  const movements: Record<string, Money> = {};
  for (const part of REPLAY_PARTS) {
    const p = portions[part];
    if (p === undefined || p.isZero()) continue;
    movements[part] = part === 'OVERPAYMENT' ? p : p.negated();
  }
  return movements;
}
