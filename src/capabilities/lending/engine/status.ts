/**
 * Loan statuses: Fineract's codes (`LoanStatus`, [V] fineract-core LoanStatus.java:28-39) and the moves
 * between them (05-modules/loan-lifecycle.md §4, BR-LN-01; loan-transactions.md BR-TXN-03).
 *
 * Refusal codes follow the spec's pattern (`error.msg.loan.disbursal.not.allowed`); the exact codes of the
 * pinned Fineract release are [A version] until D12.
 */

import type { StatusMachine } from '../../../kernel/account/contract.js';

export const LOAN_STATUS = Object.freeze({
  SUBMITTED: 100,
  APPROVED: 200,
  ACTIVE: 300,
  WITHDRAWN: 400,
  REJECTED: 500,
  CLOSED: 600,
  WRITTEN_OFF: 601,
  OVERPAID: 700
} as const);

export type LoanStatusCode = (typeof LOAN_STATUS)[keyof typeof LOAN_STATUS];

/** Fineract's `status` enum option for each code, as `GET /loans/{id}` shows it. [A version] the display values. */
export const LOAN_STATUS_ENUM: Readonly<Record<LoanStatusCode, { code: string; value: string }>> = Object.freeze({
  100: { code: 'loanStatusType.submitted.and.pending.approval', value: 'Submitted and pending approval' },
  200: { code: 'loanStatusType.approved', value: 'Approved' },
  300: { code: 'loanStatusType.active', value: 'Active' },
  400: { code: 'loanStatusType.withdrawn.by.client', value: 'Withdrawn by applicant' },
  500: { code: 'loanStatusType.rejected', value: 'Rejected' },
  600: { code: 'loanStatusType.closed.obligations.met', value: 'Closed (obligations met)' },
  601: { code: 'loanStatusType.closed.written.off', value: 'Closed (written off)' },
  700: { code: 'loanStatusType.overpaid', value: 'Overpaid' }
});

const { SUBMITTED, APPROVED, ACTIVE, WITHDRAWN, REJECTED, CLOSED, WRITTEN_OFF, OVERPAID } = LOAN_STATUS;

export const LOAN_STATUS_MACHINE: StatusMachine = Object.freeze({
  initial: SUBMITTED,
  transitions: Object.freeze({
    approve: { from: [SUBMITTED], to: APPROVED, refusal: 'error.msg.loan.approval.not.allowed' },
    undoApproval: { from: [APPROVED], to: SUBMITTED, refusal: 'error.msg.loan.undo.approval.not.allowed' },
    reject: { from: [SUBMITTED], to: REJECTED, closes: true, refusal: 'error.msg.loan.reject.not.allowed' },
    withdraw: { from: [SUBMITTED], to: WITHDRAWN, closes: true, refusal: 'error.msg.loan.withdraw.not.allowed' },
    disburse: { from: [APPROVED], to: ACTIVE, activates: true, refusal: 'error.msg.loan.disbursal.not.allowed' },
    undoDisbursal: { from: [ACTIVE], to: APPROVED, undoesActivation: true, refusal: 'error.msg.loan.undo.disbursal.not.allowed' },
    /** Everything owed is paid and nothing is overpaid (BR-LN-08). */
    close: { from: [ACTIVE], to: CLOSED, closes: true },
    /** Paid beyond what is owed (FR-TXN-06). */
    overpay: { from: [ACTIVE], to: OVERPAID },
    /** The overpayment is refunded in full. */
    settleOverpayment: { from: [OVERPAID], to: CLOSED, closes: true },
    /** A reversal leaves something owed again. */
    reopen: { from: [CLOSED, OVERPAID], to: ACTIVE, reopens: true },
    /** An overpayment refund undone: nothing is owed, but the overpayment is held again. */
    reopenOverpaid: { from: [CLOSED], to: OVERPAID, reopens: true },
    writeOff: { from: [ACTIVE], to: WRITTEN_OFF, closes: true, refusal: 'error.msg.loan.writeoff.not.allowed' },
    undoWriteOff: { from: [WRITTEN_OFF], to: ACTIVE, reopens: true }
  })
});

/** Statuses a repayment may be taken on (BR-TXN-03; a written-off loan takes a recovery repayment instead). */
export const REPAYABLE_STATUSES: readonly number[] = Object.freeze([ACTIVE, OVERPAID]);
