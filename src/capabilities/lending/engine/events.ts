/**
 * The loan events the lifecycle and transaction commands hand to the account kernel (`applyEvent`).
 *
 * Each builder is pure: from the account, its balances and installments it works out the status move, the
 * balance-component movements and the data the engine's `postingRequests` turns into journal entries. So
 * every loan change goes through the engine (roadmap: "every P3 lifecycle and transaction test passes
 * through the engine, not around it").
 *
 * Balance components are what the borrower owes, as Fineract's loan summary has them: PRINCIPAL, INTEREST,
 * FEE and PENALTY outstanding (due or not yet due), and OVERPAYMENT held for the borrower.
 */

import { Money } from '../../../platform/money/index.js';
import type { Account, AccountEvent, Allocation, Installment } from '../../../kernel/account/contract.js';
import type { LoanSchedule, ScheduleOptions } from '../../../kernel/schedule/contract.js';
import { accrualBetween } from './accrual.js';
import { allocateRepayment, SCHEDULE_COMPONENTS, type ScheduleComponent } from './allocation.js';
import { REPLAY_PARTS, transactionMovements, type Portions, type ReplayKind, type ReplayPart } from './replay.js';
import { LOAN_STATUS } from './status.js';
import { installmentsOf, loanSchedule, type LoanTerms } from './terms.js';

export type LoanAccount = Account<LoanTerms>;
export type Balances = ReadonlyMap<string, Money>;
type Source = AccountEvent['source'];

export const LOAN_EVENT_TYPES = [
  'APPROVE',
  'UNDO_APPROVAL',
  'REJECT',
  'WITHDRAW',
  'DISBURSEMENT',
  'UNDO_DISBURSAL',
  'REPAYMENT',
  'ACCRUAL',
  'WAIVE_INTEREST',
  'WRITEOFF',
  'UNDO_WRITEOFF',
  'RECOVERY',
  'REFUND',
  'REVERSAL',
  'REPAYMENT_REALLOCATED',
  'REALLOCATION',
  'SETTLEMENT',
  'CHARGE_APPLIED',
  'INTEREST_SUSPENSE'
] as const;
export type LoanEventType = (typeof LOAN_EVENT_TYPES)[number];

/** The data of a disbursement event: amounts as strings, so the event can be logged as it is. */
export interface DisbursementData {
  readonly principal: string;
  readonly disbursementFees: readonly { readonly chargeId: number; readonly amount: string }[];
  /** What ACCRUAL_UPFRONT recognises at disbursement: all scheduled interest, fees and penalties. */
  readonly upfront: Readonly<Record<'INTEREST' | 'FEE' | 'PENALTY', string>>;
}

export class LoanEventError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'LoanEventError';
  }
}

const zeroOf = (account: LoanAccount) => Money.zero(account.currency);
const balanceOf = (account: LoanAccount, balances: Balances, component: string) => balances.get(component) ?? zeroOf(account);

/** What the borrower owes in all: principal, interest, fees and penalties outstanding. */
export function totalOutstanding(account: LoanAccount, balances: Balances): Money {
  return SCHEDULE_COMPONENTS.reduce((sum, c) => sum.plus(balanceOf(account, balances, c)), zeroOf(account));
}

/**
 * The status move a money event leaves the loan needing (FR-LN-09, BR-LN-08): an active loan closes when
 * nothing is owed or overpaid and becomes overpaid when something is; a closed or overpaid loan that owes
 * again reopens; an overpaid loan whose overpayment is refunded closes.
 */
export function statusMoveAfter(account: LoanAccount, after: Balances): string | undefined {
  const owed = totalOutstanding(account, after);
  const overpaid = balanceOf(account, after, 'OVERPAYMENT');
  switch (account.status) {
    case LOAN_STATUS.ACTIVE:
      if (!owed.isZero()) return undefined;
      return overpaid.isZero() ? 'close' : 'overpay';
    case LOAN_STATUS.OVERPAID:
      if (!owed.isZero()) return 'reopen';
      return overpaid.isZero() ? 'settleOverpayment' : undefined;
    case LOAN_STATUS.CLOSED:
      if (!owed.isZero()) return 'reopen';
      // An undone refund: the overpayment is held again.
      return overpaid.isZero() ? undefined : 'reopenOverpaid';
    default:
      return undefined;
  }
}

function applied(balances: Balances, movements: Readonly<Record<string, Money>>): Map<string, Money> {
  const next = new Map(balances);
  for (const [component, delta] of Object.entries(movements)) next.set(component, (next.get(component) ?? delta.minus(delta)).plus(delta));
  return next;
}

function withoutZeros(movements: Record<string, Money>): Record<string, Money> {
  return Object.fromEntries(Object.entries(movements).filter(([, m]) => !m.isZero()));
}

/** A status move with no money: approve, undo approval, reject, withdraw. */
export function transitionEvent(
  type: 'APPROVE' | 'UNDO_APPROVAL' | 'REJECT' | 'WITHDRAW',
  input: { readonly date: string; readonly source: Source }
): AccountEvent {
  const transition = { APPROVE: 'approve', UNDO_APPROVAL: 'undoApproval', REJECT: 'reject', WITHDRAW: 'withdraw' }[type];
  return { type, valueDate: input.date, source: input.source, transition };
}

/**
 * Disbursement (FR-LN-05): regenerates the schedule from the actual date and amount (BR-LN-06), books what
 * the borrower now owes, and collects the disbursement fees from the payout. Returns the new schedule for
 * the lifecycle to store.
 */
export function disbursementEvent(
  account: LoanAccount,
  input: {
    readonly date: string;
    readonly principal?: Money;
    readonly paymentTypeId?: number;
    readonly source: Source;
    /** The tenant's working days, as the schedule was calculated with them. */
    readonly options?: ScheduleOptions;
  }
): { readonly event: AccountEvent; readonly schedule: LoanSchedule; readonly installments: Installment[] } {
  const approved = Money.of(account.terms.schedule.principal, account.currency);
  const principal = input.principal ?? approved;
  if (!principal.isPositive()) throw new LoanEventError('error.msg.loan.disbursal.amount.not.positive', 'The disbursed amount must be greater than zero');
  if (principal.isGreaterThan(approved)) {
    throw new LoanEventError('error.msg.loan.disbursal.amount.exceeds.approved', 'The disbursed amount cannot exceed the approved principal');
  }
  const schedule = loanSchedule(account.terms, { date: input.date, principal: principal.amount.toFixed() }, input.options);
  const rounding = account.terms.schedule.rounding;
  const fees = schedule.disbursement.chargeAmounts
    .map((c) => ({ chargeId: c.chargeId, amount: Money.of(c.amount, account.currency).roundToScale(principal.currency.digitsAfterDecimal, rounding) }))
    .filter((c) => !c.amount.isZero());
  const feesPaid = Money.sum(
    fees.map((f) => f.amount),
    account.currency
  );
  const scheduledFees = Money.of(schedule.totalFeeChargesCharged, account.currency).minus(feesPaid);
  const interest = Money.of(schedule.totalInterestCharged, account.currency);
  const penalties = Money.of(schedule.totalPenaltyChargesCharged, account.currency);
  const data: DisbursementData = {
    principal: principal.toDb(),
    disbursementFees: fees.map((f) => ({ chargeId: f.chargeId, amount: f.amount.toDb() })),
    upfront: { INTEREST: interest.toDb(), FEE: scheduledFees.toDb(), PENALTY: penalties.toDb() }
  };
  const event: AccountEvent = {
    type: 'DISBURSEMENT',
    valueDate: input.date,
    source: input.source,
    transition: 'disburse',
    movements: withoutZeros({ PRINCIPAL: principal, INTEREST: interest, FEE: scheduledFees, PENALTY: penalties }),
    ...(input.paymentTypeId !== undefined ? { paymentTypeId: input.paymentTypeId } : {}),
    data: data as unknown as Record<string, unknown>
  };
  return { event, schedule, installments: installmentsOf(schedule, account.currency) };
}

/**
 * Undo disbursal (FR-LN-06): back to approved, owing nothing. The lifecycle reverses the disbursement's
 * journal entries itself (posting engine `reverse`), so this event posts nothing.
 */
export function undoDisbursalEvent(account: LoanAccount, input: { readonly balances: Balances; readonly date: string; readonly source: Source }): AccountEvent {
  if (!balanceOf(account, input.balances, 'OVERPAYMENT').isZero()) {
    throw new LoanEventError('error.msg.loan.undo.disbursal.overpaid', 'Reverse the repayments before undoing the disbursal');
  }
  const movements = withoutZeros(Object.fromEntries(SCHEDULE_COMPONENTS.map((c) => [c, balanceOf(account, input.balances, c).negated()])));
  return { type: 'UNDO_DISBURSAL', valueDate: input.date, source: input.source, transition: 'undoDisbursal', movements };
}

/**
 * A repayment (FR-TXN-01, FR-TXN-03): allocated over the installments by the loan's strategy, any excess
 * held as overpayment, and the status moved if the loan is now settled or overpaid.
 */
export function repaymentEvent(
  account: LoanAccount,
  input: {
    readonly balances: Balances;
    readonly installments: readonly Installment[];
    readonly amount: Money;
    readonly date: string;
    readonly paymentTypeId?: number;
    readonly source: Source;
  }
): { readonly event: AccountEvent; readonly allocation: Allocation } {
  if (account.status !== LOAN_STATUS.ACTIVE && account.status !== LOAN_STATUS.OVERPAID) {
    throw new LoanEventError('error.msg.loan.repayment.not.allowed', `A loan with status ${account.status} cannot take a repayment`);
  }
  const allocation = allocateRepayment(account.terms.strategy, input.installments, input.amount);
  const movements: Record<string, Money> = withoutZeros({
    ...Object.fromEntries(SCHEDULE_COMPONENTS.map((c: ScheduleComponent) => [c, allocation.parts[c].negated()])),
    OVERPAYMENT: allocation.parts.OVERPAYMENT
  });
  const transition = statusMoveAfter(account, applied(input.balances, movements));
  const event: AccountEvent = {
    type: 'REPAYMENT',
    valueDate: input.date,
    source: input.source,
    movements,
    ...(transition !== undefined ? { transition } : {}),
    ...(input.paymentTypeId !== undefined ? { paymentTypeId: input.paymentTypeId } : {})
  };
  return { event, allocation };
}

/**
 * A repayment, interest waiver or overpayment refund as the replay worked it out (FR-TXN-04, -06, -07):
 * moves the balances and posts the portions (REPAYMENT, WAIVE_INTEREST or REFUND postings). The status
 * move, if any, comes after every replayed change (`settlementEvent`). The command checks the loan may take
 * it (BR-TXN-03): an adjustment books a repayment on a closed loan its reversal reopens.
 */
export function allocatedTransactionEvent(input: {
  readonly kind: ReplayKind;
  readonly portions: Portions;
  readonly date: string;
  readonly paymentTypeId?: number;
  readonly source: Source;
}): AccountEvent {
  return {
    type: input.kind,
    valueDate: input.date,
    source: input.source,
    movements: transactionMovements(input.kind, input.portions),
    ...(input.paymentTypeId !== undefined ? { paymentTypeId: input.paymentTypeId } : {})
  };
}

/**
 * A transaction reversed (FR-TXN-05): what it did is undone on the balances. Posts nothing: the lifecycle
 * reverses the transaction's journal entries, its adjustments included, so the reversal mirrors exactly
 * what was posted.
 */
export function transactionReversalEvent(input: { readonly kind: ReplayKind; readonly portions: Portions; readonly date: string; readonly source: Source }): AccountEvent {
  const movements = Object.fromEntries(Object.entries(transactionMovements(input.kind, input.portions)).map(([c, m]) => [c, m.negated()]));
  return { type: 'REVERSAL', valueDate: input.date, source: input.source, movements };
}

/**
 * The difference a replay made to one repayment's allocation, as postings only (processing §2 step 3):
 * the parts that grew post as REPAYMENT, the parts that shrank as REPAYMENT_ADJUSTMENT. Dated on the
 * repayment and sourced to it, so reversing the repayment reverses the adjustment too. The balances move
 * once for all repayments (`reallocationEvent`).
 */
export function reallocatedRepaymentEvent(input: {
  readonly delta: Partial<Record<ReplayPart, Money>>;
  readonly date: string;
  readonly paymentTypeId?: number;
  readonly source: Source;
}): AccountEvent {
  const data = Object.fromEntries(REPLAY_PARTS.filter((p) => input.delta[p] !== undefined).map((p) => [p, input.delta[p]!.toDb()]));
  return {
    type: 'REPAYMENT_REALLOCATED',
    valueDate: input.date,
    source: input.source,
    data,
    ...(input.paymentTypeId !== undefined ? { paymentTypeId: input.paymentTypeId } : {})
  };
}

/** The balances' net move from re-allocated repayments (their postings are `reallocatedRepaymentEvent`). */
export function reallocationEvent(input: { readonly movements: Readonly<Record<string, Money>>; readonly date: string; readonly source: Source }): AccountEvent {
  return { type: 'REALLOCATION', valueDate: input.date, source: input.source, movements: withoutZeros({ ...input.movements }) };
}

/**
 * The status move the balances now call for (close, overpay, reopen, settle or restore the overpayment),
 * or undefined. Dated on the transaction that brought it about (BR-TXN-08): a close on the one from which
 * nothing was owed or held (`closedOn`), an overpayment on the one that settled what was owed
 * (`settledOn`); a reopen on `date`.
 */
export function settlementEvent(
  account: LoanAccount,
  input: { readonly balances: Balances; readonly settledOn?: string; readonly closedOn?: string; readonly date: string; readonly source: Source }
): AccountEvent | undefined {
  const transition = statusMoveAfter(account, input.balances);
  if (transition === undefined) return undefined;
  const on: Record<string, string | undefined> = {
    close: input.closedOn ?? input.settledOn,
    settleOverpayment: input.closedOn,
    overpay: input.settledOn
  };
  return { type: 'SETTLEMENT', valueDate: on[transition] ?? input.date, source: input.source, transition };
}

/** Periodic accrual for (from, to] under ACCRUAL_PERIODIC; undefined when there is nothing to accrue. */
export function accrualEvent(
  account: LoanAccount,
  input: { readonly installments: readonly Installment[]; readonly from: string; readonly to: string; readonly source: Source }
): AccountEvent | undefined {
  if (account.terms.accountingRule !== 'ACCRUAL_PERIODIC') return undefined;
  const parts = accrualBetween(input.installments, input.from, input.to, account.currency, account.terms.schedule.rounding);
  if (Object.values(parts).every((m) => m.isZero())) return undefined;
  return {
    type: 'ACCRUAL',
    valueDate: input.to,
    source: input.source,
    data: Object.fromEntries(Object.entries(parts).map(([k, m]) => [k, m.toDb()]))
  };
}

/**
 * An overdue penalty applied by close of business (charges BR-CHG-05): the borrower owes `amount` more
 * penalty. Under ACCRUAL_UPFRONT it is booked as income now (Fineract's charge-applied accrual); under
 * ACCRUAL_PERIODIC the day's periodic accrual books it; under CASH nothing posts until it is paid.
 */
export function overdueChargeEvent(account: LoanAccount, input: { readonly amount: Money; readonly date: string; readonly source: Source }): AccountEvent {
  if (account.status !== LOAN_STATUS.ACTIVE) throw new LoanEventError('error.msg.loan.charge.not.active', 'Only an active loan can be charged an overdue penalty');
  if (!input.amount.isPositive()) throw new LoanEventError('error.msg.loan.charge.amount.not.positive', 'The penalty must be greater than zero');
  return { type: 'CHARGE_APPLIED', valueDate: input.date, source: input.source, movements: { PENALTY: input.amount }, data: { PENALTY: input.amount.toDb() } };
}

/**
 * Interest in suspense (writeoff-provisioning BR-WO-04c): `change` more (positive) or less (negative)
 * booked interest held in INTEREST_IN_SUSPENSE instead of income. The borrower owes the same, so nothing
 * moves; only the accrual rules post it.
 */
export function interestSuspenseEvent(input: { readonly change: Money; readonly date: string; readonly source: Source }): AccountEvent {
  if (input.change.isZero()) throw new LoanEventError('error.msg.loan.interest.suspense.no.change', 'The interest in suspense does not change');
  return { type: 'INTEREST_SUSPENSE', valueDate: input.date, source: input.source, data: { INTEREST: input.change.toDb() } };
}

/** Interest waiver (FR-TXN-07): the borrower no longer owes `amount` of interest. */
export function waiveInterestEvent(
  account: LoanAccount,
  input: { readonly balances: Balances; readonly amount: Money; readonly date: string; readonly source: Source }
): AccountEvent {
  if (account.status !== LOAN_STATUS.ACTIVE) throw new LoanEventError('error.msg.loan.waive.interest.not.allowed', 'Only an active loan can have interest waived');
  if (!input.amount.isPositive()) throw new LoanEventError('error.msg.loan.waive.interest.amount.not.positive', 'The waived amount must be greater than zero');
  if (input.amount.isGreaterThan(balanceOf(account, input.balances, 'INTEREST'))) {
    throw new LoanEventError('error.msg.loan.waive.interest.amount.exceeds.outstanding', 'The waived amount cannot exceed the interest outstanding');
  }
  const movements = { INTEREST: input.amount.negated() };
  const transition = statusMoveAfter(account, applied(input.balances, movements));
  return { type: 'WAIVE_INTEREST', valueDate: input.date, source: input.source, movements, ...(transition !== undefined ? { transition } : {}) };
}

/**
 * Write-off (FR-TXN; decided 2026-12-11, option (a)): the loan owes nothing more and closes as written off
 * (601). Everything outstanding comes off the balances; the loss posted is the principal plus only the
 * interest, fees and penalties that were booked and are unpaid (`booked`: what the loan's receivable roles
 * hold). Under ACCRUAL_PERIODIC, interest not yet accrued was never income, so it is dropped without a
 * posting; under ACCRUAL_UPFRONT all of it was booked at disbursement; under CASH only principal posts.
 * Without `booked`, everything outstanding is posted (accrual-upfront books, where the two are equal).
 */
export function writeOffEvent(
  account: LoanAccount,
  input: {
    readonly balances: Balances;
    readonly date: string;
    readonly source: Source;
    readonly booked?: Readonly<Partial<Record<'INTEREST' | 'FEE' | 'PENALTY', Money>>>;
    /** Booked interest held in suspense (BR-WO-04c): taken off the receivable against the suspense, not a loss. */
    readonly suspended?: Money;
  }
): AccountEvent {
  if (account.status !== LOAN_STATUS.ACTIVE) throw new LoanEventError('error.msg.loan.writeoff.not.allowed', 'Only an active loan can be written off');
  const movements = withoutZeros(Object.fromEntries(SCHEDULE_COMPONENTS.map((c) => [c, balanceOf(account, input.balances, c).negated()])));
  const data =
    input.booked === undefined
      ? undefined
      : Object.fromEntries(
          (['INTEREST', 'FEE', 'PENALTY'] as const).map((c) => {
            const owed = balanceOf(account, input.balances, c);
            const booked = input.booked![c] ?? zeroOf(account);
            // Never more than is owed, never below zero (a receivable can only hold what was booked).
            return [c, Money.max(Money.min(booked, owed), zeroOf(account))];
          })
        );
  // Suspended interest is part of what was booked; only the rest of the booked interest is a loss.
  const suspended = data ? Money.max(Money.min(input.suspended ?? zeroOf(account), data.INTEREST!), zeroOf(account)) : zeroOf(account);
  if (data) data.INTEREST = data.INTEREST!.minus(suspended);
  const posted = data ? Object.fromEntries(Object.entries(data).map(([c, m]) => [c, m.toDb()])) : undefined;
  return {
    type: 'WRITEOFF',
    valueDate: input.date,
    source: input.source,
    transition: 'writeOff',
    movements,
    ...(posted ? { data: { posted, ...(suspended.isPositive() ? { suspended: suspended.toDb() } : {}) } } : {})
  };
}

/**
 * Undo a write-off: the loan owes again what the write-off took off, and is active. Posts nothing: the
 * lifecycle reverses the write-off's journal entries.
 */
export function undoWriteOffEvent(input: { readonly writtenOff: Readonly<Partial<Record<ScheduleComponent, Money>>>; readonly date: string; readonly source: Source }): AccountEvent {
  const movements: Record<string, Money> = {};
  for (const c of SCHEDULE_COMPONENTS) {
    const m = input.writtenOff[c];
    if (m !== undefined && !m.isZero()) movements[c] = m;
  }
  return { type: 'UNDO_WRITEOFF', valueDate: input.date, source: input.source, transition: 'undoWriteOff', movements };
}

/**
 * A recovery payment on a written-off loan (writeoff-provisioning FR-WO-03): money collected after the
 * write-off is income from recovery. The loan owes nothing and stays written off, so nothing moves.
 */
export function recoveryEvent(
  account: LoanAccount,
  input: { readonly amount: Money; readonly date: string; readonly paymentTypeId?: number; readonly source: Source }
): AccountEvent {
  if (account.status !== LOAN_STATUS.WRITTEN_OFF) {
    throw new LoanEventError('error.msg.loan.account.is.not.written.off', 'Recovery repayments may only be made on loans which are written off');
  }
  if (!input.amount.isPositive()) throw new LoanEventError('error.msg.loan.recovery.amount.not.positive', 'The recovery must be greater than zero');
  return {
    type: 'RECOVERY',
    valueDate: input.date,
    source: input.source,
    data: { amount: input.amount.toDb() },
    ...(input.paymentTypeId !== undefined ? { paymentTypeId: input.paymentTypeId } : {})
  };
}

/** Refund of an overpayment (FR-TXN-06): pays `amount` back; refunding all of it closes the loan. */
export function refundEvent(
  account: LoanAccount,
  input: { readonly balances: Balances; readonly amount: Money; readonly date: string; readonly paymentTypeId?: number; readonly source: Source }
): AccountEvent {
  if (account.status !== LOAN_STATUS.OVERPAID) throw new LoanEventError('error.msg.loan.refund.not.allowed', 'Only an overpaid loan can be refunded');
  if (!input.amount.isPositive()) throw new LoanEventError('error.msg.loan.refund.amount.not.positive', 'The refund must be greater than zero');
  if (input.amount.isGreaterThan(balanceOf(account, input.balances, 'OVERPAYMENT'))) {
    throw new LoanEventError('error.msg.loan.refund.amount.exceeds.overpaid', 'The refund cannot exceed the overpaid amount');
  }
  const movements = { OVERPAYMENT: input.amount.negated() };
  const transition = statusMoveAfter(account, applied(input.balances, movements));
  return {
    type: 'REFUND',
    valueDate: input.date,
    source: input.source,
    movements,
    ...(transition !== undefined ? { transition } : {}),
    ...(input.paymentTypeId !== undefined ? { paymentTypeId: input.paymentTypeId } : {})
  };
}
