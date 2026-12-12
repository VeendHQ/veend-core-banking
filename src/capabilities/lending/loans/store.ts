/**
 * The loan tables (lending migration 0003): the loan row, its installments and its transactions, read
 * together with the kernel account they belong to. Runs in the caller's scope (a lending command or a
 * lending read), which sees the lending and kernel schemas.
 */

import { EntityNotFoundError } from '../../../platform/commands/errors.js';
import { Money } from '../../../platform/money/index.js';
import type { TxHandle } from '../../../platform/tx/index.js';
import type { BindValue } from '../../../platform/tx/tx.js';
import { accountBalances, findAccount, type Installment } from '../../../kernel/account/contract.js';
import type { LoanSchedule } from '../../../kernel/schedule/contract.js';
import type { LoanAccount } from '../engine/events.js';

export const LOAN_TRANSACTION_TYPE = Object.freeze({
  DISBURSEMENT: 1,
  REPAYMENT: 2,
  WAIVE_INTEREST: 4,
  REPAYMENT_AT_DISBURSEMENT: 5,
  WRITEOFF: 6,
  RECOVERY_REPAYMENT: 8,
  ACCRUAL: 10,
  CREDIT_BALANCE_REFUND: 20
} as const);

/** Fineract's `LoanTransactionEnumData` per type: [code suffix, value]. [A version] the display values. */
export const LOAN_TRANSACTION_TYPES: Readonly<Record<number, { code: string; value: string }>> = Object.freeze({
  1: { code: 'loanTransactionType.disbursement', value: 'Disbursement' },
  2: { code: 'loanTransactionType.repayment', value: 'Repayment' },
  4: { code: 'loanTransactionType.waiver', value: 'Waive interest' },
  5: { code: 'loanTransactionType.repaymentAtDisbursement', value: 'Repayment (at time of disbursement)' },
  6: { code: 'loanTransactionType.writeOff', value: 'Write-Off' },
  8: { code: 'loanTransactionType.recoveryRepayment', value: 'Recovery Repayment' },
  10: { code: 'loanTransactionType.accrual', value: 'Accrual' },
  20: { code: 'loanTransactionType.creditBalanceRefund', value: 'Credit Balance Refund' }
});

export interface LoanRecord {
  id: number;
  productId: number;
  productVersion: number;
  proposedPrincipal: string;
  approvedPrincipal?: string;
  expectedDisbursementDate: string;
  submittedOn: string;
  submittedBy: string;
  approvedOn?: string;
  approvedBy?: string;
  rejectedOn?: string;
  rejectedBy?: string;
  withdrawnOn?: string;
  withdrawnBy?: string;
  disbursedOn?: string;
  disbursedBy?: string;
  disbursedPrincipal?: string;
  /** FR-WO-01: why the loan was written off (a code value id); set while it is written off. */
  writeoffReasonId?: number;
  /** FR-WO-03: what recovery payments have brought in since the write-off, when anything. */
  totalRecovered?: string;
  /** BR-COB-04: close of business found it non-performing, since `npaSince` (lending migration 0009). */
  npa: boolean;
  npaSince?: string;
  /** BR-COB-07: held since `on` because its records disagreed (lending migration 0010). */
  integrityHold?: { on: string; issues: unknown[] };
  attributes: Record<string, unknown>;
}

/** A loan: its row, its kernel account and the account's balances. */
export interface Loan extends LoanRecord {
  account: LoanAccount;
  balances: Map<string, Money>;
}

export interface StoredInstallment extends Installment {
  completedOn?: string;
  /** Added after maturity to carry overdue penalties dated after the last due date (lending migration 0008). */
  additional?: boolean;
  /** Paid, waived and written off, separately (`paid` on the engine's installment is their sum). */
  settled: Readonly<Record<'paid' | 'waived' | 'writtenOff', Readonly<Record<string, Money>>>>;
}

export interface LoanTransaction {
  id: number;
  loanId: number;
  type: number;
  date: string;
  amount: Money;
  principal: Money;
  interest: Money;
  fee: Money;
  penalty: Money;
  overpayment: Money;
  outstandingAfter: Money;
  paymentTypeId?: number;
  externalId?: string;
  reversed: boolean;
  reversedOn?: string;
  /** 1 as booked; each replay that changed the allocation adds one (lending migration 0004). */
  allocationVersion: number;
  createdBy: string;
  createdAt: Date;
}

export const loanNotFound = (id: number | string) => new EntityNotFoundError('error.msg.loan.id.invalid', `Loan with identifier ${id} does not exist`, id);

const DATE = (column: string) => `to_char(${column}, 'YYYY-MM-DD') AS ${column}`;
const optional = <T>(value: T | null): T | undefined => (value === null ? undefined : value);

interface LoanRow {
  id: string;
  product_id: string;
  product_version: number;
  proposed_principal: string;
  approved_principal: string | null;
  expected_disbursement_date: string;
  submitted_on: string;
  submitted_by: string;
  approved_on: string | null;
  approved_by: string | null;
  rejected_on: string | null;
  rejected_by: string | null;
  withdrawn_on: string | null;
  withdrawn_by: string | null;
  disbursed_on: string | null;
  disbursed_by: string | null;
  disbursed_principal: string | null;
  writeoff_reason_id: string | null;
  total_recovered: string;
  npa: boolean;
  npa_since: string | null;
  integrity_hold_on: string | null;
  integrity_issues: unknown[] | null;
  attributes: Record<string, unknown>;
}

const LOAN_COLUMNS = [
  'id',
  'product_id',
  'product_version',
  'proposed_principal::text AS proposed_principal',
  'approved_principal::text AS approved_principal',
  DATE('expected_disbursement_date'),
  DATE('submitted_on'),
  'submitted_by',
  DATE('approved_on'),
  'approved_by',
  DATE('rejected_on'),
  'rejected_by',
  DATE('withdrawn_on'),
  'withdrawn_by',
  DATE('disbursed_on'),
  'disbursed_by',
  'disbursed_principal::text AS disbursed_principal',
  'writeoff_reason_id',
  `(SELECT coalesce(sum(t.amount), 0)::text FROM loan_transaction t WHERE t.loan_id = loan.id AND t.type = 8 AND NOT t.reversed) AS total_recovered`,
  'npa',
  `to_char(npa_since, 'YYYY-MM-DD') AS npa_since`,
  `to_char(integrity_hold_on, 'YYYY-MM-DD') AS integrity_hold_on`,
  'integrity_issues',
  'attributes'
].join(', ');

function record(r: LoanRow): LoanRecord {
  return {
    id: Number(r.id),
    productId: Number(r.product_id),
    productVersion: r.product_version,
    proposedPrincipal: r.proposed_principal,
    ...(r.approved_principal !== null ? { approvedPrincipal: r.approved_principal } : {}),
    expectedDisbursementDate: r.expected_disbursement_date,
    submittedOn: r.submitted_on,
    submittedBy: r.submitted_by,
    ...(r.approved_on !== null ? { approvedOn: r.approved_on, approvedBy: r.approved_by! } : {}),
    ...(r.rejected_on !== null ? { rejectedOn: r.rejected_on, rejectedBy: optional(r.rejected_by) } : {}),
    ...(r.withdrawn_on !== null ? { withdrawnOn: r.withdrawn_on, withdrawnBy: optional(r.withdrawn_by) } : {}),
    ...(r.disbursed_on !== null ? { disbursedOn: r.disbursed_on, disbursedBy: r.disbursed_by!, disbursedPrincipal: r.disbursed_principal! } : {}),
    ...(r.writeoff_reason_id !== null ? { writeoffReasonId: Number(r.writeoff_reason_id) } : {}),
    ...(Number(r.total_recovered) !== 0 ? { totalRecovered: r.total_recovered } : {}),
    npa: r.npa,
    ...(r.npa_since !== null ? { npaSince: r.npa_since } : {}),
    ...(r.integrity_hold_on !== null ? { integrityHold: { on: r.integrity_hold_on, issues: r.integrity_issues ?? [] } } : {}),
    attributes: r.attributes ?? {}
  };
}

/** The loan with its account and balances; `lock` takes the loan row for the rest of the transaction. */
export async function findLoan(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<Loan | undefined> {
  // Reused within the transaction until something is written or locked (close of business loads the
  // loan in each of its steps; TxHandle QueryOptions.reuse).
  const [row] = await tx.query<LoanRow>(`SELECT ${LOAN_COLUMNS} FROM loan WHERE id = $1${options.lock ? ' FOR UPDATE' : ''}`, [id], { reuse: true });
  if (!row) return undefined;
  const ref = { space: 'LOAN' as const, id };
  const account = await findAccount<LoanAccount['terms']>(tx, ref);
  if (!account) throw new Error(`Loan ${id} has no kernel account`);
  return { ...record(row), account: account as LoanAccount, balances: await accountBalances(tx, ref, account.currency) };
}

export async function getLoan(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<Loan> {
  const loan = await findLoan(tx, id, options);
  if (!loan) throw loanNotFound(id);
  return loan;
}

/** Loan ids by filter, newest first. */
export async function findLoanIds(tx: TxHandle, filter: { clientId?: number; externalId?: string; limit?: number; offset?: number }): Promise<{ total: number; ids: number[] }> {
  const where: string[] = ["a.id_space = 'LOAN'"];
  const params: BindValue[] = [];
  if (filter.clientId !== undefined) where.push(`a.client_id = $${params.push(filter.clientId)}`);
  if (filter.externalId !== undefined) where.push(`a.external_id = $${params.push(filter.externalId)}`);
  const from = `FROM loan l JOIN financial_account a ON a.id_space = l.id_space AND a.id = l.id WHERE ${where.join(' AND ')}`;
  const [count] = await tx.query<{ n: string }>(`SELECT count(*) AS n ${from}`, params);
  const rows = await tx.query<{ id: string }>(
    `SELECT l.id ${from} ORDER BY l.id DESC LIMIT $${params.push(filter.limit ?? 200)} OFFSET $${params.push(filter.offset ?? 0)}`,
    params
  );
  return { total: Number(count!.n), ids: rows.map((r) => Number(r.id)) };
}

// ---------------------------------------------------------------------------------------------- schedule

const COMPONENTS = ['principal', 'interest', 'fee', 'penalty'] as const;
const UPPER = { principal: 'PRINCIPAL', interest: 'INTEREST', fee: 'FEE', penalty: 'PENALTY' } as const;

type InstallmentRow = Record<string, string | null> & { number: number; from_date: string; due_date: string; completed_on: string | null };

/** The stored installments, in order, with what has been settled against each component. */
export async function loanInstallments(tx: TxHandle, loanId: number, currency: string): Promise<StoredInstallment[]> {
  const rows = await tx.query<InstallmentRow>(
    `SELECT number, additional::text AS additional, ${DATE('from_date')}, ${DATE('due_date')}, ${DATE('completed_on')},
            ${COMPONENTS.map((c) => `${c}_due::text AS ${c}_due, ${c}_paid::text AS ${c}_paid`).join(', ')},
            '0' AS principal_waived, interest_waived::text AS interest_waived, fee_waived::text AS fee_waived, penalty_waived::text AS penalty_waived,
            ${COMPONENTS.map((c) => `${c}_written_off::text AS ${c}_written_off`).join(', ')}
       FROM loan_installment WHERE loan_id = $1 ORDER BY number`,
    [loanId],
    { reuse: true }
  );
  return rows.map((r) => {
    const by = (suffix: string) => Object.fromEntries(COMPONENTS.map((c) => [UPPER[c], Money.fromDb(r[`${c}_${suffix}`]!, currency)]));
    const paid = by('paid');
    const waived = by('waived');
    const writtenOff = by('written_off');
    return {
      number: r.number,
      fromDate: r.from_date,
      dueDate: r.due_date,
      components: by('due'),
      paid: Object.fromEntries(COMPONENTS.map((c) => [UPPER[c], paid[UPPER[c]]!.plus(waived[UPPER[c]]!).plus(writtenOff[UPPER[c]]!)])),
      settled: { paid, waived, writtenOff },
      ...(r.completed_on !== null ? { completedOn: r.completed_on } : {}),
      ...(r.additional === 'true' ? { additional: true } : {})
    };
  });
}

/** Replaces the loan's schedule with `schedule`'s periods, nothing settled. */
export async function saveSchedule(tx: TxHandle, loanId: number, schedule: LoanSchedule): Promise<void> {
  await tx.execute('DELETE FROM loan_installment WHERE loan_id = $1', [loanId]);
  for (const p of schedule.periods) {
    await tx.execute(
      `INSERT INTO loan_installment (loan_id, number, from_date, due_date, principal_due, interest_due, fee_due, penalty_due)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [loanId, p.period, p.fromDate, p.dueDate, p.principal.toFixed(), p.interest.toFixed(), p.fee.toFixed(), p.penalty.toFixed()]
    );
  }
}

// ---------------------------------------------------------------------------------------------- transactions

export interface NewLoanTransaction {
  loanId: number;
  type: number;
  date: string;
  amount: Money;
  principal?: Money;
  interest?: Money;
  fee?: Money;
  penalty?: Money;
  overpayment?: Money;
  outstandingAfter: Money;
  paymentTypeId?: number;
  externalId?: string;
  commandId: number;
  createdBy: string;
}

export async function insertTransaction(tx: TxHandle, t: NewLoanTransaction): Promise<number> {
  const zero = (m?: Money) => (m ?? t.amount.minus(t.amount)).toDb();
  const [row] = await tx.query<{ id: string }>(
    `INSERT INTO loan_transaction (loan_id, type, transaction_date, amount, principal_portion, interest_portion, fee_portion, penalty_portion,
                                   overpayment_portion, outstanding_after, payment_type_id, external_id, command_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [
      t.loanId,
      t.type,
      t.date,
      t.amount.toDb(),
      zero(t.principal),
      zero(t.interest),
      zero(t.fee),
      zero(t.penalty),
      zero(t.overpayment),
      t.outstandingAfter.toDb(),
      t.paymentTypeId ?? null,
      t.externalId ?? null,
      t.commandId,
      t.createdBy
    ]
  );
  return Number(row!.id);
}

interface TransactionRow {
  id: string;
  loan_id: string;
  type: number;
  transaction_date: string;
  amount: string;
  principal_portion: string;
  interest_portion: string;
  fee_portion: string;
  penalty_portion: string;
  overpayment_portion: string;
  outstanding_after: string;
  payment_type_id: string | null;
  external_id: string | null;
  reversed: boolean;
  reversed_on: string | null;
  allocation_version: number;
  created_by: string;
  created_at: Date;
}

/** The loan's transactions in Fineract's order: by date, then as they were made. */
export async function loanTransactions(tx: TxHandle, loanId: number, currency: string): Promise<LoanTransaction[]> {
  return selectTransactions(tx, 'loan_id = $1', [loanId], currency);
}

/** One transaction of a loan; `lock` takes its row for the rest of the transaction. */
export async function findLoanTransaction(tx: TxHandle, loanId: number, id: number, currency: string, options: { lock?: boolean } = {}): Promise<LoanTransaction | undefined> {
  if (options.lock) await tx.query('SELECT id FROM loan_transaction WHERE id = $1 AND loan_id = $2 FOR UPDATE', [id, loanId]);
  const [t] = await selectTransactions(tx, 'id = $1 AND loan_id = $2', [id, loanId], currency);
  return t;
}

/** The transaction with this external id, on any loan (BR-TXN-01: external ids are unique per tenant). */
export async function findTransactionByExternalId(tx: TxHandle, externalId: string): Promise<{ id: number; loanId: number; type: number } | undefined> {
  const [row] = await tx.query<{ id: string; loan_id: string; type: number }>('SELECT id, loan_id, type FROM loan_transaction WHERE external_id = $1', [externalId]);
  return row ? { id: Number(row.id), loanId: Number(row.loan_id), type: row.type } : undefined;
}

async function selectTransactions(tx: TxHandle, where: string, params: BindValue[], currency: string): Promise<LoanTransaction[]> {
  const rows = await tx.query<TransactionRow>(
    `SELECT id, loan_id, type, ${DATE('transaction_date')}, amount::text AS amount, principal_portion::text AS principal_portion,
            interest_portion::text AS interest_portion, fee_portion::text AS fee_portion, penalty_portion::text AS penalty_portion,
            overpayment_portion::text AS overpayment_portion, outstanding_after::text AS outstanding_after, payment_type_id, external_id,
            reversed, ${DATE('reversed_on')}, allocation_version, created_by, created_at
       FROM loan_transaction WHERE ${where} ORDER BY transaction_date, id`,
    params
  );
  const money = (v: string) => Money.fromDb(v, currency);
  return rows.map((r) => ({
    id: Number(r.id),
    loanId: Number(r.loan_id),
    type: r.type,
    date: r.transaction_date,
    amount: money(r.amount),
    principal: money(r.principal_portion),
    interest: money(r.interest_portion),
    fee: money(r.fee_portion),
    penalty: money(r.penalty_portion),
    overpayment: money(r.overpayment_portion),
    outstandingAfter: money(r.outstanding_after),
    ...(r.payment_type_id !== null ? { paymentTypeId: Number(r.payment_type_id) } : {}),
    ...(r.external_id !== null ? { externalId: r.external_id } : {}),
    reversed: r.reversed,
    ...(r.reversed_on !== null ? { reversedOn: r.reversed_on } : {}),
    allocationVersion: r.allocation_version,
    createdBy: r.created_by,
    createdAt: r.created_at
  }));
}

/** Marks transactions reversed by this command. */
export async function reverseTransactions(tx: TxHandle, ids: readonly number[], onDate: string, commandId: number): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute('UPDATE loan_transaction SET reversed = true, reversed_on = $2, reversed_by_command = $3 WHERE id = ANY($1::bigint[]) AND NOT reversed', [
    ids,
    onDate,
    commandId
  ]);
}

/**
 * A replay's new allocation for a transaction (lending migration 0004): the next allocation version, by
 * this command. The trigger keeps the allocation it replaces.
 */
export async function reallocateTransaction(
  tx: TxHandle,
  t: Pick<LoanTransaction, 'id' | 'allocationVersion'>,
  allocation: { principal: Money; interest: Money; fee: Money; penalty: Money; overpayment: Money; outstandingAfter: Money },
  commandId: number
): Promise<void> {
  const changed = await tx.execute(
    `UPDATE loan_transaction
        SET principal_portion = $3, interest_portion = $4, fee_portion = $5, penalty_portion = $6, overpayment_portion = $7,
            outstanding_after = $8, allocation_version = allocation_version + 1, reallocated_by_command = $9
      WHERE id = $1 AND allocation_version = $2 AND NOT reversed`,
    [
      t.id,
      t.allocationVersion,
      allocation.principal.toDb(),
      allocation.interest.toDb(),
      allocation.fee.toDb(),
      allocation.penalty.toDb(),
      allocation.overpayment.toDb(),
      allocation.outstandingAfter.toDb(),
      commandId
    ]
  );
  if (changed !== 1) throw new Error(`Loan transaction ${t.id} changed while it was being re-allocated`);
}

/** What repayments paid and waivers waived on each installment, and when each was settled (BR-TXN-08). */
export async function saveInstallmentPayments(
  tx: TxHandle,
  loanId: number,
  installments: readonly {
    number: number;
    paid: Readonly<Record<'PRINCIPAL' | 'INTEREST' | 'FEE' | 'PENALTY', Money>>;
    waived: Readonly<Record<'PRINCIPAL' | 'INTEREST' | 'FEE' | 'PENALTY', Money>>;
    completedOn?: string | null;
  }[]
): Promise<void> {
  for (const i of installments) {
    if (!i.waived.PRINCIPAL.isZero()) throw new Error(`Installment ${i.number}: principal cannot be waived`);
    await tx.execute(
      `UPDATE loan_installment
          SET principal_paid = $3, interest_paid = $4, fee_paid = $5, penalty_paid = $6,
              interest_waived = $7, fee_waived = $8, penalty_waived = $9,
              completed_on = CASE WHEN $10::boolean THEN $11::date ELSE completed_on END
        WHERE loan_id = $1 AND number = $2`,
      [
        loanId,
        i.number,
        i.paid.PRINCIPAL.toDb(),
        i.paid.INTEREST.toDb(),
        i.paid.FEE.toDb(),
        i.paid.PENALTY.toDb(),
        i.waived.INTEREST.toDb(),
        i.waived.FEE.toDb(),
        i.waived.PENALTY.toDb(),
        i.completedOn !== undefined,
        i.completedOn ?? null
      ]
    );
  }
}

/**
 * Write off what each installment still owes (`amounts` by installment number), or with `undo` put back
 * what a write-off took (each installment's written-off amounts back to zero: a write-off is the only
 * writer of those columns, and a loan is written off at most once at a time).
 */
export async function saveWrittenOff(
  tx: TxHandle,
  loanId: number,
  amounts: readonly { number: number; parts: Readonly<Record<'PRINCIPAL' | 'INTEREST' | 'FEE' | 'PENALTY', Money>> }[] | 'undo'
): Promise<void> {
  if (amounts === 'undo') {
    await tx.execute(
      'UPDATE loan_installment SET principal_written_off = 0, interest_written_off = 0, fee_written_off = 0, penalty_written_off = 0 WHERE loan_id = $1',
      [loanId]
    );
    return;
  }
  for (const i of amounts) {
    await tx.execute(
      `UPDATE loan_installment
          SET principal_written_off = principal_written_off + $3, interest_written_off = interest_written_off + $4,
              fee_written_off = fee_written_off + $5, penalty_written_off = penalty_written_off + $6
        WHERE loan_id = $1 AND number = $2`,
      [loanId, i.number, i.parts.PRINCIPAL.toDb(), i.parts.INTEREST.toDb(), i.parts.FEE.toDb(), i.parts.PENALTY.toDb()]
    );
  }
}
