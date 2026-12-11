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
  'REFUND'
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
      return owed.isZero() && overpaid.isZero() ? undefined : 'reopen';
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

/** Write-off: everything outstanding is written off and the loan closes as written off (601). */
export function writeOffEvent(account: LoanAccount, input: { readonly balances: Balances; readonly date: string; readonly source: Source }): AccountEvent {
  const movements = withoutZeros(Object.fromEntries(SCHEDULE_COMPONENTS.map((c) => [c, balanceOf(account, input.balances, c).negated()])));
  return { type: 'WRITEOFF', valueDate: input.date, source: input.source, transition: 'writeOff', movements };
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
