/**
 * Loan transactions (05-modules/loan-transactions.md FR-TXN-01..07, BR-TXN-01..08; compat T1, T2):
 * repayments, interest waivers and overpayment refunds, and undoing them (adjusting a repayment).
 *
 * Every change goes through one replay (engine/replay.ts): the loan's repayments, waivers and refunds are
 * applied again in `(value date, id)` order, so a backdated transaction or a reversal leaves every later
 * one as if they had all arrived in value-date order (BR-TXN-06). Each repayment whose allocation changed is
 * re-allocated in place (a new allocation version; the old one is kept) and only the difference is posted
 * (processing §2 step 3). The status then follows the balances: close, overpay, reopen.
 *
 * The order the kernel sees keeps every balance at or above zero on the way: first what makes the loan
 * owe more (a reversal), then the net re-allocation, then the new repayment, then the status move.
 *
 * Refusal codes not confirmed against the pinned Fineract release are marked [A version] (D12).
 */

import { z, ZodError } from 'zod';
import { defineCommand, type CommandContext, type CommandOutput } from '../../../platform/commands/define.js';
import { CommandValidationError, DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../../platform/commands/errors.js';
import { addDays } from '../../../platform/business-date/index.js';
import { CONFIGURATION, enabledValue } from '../../../platform/configuration/index.js';
import { Money } from '../../../platform/money/index.js';
import { capabilityReader, uniqueViolation, type TxHandle } from '../../../platform/tx/index.js';
import { loanRoleBalances, reverseSourceEntries } from '../../../kernel/accounting/contract.js';
import { findPaymentType } from '../../../kernel/organisation/contract.js';
import {
  allocatedTransactionEvent,
  recoveryEvent,
  reallocatedRepaymentEvent,
  reallocationEvent,
  settlementEvent,
  transactionReversalEvent,
  undoWriteOffEvent,
  writeOffEvent,
  type LoanAccount
} from '../engine/events.js';
import { portionsDelta, REPLAY_PARTS, replayTransactions, repaymentMovements, type Portions, type ReplayKind, type ReplayPart } from '../engine/replay.js';
import { LOAN_STATUS } from '../engine/status.js';
import { entityId, text } from '../shared.js';
import { accountContext, actorOf, apply, engine, loanEvent, lockLoan, source, statusData, type LoanWriteContext } from './commands.js';
import { syncInterestSuspense } from './npa.js';
import {
  findLoanTransaction,
  findTransactionByExternalId,
  getLoan,
  insertTransaction,
  LOAN_TRANSACTION_TYPE,
  loanInstallments,
  loanTransactions,
  reallocateTransaction,
  reverseTransactions,
  saveInstallmentPayments,
  saveWrittenOff,
  type Loan,
  type LoanTransaction
} from './store.js';

/** Fineract's validation resource for loan transactions (`validation.msg.loan.transaction.*`). */
const RESOURCE = 'loan.transaction';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT = /^\d+(\.\d+)?$/;

/** Payment rails whose reversals always wait for a checker (BR-TXN-07; see `reversalNeedsChecker`). */
export const CHECKED_REVERSAL_RAILS: readonly string[] = Object.freeze(['REMITA', 'IPPIS']);

const lendingRead = capabilityReader('lending');

const blank = (name: string) => ({ message: `The parameter \`${name}\` is mandatory.`, params: { fineractCode: `validation.msg.${RESOURCE}.${name}.cannot.be.blank` } });
const date = (name: string) =>
  z.string({ required_error: blank(name).message, invalid_type_error: blank(name).message }).regex(ISO_DATE, { message: `The parameter \`${name}\` must be a date.` });
const amount = (name: string) =>
  z.string({ required_error: blank(name).message, invalid_type_error: blank(name).message }).regex(AMOUNT, { message: `The parameter \`${name}\` must be a number.` });
/** Fineract's payment detail fields: accepted, and kept in the command log with the request. */
const paymentDetail = {
  accountNumber: z.string().max(50).nullish(),
  checkNumber: z.string().max(50).nullish(),
  routingCode: z.string().max(50).nullish(),
  receiptNumber: z.string().max(50).nullish(),
  bankNumber: z.string().max(50).nullish()
};

/** A 400 naming one parameter, as the schema's own refusals are. */
function invalid(field: string, code: string, message: string): CommandValidationError {
  return new CommandValidationError(RESOURCE, new ZodError([{ code: 'custom', path: [field], message, params: { fineractCode: code } }]));
}

const zero = (currency: string) => Money.zero(currency);
const portionsOf = (t: Pick<LoanTransaction, 'principal' | 'interest' | 'fee' | 'penalty' | 'overpayment'>): Portions => ({
  PRINCIPAL: t.principal,
  INTEREST: t.interest,
  FEE: t.fee,
  PENALTY: t.penalty,
  OVERPAYMENT: t.overpayment
});

/** BR-TXN-05: more than zero, in whole minor units of the loan's currency. */
function repaymentAmount(raw: string, currency: string, field = 'transactionAmount'): Money {
  const value = Money.of(raw, currency);
  if (!value.isPositive()) {
    throw invalid(field, `validation.msg.${RESOURCE}.${field}.not.greater.than.zero`, `The parameter \`${field}\` must be greater than 0.`);
  }
  if (!value.isRoundedToCurrency()) {
    // [A version]
    throw invalid(field, `validation.msg.${RESOURCE}.${field}.not.in.currency.digits`, `The parameter \`${field}\` has more decimal places than ${currency} allows.`);
  }
  return value;
}

/** BR-TXN-02: not after the business date, not before the disbursement. A closed GL period is refused when posting. */
function checkValueDate(loan: Loan, on: string, businessDate: string): void {
  if (on > businessDate) {
    // [A version] Fineract's LoanApplicationDateException family.
    throw new DomainRuleError('error.msg.loan.transaction.cannot.be.a.future.date', `The transaction date ${on} is after the business date ${businessDate}.`, on);
  }
  if (loan.disbursedOn !== undefined && on < loan.disbursedOn) {
    throw new DomainRuleError(
      'error.msg.loan.transaction.cannot.be.before.disbursement.date', // [A version]
      `The transaction date ${on} is before the disbursement date ${loan.disbursedOn}.`,
      on,
      loan.disbursedOn
    );
  }
}

async function checkPaymentType(tx: TxHandle, id: number | null | undefined): Promise<void> {
  if (id && !(await findPaymentType(tx, id))) {
    throw new EntityNotFoundError('error.msg.payment.type.invalid', `Payment Type with identifier ${id} does not exist`, id);
  }
}

const duplicateExternalId = (externalId: string | undefined) =>
  new DataIntegrityViolationError('error.msg.loan.transaction.duplicate.externalId', `A loan transaction with external id ${externalId} exists.`, 'externalId', externalId); // [A version]

// ---------------------------------------------------------------------------------------------- replay

/** The stored type of each replayed kind. */
const TYPE_OF: Readonly<Record<ReplayKind, number>> = Object.freeze({
  REPAYMENT: LOAN_TRANSACTION_TYPE.REPAYMENT,
  WAIVE_INTEREST: LOAN_TRANSACTION_TYPE.WAIVE_INTEREST,
  REFUND: LOAN_TRANSACTION_TYPE.CREDIT_BALANCE_REFUND
});
const KIND_OF: ReadonlyMap<number, ReplayKind> = new Map(Object.entries(TYPE_OF).map(([k, t]) => [t, k as ReplayKind]));

interface NewTransaction {
  kind: ReplayKind;
  amount: Money;
  date: string;
  paymentTypeId?: number;
  externalId?: string;
}

interface Rebooked {
  /** The new transaction, when there was one. */
  added?: { id: number; portions: Portions; outstandingAfter: Money };
  /** Repayments whose allocation the replay changed. */
  reallocated: number[];
  /** The loan after it all. */
  account: LoanAccount;
  balances: Map<string, Money>;
  /** The status move taken, if any. */
  transition?: string;
}

/** Placeholder id for a transaction not yet stored: ids are a sequence, so it sorts after every stored one. */
const NEXT_ID = Number.MAX_SAFE_INTEGER;

/** A waiver or refund that would no longer fit where the value-date order puts it. */
function shortfallRefusal(kind: ReplayKind, id: number | undefined, shortfall: Money): DomainRuleError {
  if (id === undefined) {
    return kind === 'WAIVE_INTEREST'
      ? new DomainRuleError('error.msg.loan.waive.interest.amount.exceeds.outstanding', `The waiver is ${shortfall.toDb()} more than the interest outstanding on its date.`, shortfall.toDb()) // [A version]
      : new DomainRuleError('error.msg.loan.refund.amount.exceeds.overpaid', `The refund is ${shortfall.toDb()} more than the overpayment held on its date.`, shortfall.toDb()); // [A version]
  }
  // [Extension] codes: Fineract re-allocates silently; here a waiver or refund never changes amount.
  return kind === 'WAIVE_INTEREST'
    ? new DomainRuleError('error.msg.loan.transaction.conflicts.with.waiver', `This change would leave waiver ${id} waiving interest that is no longer owed; undo the waiver first.`, id)
    : new DomainRuleError('error.msg.loan.transaction.conflicts.with.refund', `This change would leave refund ${id} refunding more than is overpaid; undo the refund first.`, id);
}

/**
 * Reverse `change.reverse` and/or book `change.add`, replaying the loan's other repayments, waivers and
 * refunds. The loan row must be locked by the caller.
 */
async function rebook(ctx: LoanWriteContext, loan: Loan, change: { reverse?: LoanTransaction; add?: NewTransaction }): Promise<Rebooked> {
  const { tx, commandId, businessDate, principal } = ctx;
  const currency = loan.account.currency;
  const loanSource = { type: 'LOAN', id: loan.id };

  // Installments as write-offs left them; repayments and waivers are applied again below.
  const stored = await loanInstallments(tx, loan.id, currency);
  const baseline = stored.map((i) => ({
    number: i.number,
    fromDate: i.fromDate,
    dueDate: i.dueDate,
    components: i.components,
    paid: Object.fromEntries((['PRINCIPAL', 'INTEREST', 'FEE', 'PENALTY'] as const).map((c) => [c, i.settled.writtenOff[c] ?? zero(currency)]))
  }));
  const existing = (await loanTransactions(tx, loan.id, currency)).filter((t) => KIND_OF.has(t.type) && !t.reversed && t.id !== change.reverse?.id);
  const replay = await engine(() =>
    replayTransactions(
      loan.account.terms.strategy,
      baseline,
      [
        ...existing.map((t) => ({ id: t.id, date: t.date, amount: t.amount, kind: KIND_OF.get(t.type)! })),
        ...(change.add ? [{ id: NEXT_ID, date: change.add.date, amount: change.add.amount, kind: change.add.kind }] : [])
      ],
      currency
    )
  );
  for (const r of replay.transactions) {
    if (r.shortfall) throw shortfallRefusal(r.kind, r.id === NEXT_ID ? undefined : r.id, r.shortfall);
  }
  const replayed = new Map(replay.transactions.map((r) => [r.id, r]));

  // 1. A reversal: its entries (adjustments included) are reversed, and what it did is undone.
  if (change.reverse) {
    const reversed = change.reverse;
    await reverseSourceEntries(accountContext(ctx), source(reversed.id), { comments: `Reversal of loan transaction ${reversed.id}` });
    await reverseTransactions(tx, [reversed.id], businessDate, commandId);
    await apply(ctx, loan, transactionReversalEvent({ kind: KIND_OF.get(reversed.type)!, portions: portionsOf(reversed), date: businessDate, source: source(reversed.id) }));
  }

  // 2. Re-allocated repayments: the new allocation in place, the difference posted on each. Waivers and
  //    refunds keep their amounts (a shortfall was refused above); only the principal outstanding after
  //    them may change.
  const reallocated: number[] = [];
  const net: Record<string, Money> = {};
  for (const t of existing) {
    const next = replayed.get(t.id)!;
    const delta = portionsDelta(portionsOf(t), next.portions);
    const moved = Object.keys(delta).length > 0;
    if (!moved && next.outstandingAfter.equals(t.outstandingAfter)) continue;
    await reallocateTransaction(
      tx,
      t,
      {
        principal: next.portions.PRINCIPAL,
        interest: next.portions.INTEREST,
        fee: next.portions.FEE,
        penalty: next.portions.PENALTY,
        overpayment: next.portions.OVERPAYMENT,
        outstandingAfter: next.outstandingAfter
      },
      commandId
    );
    if (!moved) continue;
    if (next.kind !== 'REPAYMENT') throw new Error(`Loan transaction ${t.id}: a ${next.kind} changed amount in a replay`);
    reallocated.push(t.id);
    await apply(
      ctx,
      loan,
      reallocatedRepaymentEvent({ delta, date: t.date, ...(t.paymentTypeId !== undefined ? { paymentTypeId: t.paymentTypeId } : {}), source: source(t.id) })
    );
    for (const [component, m] of Object.entries(repaymentMovements(delta))) net[component] = (net[component] ?? zero(currency)).plus(m);
  }
  if (Object.values(net).some((m) => !m.isZero())) await apply(ctx, loan, reallocationEvent({ movements: net, date: businessDate, source: loanSource }));

  // 3. The new transaction, where the replay put it.
  let added: Rebooked['added'];
  if (change.add) {
    const add = change.add;
    const { portions, outstandingAfter } = replayed.get(NEXT_ID)!;
    const id = await insertTransaction(tx, {
      loanId: loan.id,
      type: TYPE_OF[add.kind],
      date: add.date,
      amount: add.amount,
      principal: portions.PRINCIPAL,
      interest: portions.INTEREST,
      fee: portions.FEE,
      penalty: portions.PENALTY,
      overpayment: portions.OVERPAYMENT,
      outstandingAfter,
      ...(add.paymentTypeId !== undefined ? { paymentTypeId: add.paymentTypeId } : {}),
      ...(add.externalId !== undefined ? { externalId: add.externalId } : {}),
      commandId,
      createdBy: actorOf(principal)
    }).catch((err: unknown) => {
      if (uniqueViolation(err) === 'loan_transaction_external_id') throw duplicateExternalId(add.externalId);
      throw err;
    });
    await apply(
      ctx,
      loan,
      allocatedTransactionEvent({
        kind: add.kind,
        portions,
        date: add.date,
        ...(add.paymentTypeId !== undefined ? { paymentTypeId: add.paymentTypeId } : {}),
        source: source(id)
      })
    );
    added = { id, portions, outstandingAfter };
  }

  // 4. What each installment is paid and waived, and when it was settled; then the status the balances call for.
  await saveInstallmentPayments(tx, loan.id, replay.installments);
  let after = await getLoan(tx, loan.id);
  const settlement = settlementEvent(after.account, {
    balances: after.balances,
    ...(replay.settledOn !== undefined ? { settledOn: replay.settledOn } : {}),
    ...(replay.closedOn !== undefined ? { closedOn: replay.closedOn } : {}),
    date: businessDate,
    source: loanSource
  });
  if (settlement) {
    await apply(ctx, after, settlement);
    after = await getLoan(tx, loan.id);
  }
  // 5. An NPA loan's interest in suspense follows what it still owes: collected interest goes back to income
  //    (loans/npa.ts). A plain replay (close of business) leaves it to the NPA step.
  if ((change.add || change.reverse) && after.npa) await syncInterestSuspense(ctx, loan.id, businessDate);
  return {
    ...(added ? { added } : {}),
    reallocated,
    account: after.account,
    balances: after.balances,
    ...(settlement?.transition !== undefined ? { transition: settlement.transition } : {})
  };
}

/**
 * Replay the loan's repayments, waivers and refunds against its schedule as it stands now, posting any
 * re-allocation (as Fineract's `reprocessTransactions` after a charge is added: an overdue penalty is paid
 * before the instalment's interest and principal under the standard strategy). Returns the repayments whose
 * allocation changed. The loan row must be locked by the caller.
 */
export async function replayLoan(ctx: LoanWriteContext, loan: Loan): Promise<number[]> {
  return (await rebook(ctx, loan, {})).reallocated;
}

/** The events a status move tells subscribers about (loan-transactions.md §events). */
function statusEvents(ctx: CommandContext<unknown>, loan: Loan, rebooked: Rebooked): void {
  const by: Record<string, string> = {
    close: 'loan.closed',
    settleOverpayment: 'loan.closed',
    overpay: 'loan.overpaid',
    reopen: 'loan.reopened',
    reopenOverpaid: 'loan.overpaid'
  };
  const type = rebooked.transition !== undefined ? by[rebooked.transition] : undefined;
  if (type) loanEvent(ctx, type, loan, { status: rebooked.account.status, ...(rebooked.account.closedOn ? { closedOnDate: rebooked.account.closedOn } : {}) });
  if (rebooked.reallocated.length > 0) loanEvent(ctx, 'loan.transactions_reallocated', loan, { transactionIds: rebooked.reallocated });
}

const outstanding = (balances: Map<string, Money>, currency: string) =>
  (['PRINCIPAL', 'INTEREST', 'FEE', 'PENALTY'] as const).reduce((sum, c) => sum.plus(balances.get(c) ?? zero(currency)), zero(currency));

/** Fineract's `CommandProcessingResult` for a loan transaction. */
function transactionResult(loan: Loan, transactionId: number, changes: Record<string, unknown>) {
  return { officeId: loan.account.officeId, clientId: loan.account.clientId, loanId: loan.id, resourceId: transactionId, changes };
}

const portionsData = (p: Portions) =>
  Object.fromEntries(
    REPLAY_PARTS.map((part: ReplayPart) => [{ PRINCIPAL: 'principalPortion', INTEREST: 'interestPortion', FEE: 'feeChargesPortion', PENALTY: 'penaltyChargesPortion', OVERPAYMENT: 'overpaymentPortion' }[part], p[part].toApiNumber()])
  );

// ---------------------------------------------------------------------------------------------- repayment

/**
 * BR-TXN-01: the transaction an external id already names, answered as the original was when it is the
 * same kind on the same loan; a 403 when the id is taken by anything else. Undefined when the id is new.
 */
async function sameTransaction(tx: TxHandle, p: { loanId: number; externalId?: string | null | undefined }, types: readonly number[]): Promise<CommandOutput | undefined> {
  if (!p.externalId) return undefined;
  const existing = await findTransactionByExternalId(tx, p.externalId);
  if (!existing) return undefined;
  if (existing.loanId !== p.loanId || !types.includes(existing.type)) throw duplicateExternalId(p.externalId);
  const loan = await getLoan(tx, p.loanId);
  const original = (await findLoanTransaction(tx, loan.id, existing.id, loan.account.currency))!;
  return {
    result: transactionResult(loan, original.id, {
      transactionDate: original.date,
      transactionAmount: original.amount.toApiNumber(),
      externalId: p.externalId,
      duplicate: true, // [Extension]
      ...(original.type === LOAN_TRANSACTION_TYPE.RECOVERY_REPAYMENT && types.includes(LOAN_TRANSACTION_TYPE.REPAYMENT) ? { routedToRecovery: true } : {}),
      ...(original.reversed ? { reversed: true } : {})
    }),
    entity: 'loan',
    entityId: loan.id
  };
}

const repaymentSchema = z
  .object({
    loanId: entityId,
    transactionDate: date('transactionDate'),
    transactionAmount: amount('transactionAmount'),
    paymentTypeId: entityId.nullish(),
    externalId: text(100).nullish(),
    note: z.string().max(1000).nullish(),
    ...paymentDetail
  })
  .strict();

export const repayLoan = defineCommand({
  type: 'REPAYMENT_LOAN',
  permission: 'REPAYMENT_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  schema: repaymentSchema,
  // FR-TXN-02: exactly once. Basic callers (veend-tenant) send no key, so one is derived from what makes
  // two repayments the same; an Idempotency-Key or an externalId tells apart two equal repayments in a day.
  idempotency: 'required',
  deriveKey: (p) => ({
    loanId: p.loanId,
    transactionDate: p.transactionDate,
    transactionAmount: p.transactionAmount,
    paymentTypeId: p.paymentTypeId ?? null,
    externalId: p.externalId ?? null,
    note: p.note ?? null
  }),
  /** BR-TXN-02: a repayment dated more than `max-backdate-days` back waits for REPAYMENT_LOAN_CHECKER. */
  requiresChecker: backdatedBeyondLimit,
  settings: [CONFIGURATION.ROUTE_REPAYMENTS_TO_RECOVERY],
  async handle(ctx) {
    const { tx, payload: p, businessDate, audit } = ctx;

    // BR-TXN-01: an external id is used once, forever. The same repayment sent again gets the original,
    // also when it was booked as a recovery (BR-WO-02).
    const duplicate = await sameTransaction(tx, { loanId: p.loanId, externalId: p.externalId }, [LOAN_TRANSACTION_TYPE.REPAYMENT, LOAN_TRANSACTION_TYPE.RECOVERY_REPAYMENT]);
    if (duplicate) return duplicate;

    const loan = await lockLoan(tx, p.loanId);
    if (loan.account.status === LOAN_STATUS.WRITTEN_OFF && ctx.settings.get(CONFIGURATION.ROUTE_REPAYMENTS_TO_RECOVERY)?.enabled) {
      return bookRecovery(ctx, loan, { transactionDate: p.transactionDate, transactionAmount: p.transactionAmount, paymentTypeId: p.paymentTypeId, externalId: p.externalId, note: p.note }, true);
    }
    if (loan.account.status !== LOAN_STATUS.ACTIVE && loan.account.status !== LOAN_STATUS.OVERPAID) {
      // BR-TXN-03. [A version] Fineract's code for a repayment on a loan that is not active.
      throw new DomainRuleError('error.msg.loan.repayment.not.allowed', `Loan ${loan.id} is not active; it cannot take a repayment.`, loan.id, loan.account.status);
    }
    const currency = loan.account.currency;
    const value = repaymentAmount(p.transactionAmount, currency);
    checkValueDate(loan, p.transactionDate, businessDate);
    await checkPaymentType(tx, p.paymentTypeId);

    const rebooked = await rebook(ctx, loan, {
      add: {
        kind: 'REPAYMENT',
        amount: value,
        date: p.transactionDate,
        ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
        ...(p.externalId ? { externalId: p.externalId } : {})
      }
    });
    const added = rebooked.added!;
    audit({
      entity: 'loan_transaction',
      entityId: added.id,
      after: { loanId: loan.id, type: 'REPAYMENT', transactionDate: p.transactionDate, amount: value.toDb(), status: rebooked.account.status }
    });
    loanEvent(ctx, 'loan.repayment_posted', loan, {
      transactionId: added.id,
      transactionDate: p.transactionDate,
      amount: value.toDb(),
      ...Object.fromEntries(REPLAY_PARTS.map((part) => [part.toLowerCase(), added.portions[part].toDb()])),
      outstanding: outstanding(rebooked.balances, currency).toDb(),
      backdated: rebooked.reallocated.length > 0,
      ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
      ...(p.externalId ? { externalId: p.externalId } : {})
    });
    statusEvents(ctx, loan, rebooked);
    return {
      result: transactionResult(loan, added.id, {
        transactionDate: p.transactionDate,
        transactionAmount: value.toApiNumber(),
        ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
        ...(p.externalId ? { externalId: p.externalId } : {}),
        ...(p.note ? { note: p.note } : {}),
        // FR-TXN-01: the allocation, the new status and what is still owed. [Extension]
        ...portionsData(added.portions),
        outstandingLoanBalance: added.outstandingAfter.toApiNumber(),
        totalOutstanding: outstanding(rebooked.balances, currency).toApiNumber(),
        status: statusData(rebooked.account.status)
      }),
      entity: 'loan',
      entityId: loan.id
    };
  }
});

// ---------------------------------------------------------------------------------------------- undo / adjust

const adjustSchema = z
  .object({
    loanId: entityId,
    transactionId: entityId,
    transactionDate: date('transactionDate'),
    transactionAmount: amount('transactionAmount'),
    paymentTypeId: entityId.nullish(),
    externalId: text(100).nullish(),
    note: z.string().max(1000).nullish(),
    ...paymentDetail
  })
  .strict();

/** The facts the reversal policy needs, read before the handler runs (`requiresChecker`). */
async function reversalFacts(tenantKey: string, loanId: number, transactionId: number): Promise<{ date: string; rail?: string } | undefined> {
  return lendingRead(tenantKey, async (tx) => {
    const [row] = await tx.query<{ transaction_date: string; payment_type_id: string | null }>(
      "SELECT to_char(transaction_date, 'YYYY-MM-DD') AS transaction_date, payment_type_id FROM loan_transaction WHERE id = $1 AND loan_id = $2",
      [transactionId, loanId]
    );
    if (!row) return undefined;
    const rail = row.payment_type_id !== null ? (await findPaymentType(tx, Number(row.payment_type_id)))?.codeName : undefined;
    return { date: row.transaction_date, ...(rail !== undefined ? { rail } : {}) };
  });
}

/**
 * BR-TXN-07: undoing or adjusting a repayment waits for ADJUST_LOAN_CHECKER when it is dated more than
 * `reversal-window-days` back, or when the money came by Remita or IPPIS (payroll deductions: the spec
 * keeps their reversal to supervisors; a checker stands in for that role until roles are reviewed).
 */
async function reversalNeedsChecker(tx: TxHandle, p: { loanId: number; transactionId: number }, businessDate: string): Promise<boolean> {
  const facts = await reversalFacts(tx.tenantKey!, p.loanId, p.transactionId);
  if (!facts) return false; // the handler refuses it
  if (facts.rail !== undefined && CHECKED_REVERSAL_RAILS.includes(facts.rail)) return true;
  const window = await enabledValue(tx, CONFIGURATION.REVERSAL_WINDOW_DAYS);
  return window !== undefined && facts.date < addDays(businessDate, -window);
}

export const adjustLoanTransaction = defineCommand({
  type: 'ADJUST_LOAN',
  permission: 'ADJUST_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  idempotency: 'optional',
  schema: adjustSchema,
  requiresChecker: reversalNeedsChecker,
  async handle(ctx) {
    const { tx, payload: p, businessDate, audit } = ctx;
    const loan = await lockLoan(tx, p.loanId);
    const currency = loan.account.currency;
    const original = await findLoanTransaction(tx, loan.id, p.transactionId, currency, { lock: true });
    if (!original) {
      throw new EntityNotFoundError('error.msg.loan.transaction.id.invalid', `Transaction with identifier ${p.transactionId} does not exist for loan ${loan.id}`, p.transactionId);
    }
    if (original.reversed) {
      throw new DomainRuleError('error.msg.loan.transaction.is.reversed', `Transaction ${original.id} is already reversed.`, original.id); // [A version]
    }
    if (original.type === LOAN_TRANSACTION_TYPE.RECOVERY_REPAYMENT) {
      return undoRecovery(ctx, loan, original, { transactionDate: p.transactionDate, transactionAmount: p.transactionAmount, note: p.note });
    }
    const kind = KIND_OF.get(original.type);
    if (kind === undefined) {
      // A disbursement is undone with ?command=undodisbursal; accruals follow the schedule. [A version]
      throw new DomainRuleError(
        'error.msg.loan.transaction.update.not.allowed',
        `Transaction ${original.id} is not a repayment, waiver or refund; it cannot be undone or adjusted here.`,
        original.id
      );
    }
    const allowed: readonly number[] = [LOAN_STATUS.ACTIVE, LOAN_STATUS.CLOSED, LOAN_STATUS.OVERPAID];
    if (!allowed.includes(loan.account.status)) {
      throw new DomainRuleError('error.msg.loan.transaction.adjust.not.allowed', `Loan ${loan.id} is not active or closed; its transactions cannot change.`, loan.id, loan.account.status); // [A version]
    }
    const value = Money.of(p.transactionAmount, currency);
    if (kind !== 'REPAYMENT' && !value.isZero()) {
      // Fineract adjusts only repayments; a waiver or refund is undone (amount 0) and made again. [A version]
      throw new DomainRuleError('error.msg.loan.transaction.update.not.allowed', `Transaction ${original.id} can only be undone, with a transactionAmount of 0.`, original.id);
    }
    const replacement = value.isZero() ? undefined : repaymentAmount(p.transactionAmount, currency);
    if (replacement) {
      checkValueDate(loan, p.transactionDate, businessDate);
      await checkPaymentType(tx, p.paymentTypeId);
      if (p.externalId && (await findTransactionByExternalId(tx, p.externalId))) throw duplicateExternalId(p.externalId);
    }
    // A closed loan takes the replacement too: the reversal makes it owe again (the status follows in the replay).
    const rebooked = await rebook(ctx, loan, {
      reverse: original,
      ...(replacement
        ? {
            add: {
              kind: 'REPAYMENT',
              amount: replacement,
              date: p.transactionDate,
              ...((p.paymentTypeId ?? original.paymentTypeId) ? { paymentTypeId: (p.paymentTypeId ?? original.paymentTypeId)! } : {}),
              ...(p.externalId ? { externalId: p.externalId } : {})
            }
          }
        : {})
    });
    audit({
      entity: 'loan_transaction',
      entityId: original.id,
      before: { reversed: false, amount: original.amount.toDb(), transactionDate: original.date },
      after: { reversed: true, ...(rebooked.added ? { replacedBy: rebooked.added.id } : {}), status: rebooked.account.status }
    });
    loanEvent(ctx, 'loan.transaction_reversed', loan, {
      transactionId: original.id,
      transactionDate: original.date,
      amount: original.amount.toDb(),
      ...(rebooked.added ? { replacementTransactionId: rebooked.added.id, replacementAmount: replacement!.toDb() } : {}),
      outstanding: outstanding(rebooked.balances, currency).toDb()
    });
    if (rebooked.added) {
      loanEvent(ctx, 'loan.repayment_posted', loan, {
        transactionId: rebooked.added.id,
        transactionDate: p.transactionDate,
        amount: replacement!.toDb(),
        ...Object.fromEntries(REPLAY_PARTS.map((part) => [part.toLowerCase(), rebooked.added!.portions[part].toDb()])),
        outstanding: outstanding(rebooked.balances, currency).toDb(),
        backdated: true,
        adjusts: original.id
      });
    }
    statusEvents(ctx, loan, rebooked);
    return {
      // Fineract answers an undo with the reversed transaction, an adjustment with the new one.
      result: transactionResult(loan, rebooked.added?.id ?? original.id, {
        transactionDate: p.transactionDate,
        transactionAmount: value.toApiNumber(),
        ...(p.note ? { note: p.note } : {}),
        reversedTransactionId: original.id, // [Extension]
        status: statusData(rebooked.account.status)
      }),
      entity: 'loan',
      entityId: loan.id
    };
  }
});

// ---------------------------------------------------------------------------------------------- waive interest

const waiveSchema = z
  .object({
    loanId: entityId,
    transactionDate: date('transactionDate'),
    transactionAmount: amount('transactionAmount'),
    externalId: text(100).nullish(),
    note: z.string().max(1000).nullish()
  })
  .strict();

/** BR-TXN-02 for any value-dated loan transaction: more than `max-backdate-days` back waits for a checker. */
async function backdatedBeyondLimit(tx: TxHandle, p: { transactionDate: string }, businessDate: string): Promise<boolean> {
  const maxDays = await enabledValue(tx, CONFIGURATION.MAX_BACKDATE_DAYS);
  return maxDays !== undefined && p.transactionDate < addDays(businessDate, -maxDays);
}

/**
 * Waive interest (FR-TXN-07; Fineract `?command=waiveinterest`, WAIVEINTERESTPORTION_LOAN): the borrower no
 * longer owes `transactionAmount` of interest, taken off the installments in due-date order as of the
 * value date. Only an active loan; not more than the interest outstanding then. Posts WAIVE_INTEREST
 * (income reversed against the receivable) under accrual rules, nothing under cash. A waiver that clears
 * everything owed closes the loan.
 */
export const waiveInterest = defineCommand({
  type: 'WAIVEINTERESTPORTION_LOAN',
  permission: 'WAIVEINTERESTPORTION_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  schema: waiveSchema,
  idempotency: 'required',
  deriveKey: (p) => ({ loanId: p.loanId, transactionDate: p.transactionDate, transactionAmount: p.transactionAmount, externalId: p.externalId ?? null, note: p.note ?? null }),
  requiresChecker: backdatedBeyondLimit,
  async handle(ctx) {
    const { tx, payload: p, businessDate, audit } = ctx;
    const loan = await lockLoan(tx, p.loanId);
    if (loan.account.status !== LOAN_STATUS.ACTIVE) {
      throw new DomainRuleError('error.msg.loan.waive.interest.not.allowed', `Loan ${loan.id} is not active; no interest can be waived.`, loan.id, loan.account.status); // [A version]
    }
    const currency = loan.account.currency;
    const value = repaymentAmount(p.transactionAmount, currency);
    checkValueDate(loan, p.transactionDate, businessDate);
    if (p.externalId && (await findTransactionByExternalId(tx, p.externalId))) throw duplicateExternalId(p.externalId);
    const rebooked = await rebook(ctx, loan, { add: { kind: 'WAIVE_INTEREST', amount: value, date: p.transactionDate, ...(p.externalId ? { externalId: p.externalId } : {}) } });
    const added = rebooked.added!;
    audit({ entity: 'loan_transaction', entityId: added.id, after: { loanId: loan.id, type: 'WAIVE_INTEREST', transactionDate: p.transactionDate, amount: value.toDb(), status: rebooked.account.status } });
    loanEvent(ctx, 'loan.interest_waived', loan, {
      transactionId: added.id,
      transactionDate: p.transactionDate,
      amount: value.toDb(),
      outstanding: outstanding(rebooked.balances, currency).toDb(),
      ...(p.externalId ? { externalId: p.externalId } : {})
    });
    statusEvents(ctx, loan, rebooked);
    return {
      result: transactionResult(loan, added.id, {
        transactionDate: p.transactionDate,
        transactionAmount: value.toApiNumber(),
        ...(p.externalId ? { externalId: p.externalId } : {}),
        ...(p.note ? { note: p.note } : {}),
        totalOutstanding: outstanding(rebooked.balances, currency).toApiNumber(), // [Extension]
        status: statusData(rebooked.account.status) // [Extension]
      }),
      entity: 'loan',
      entityId: loan.id
    };
  }
});

// ---------------------------------------------------------------------------------------------- refund

const refundSchema = z
  .object({
    loanId: entityId,
    transactionDate: date('transactionDate'),
    transactionAmount: amount('transactionAmount'),
    paymentTypeId: entityId.nullish(),
    externalId: text(100).nullish(),
    note: z.string().max(1000).nullish(),
    ...paymentDetail
  })
  .strict();

/**
 * Refund of an overpayment (FR-TXN-06; Fineract `?command=creditBalanceRefund`, CREDITBALANCEREFUND_LOAN):
 * pays back to the borrower part or all of what the loan holds for them. Only an overpaid loan; not more
 * than the overpayment held on the value date. Posts REFUND (the overpayment liability against the fund
 * source, or the payment type's clearing account). Refunding it all closes the loan (700 → 600).
 */
export const refundOverpayment = defineCommand({
  type: 'CREDITBALANCEREFUND_LOAN',
  permission: 'CREDITBALANCEREFUND_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  schema: refundSchema,
  idempotency: 'required',
  deriveKey: (p) => ({
    loanId: p.loanId,
    transactionDate: p.transactionDate,
    transactionAmount: p.transactionAmount,
    paymentTypeId: p.paymentTypeId ?? null,
    externalId: p.externalId ?? null,
    note: p.note ?? null
  }),
  requiresChecker: backdatedBeyondLimit,
  async handle(ctx) {
    const { tx, payload: p, businessDate, audit } = ctx;
    const loan = await lockLoan(tx, p.loanId);
    if (loan.account.status !== LOAN_STATUS.OVERPAID) {
      // [A version] Fineract's code for a credit balance refund on a loan that is not overpaid.
      throw new DomainRuleError('error.msg.loan.refund.not.allowed', `Loan ${loan.id} is not overpaid; there is nothing to refund.`, loan.id, loan.account.status);
    }
    const currency = loan.account.currency;
    const value = repaymentAmount(p.transactionAmount, currency);
    checkValueDate(loan, p.transactionDate, businessDate);
    await checkPaymentType(tx, p.paymentTypeId);
    if (p.externalId && (await findTransactionByExternalId(tx, p.externalId))) throw duplicateExternalId(p.externalId);
    const rebooked = await rebook(ctx, loan, {
      add: {
        kind: 'REFUND',
        amount: value,
        date: p.transactionDate,
        ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
        ...(p.externalId ? { externalId: p.externalId } : {})
      }
    });
    const added = rebooked.added!;
    audit({ entity: 'loan_transaction', entityId: added.id, after: { loanId: loan.id, type: 'CREDIT_BALANCE_REFUND', transactionDate: p.transactionDate, amount: value.toDb(), status: rebooked.account.status } });
    loanEvent(ctx, 'loan.overpayment_refunded', loan, {
      transactionId: added.id,
      transactionDate: p.transactionDate,
      amount: value.toDb(),
      overpaid: (rebooked.balances.get('OVERPAYMENT') ?? zero(currency)).toDb(),
      ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
      ...(p.externalId ? { externalId: p.externalId } : {})
    });
    statusEvents(ctx, loan, rebooked);
    return {
      result: transactionResult(loan, added.id, {
        transactionDate: p.transactionDate,
        transactionAmount: value.toApiNumber(),
        ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
        ...(p.externalId ? { externalId: p.externalId } : {}),
        ...(p.note ? { note: p.note } : {}),
        totalOverpaid: (rebooked.balances.get('OVERPAYMENT') ?? zero(currency)).toApiNumber(), // [Extension]
        status: statusData(rebooked.account.status) // [Extension]
      }),
      entity: 'loan',
      entityId: loan.id
    };
  }
});

// ---------------------------------------------------------------------------------------------- write-off

const COMPONENTS = ['PRINCIPAL', 'INTEREST', 'FEE', 'PENALTY'] as const;
type Component = (typeof COMPONENTS)[number];
const RECEIVABLE: Readonly<Record<'INTEREST' | 'FEE' | 'PENALTY', string>> = { INTEREST: 'INTEREST_RECEIVABLE', FEE: 'FEES_RECEIVABLE', PENALTY: 'PENALTIES_RECEIVABLE' };

const writeOffSchema = z
  .object({
    loanId: entityId,
    transactionDate: date('transactionDate'),
    externalId: text(100).nullish(),
    // FR-WO-01: a code value id, stored for the write-off register but not checked until the codes module. [A version]
    writeoffReasonId: z.number().int().positive().nullish(),
    note: z.string().max(1000).nullish()
  })
  .strict();

/**
 * Write off a loan (Fineract `?command=writeoff`, WRITEOFF_LOAN): everything it still owes comes off every
 * installment and it closes as written off (601). The loss posted is the principal plus only the interest,
 * fees and penalties booked and unpaid, read from the loan's receivable roles (decided 2026-12-11, option
 * (a)): under ACCRUAL_PERIODIC, interest not yet accrued is dropped without a posting. Only an active loan,
 * dated not before its last repayment, waiver or refund.
 */
export const writeOffLoan = defineCommand({
  type: 'WRITEOFF_LOAN',
  permission: 'WRITEOFF_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  schema: writeOffSchema,
  idempotency: 'optional',
  requiresChecker: backdatedBeyondLimit,
  async handle(ctx) {
    const { tx, payload: p, businessDate, audit, commandId, principal } = ctx;
    const loan = await lockLoan(tx, p.loanId);
    // FR-WO-08: a bulk write-off resent with the same externalIds answers each loan as it was first written
    // off, so a retried batch writes nothing twice (BR-TXN-01, as repayments do).
    const duplicate = await sameTransaction(tx, { loanId: p.loanId, externalId: p.externalId }, [LOAN_TRANSACTION_TYPE.WRITEOFF]);
    if (duplicate) return duplicate;
    if (loan.account.status !== LOAN_STATUS.ACTIVE) {
      throw new DomainRuleError('error.msg.loan.writeoff.not.allowed', `Loan ${loan.id} is not active; it cannot be written off.`, loan.id, loan.account.status); // [A version]
    }
    const currency = loan.account.currency;
    const on = p.transactionDate;
    checkValueDate(loan, on, businessDate);
    const last = (await loanTransactions(tx, loan.id, currency)).filter((t) => KIND_OF.has(t.type) && !t.reversed).at(-1);
    if (last && on < last.date) {
      throw new DomainRuleError(
        'error.msg.loan.writeoff.date.cannot.be.before.last.transaction.date', // [A version]
        `The write-off date ${on} is before the last transaction, on ${last.date}.`,
        on,
        last.date
      );
    }

    // What each installment still owes, by component.
    const owedBy = (await loanInstallments(tx, loan.id, currency)).map((i) => ({
      number: i.number,
      parts: Object.fromEntries(
        COMPONENTS.map((c) => [c, Money.max((i.components[c] ?? zero(currency)).minus(i.paid?.[c] ?? zero(currency)), zero(currency))])
      ) as Record<Component, Money>
    }));
    const total = (c: Component) => owedBy.reduce((sum, i) => sum.plus(i.parts[c]), zero(currency));
    const ledger = await loanRoleBalances(tx, loan.id, currency);
    const booked = Object.fromEntries((['INTEREST', 'FEE', 'PENALTY'] as const).map((c) => [c, ledger.get(RECEIVABLE[c]) ?? zero(currency)]));
    // Interest held in suspense (a credit balance) was booked but is not a loss (BR-WO-04c).
    const suspended = (ledger.get('INTEREST_IN_SUSPENSE') ?? zero(currency)).negated();

    const id = await insertTransaction(tx, {
      loanId: loan.id,
      type: LOAN_TRANSACTION_TYPE.WRITEOFF,
      date: on,
      amount: COMPONENTS.reduce((sum, c) => sum.plus(total(c)), zero(currency)),
      principal: total('PRINCIPAL'),
      interest: total('INTEREST'),
      fee: total('FEE'),
      penalty: total('PENALTY'),
      outstandingAfter: zero(currency),
      ...(p.externalId ? { externalId: p.externalId } : {}),
      commandId,
      createdBy: actorOf(principal)
    }).catch((err: unknown) => {
      if (uniqueViolation(err) === 'loan_transaction_external_id') throw duplicateExternalId(p.externalId ?? undefined);
      throw err;
    });
    const event = await engine(() => writeOffEvent(loan.account, { balances: loan.balances, date: on, source: source(id), booked, suspended }));
    const { account: after, entries } = await apply(ctx, loan, event);
    await saveWrittenOff(tx, loan.id, owedBy);
    await tx.execute('UPDATE loan SET writeoff_reason_id = $2, updated_at = now() WHERE id = $1', [loan.id, p.writeoffReasonId ?? null]);

    const loss = entries.reduce((sum, e) => sum.plus(e.lines.filter((l) => l.role === 'LOSSES_WRITTEN_OFF' && l.side === 'DEBIT').reduce((s2, l) => s2.plus(l.amount), zero(currency))), zero(currency));
    const written = event.data as { posted?: Record<string, string>; suspended?: string } | undefined;
    const fromSuspense = Money.of(written?.suspended ?? '0', currency);
    const dropped = (['INTEREST', 'FEE', 'PENALTY'] as const)
      .reduce((sum, c) => sum.plus(total(c)).minus(Money.of(written?.posted?.[c] ?? total(c).toDb(), currency)), zero(currency))
      .minus(fromSuspense);
    audit({ entity: 'loan', entityId: loan.id, before: { status: loan.account.status }, after: { status: after.status, writtenOffOn: on, transactionId: id, loss: loss.toDb() } });
    loanEvent(ctx, 'loan.written_off', loan, {
      transactionId: id,
      transactionDate: on,
      principal: total('PRINCIPAL').toDb(),
      interest: total('INTEREST').toDb(),
      fees: total('FEE').toDb(),
      penalties: total('PENALTY').toDb(),
      loss: loss.toDb(),
      notBooked: dropped.toDb(),
      fromSuspense: fromSuspense.toDb()
    });
    return {
      result: transactionResult(loan, id, {
        transactionDate: on,
        ...(p.externalId ? { externalId: p.externalId } : {}),
        ...(p.note ? { note: p.note } : {}),
        // [Extension] what was written off, the loss posted, and what was never booked so posts nothing.
        writtenOffAmount: COMPONENTS.reduce((sum, c) => sum.plus(total(c)), zero(currency)).toApiNumber(),
        lossPosted: loss.toApiNumber(),
        notBooked: dropped.toApiNumber(),
        interestFromSuspense: fromSuspense.toApiNumber(),
        status: statusData(after.status)
      }),
      entity: 'loan',
      entityId: loan.id
    };
  }
});

const undoWriteOffSchema = z.object({ loanId: entityId, note: z.string().max(1000).nullish() }).strict();

/**
 * Undo a write-off (Fineract `?command=undowriteoff`, UNDOWRITEOFF_LOAN): the write-off's entries are
 * reversed, the installments owe again what it took off, and the loan is active. It always waits for a
 * checker (UNDOWRITEOFF_LOAN_CHECKER; writeoff-provisioning BR-WO-03), unless the caller holds
 * CHECKER_SUPER_USER, like any maker-checker hold.
 */
export const undoWriteOffLoan = defineCommand({
  type: 'UNDOWRITEOFF_LOAN',
  permission: 'UNDOWRITEOFF_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  schema: undoWriteOffSchema,
  idempotency: 'optional',
  requiresChecker: () => Promise.resolve(true),
  async handle(ctx) {
    const { tx, payload: p, businessDate, audit, commandId } = ctx;
    const loan = await lockLoan(tx, p.loanId);
    if (loan.account.status !== LOAN_STATUS.WRITTEN_OFF) {
      throw new DomainRuleError('error.msg.loan.undo.writeoff.not.allowed', `Loan ${loan.id} is not written off.`, loan.id, loan.account.status); // [A version]
    }
    const history = await loanTransactions(tx, loan.id, loan.account.currency);
    const writeOff = history.filter((t) => t.type === LOAN_TRANSACTION_TYPE.WRITEOFF && !t.reversed).at(-1);
    if (!writeOff) throw new Error(`Loan ${loan.id} is written off but has no write-off transaction`);
    // BR-WO-03: not once a recovery came in; undo the recoveries first.
    const recovery = history.find((t) => t.type === LOAN_TRANSACTION_TYPE.RECOVERY_REPAYMENT && !t.reversed);
    if (recovery) {
      throw new DomainRuleError(
        'error.msg.loan.undo.writeoff.not.allowed.recovery.exists', // [A version] Fineract 1.9 does not check this.
        `Loan ${loan.id} has a recovery payment (${recovery.id}) since its write-off; undo the recovery first.`,
        loan.id,
        recovery.id
      );
    }
    await reverseSourceEntries(accountContext(ctx), source(writeOff.id), { comments: `Undo write-off ${writeOff.id}` });
    await reverseTransactions(tx, [writeOff.id], businessDate, commandId);
    const { account: after } = await apply(
      ctx,
      loan,
      undoWriteOffEvent({
        writtenOff: { PRINCIPAL: writeOff.principal, INTEREST: writeOff.interest, FEE: writeOff.fee, PENALTY: writeOff.penalty },
        date: businessDate,
        source: source(writeOff.id)
      })
    );
    await saveWrittenOff(tx, loan.id, 'undo');
    await tx.execute('UPDATE loan SET writeoff_reason_id = NULL, updated_at = now() WHERE id = $1', [loan.id]);
    audit({ entity: 'loan', entityId: loan.id, before: { status: loan.account.status, writtenOffOn: writeOff.date }, after: { status: after.status } });
    loanEvent(ctx, 'loan.writeoff_undone', loan, { transactionId: writeOff.id, writtenOffOn: writeOff.date });
    return {
      result: transactionResult(loan, writeOff.id, { ...(p.note ? { note: p.note } : {}), status: statusData(after.status) }),
      entity: 'loan',
      entityId: loan.id
    };
  }
});

// ---------------------------------------------------------------------------------------------- recovery

/**
 * Book a recovery payment on a written-off loan (FR-WO-03): Dr fund source (or the rail's clearing account),
 * Cr INCOME_FROM_RECOVERY; the loan owes nothing and stays written off. Dated from the write-off to the
 * business date, and not more than the write-off less what recoveries have already brought in. `routed`
 * marks a repayment booked as a recovery (BR-WO-02).
 */
interface RecoveryRequest {
  transactionDate: string;
  transactionAmount: string;
  paymentTypeId?: number | null | undefined;
  externalId?: string | null | undefined;
  note?: string | null | undefined;
}

async function bookRecovery(ctx: CommandContext<unknown>, loan: Loan, p: RecoveryRequest, routed: boolean) {
  const { tx, businessDate, audit, commandId, principal } = ctx;
  const currency = loan.account.currency;
  const value = repaymentAmount(p.transactionAmount, currency);
  const on = p.transactionDate;
  checkValueDate(loan, on, businessDate);
  const history = await loanTransactions(tx, loan.id, currency);
  const writeOff = history.filter((t) => t.type === LOAN_TRANSACTION_TYPE.WRITEOFF && !t.reversed).at(-1);
  if (!writeOff) throw new Error(`Loan ${loan.id} is written off but has no write-off transaction`);
  if (on < writeOff.date) {
    throw new DomainRuleError(
      'error.msg.loan.recovery.date.cannot.be.before.writeoff.date', // [A version]
      `The recovery date ${on} is before the write-off, on ${writeOff.date}.`,
      on,
      writeOff.date
    );
  }
  const recovered = history.filter((t) => t.type === LOAN_TRANSACTION_TYPE.RECOVERY_REPAYMENT && !t.reversed).reduce((sum, t) => sum.plus(t.amount), zero(currency));
  // Fineract compares with the whole write-off; this also counts what was already recovered.
  if (value.isGreaterThan(writeOff.amount.minus(recovered))) {
    throw new DomainRuleError(
      'error.msg.loan.transaction.cannot.be.greater.than.total.written.off',
      'The transaction amount cannot greater than the remaining written off amount.',
      value.toApiNumber(),
      writeOff.amount.minus(recovered).toApiNumber()
    );
  }
  await checkPaymentType(tx, p.paymentTypeId);
  const id = await insertTransaction(tx, {
    loanId: loan.id,
    type: LOAN_TRANSACTION_TYPE.RECOVERY_REPAYMENT,
    date: on,
    amount: value,
    outstandingAfter: zero(currency),
    ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
    ...(p.externalId ? { externalId: p.externalId } : {}),
    commandId,
    createdBy: actorOf(principal)
  }).catch((err: unknown) => {
    if (uniqueViolation(err) === 'loan_transaction_external_id') throw duplicateExternalId(p.externalId ?? undefined);
    throw err;
  });
  const event = await engine(() =>
    recoveryEvent(loan.account, { amount: value, date: on, ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}), source: source(id) })
  );
  await apply(ctx, loan, event);
  const totalRecovered = recovered.plus(value);
  audit({ entity: 'loan_transaction', entityId: id, after: { loanId: loan.id, type: 'RECOVERY_REPAYMENT', transactionDate: on, amount: value.toDb(), routed } });
  loanEvent(ctx, 'loan.recovery_posted', loan, {
    transactionId: id,
    transactionDate: on,
    amount: value.toDb(),
    totalRecovered: totalRecovered.toDb(),
    routedFromRepayment: routed,
    ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
    ...(p.externalId ? { externalId: p.externalId } : {})
  });
  return {
    result: transactionResult(loan, id, {
      transactionDate: on,
      transactionAmount: value.toApiNumber(),
      ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
      ...(p.externalId ? { externalId: p.externalId } : {}),
      ...(p.note ? { note: p.note } : {}),
      // [Extension] what recoveries have brought in, and whether a repayment was booked as one.
      totalRecovered: totalRecovered.toApiNumber(),
      ...(routed ? { routedToRecovery: true } : {}),
      status: statusData(loan.account.status)
    }),
    entity: 'loan',
    entityId: loan.id
  };
}

/**
 * Undo a recovery payment (`POST /loans/{id}/transactions/{txId}?command=undo`, ADJUST_LOAN): its entries
 * are reversed. It can only be undone, not adjusted; the loan stays written off.
 */
async function undoRecovery(
  ctx: CommandContext<unknown>,
  loan: Loan,
  original: LoanTransaction,
  p: { transactionDate: string; transactionAmount: string; note?: string | null | undefined }
) {
  const { tx, businessDate, audit, commandId } = ctx;
  if (!Money.of(p.transactionAmount, loan.account.currency).isZero()) {
    throw new DomainRuleError('error.msg.loan.transaction.update.not.allowed', `Recovery ${original.id} can only be undone, with a transactionAmount of 0.`, original.id); // [A version]
  }
  await reverseSourceEntries(accountContext(ctx), source(original.id), { comments: `Undo recovery ${original.id}` });
  await reverseTransactions(tx, [original.id], businessDate, commandId);
  audit({ entity: 'loan_transaction', entityId: original.id, before: { reversed: false, amount: original.amount.toDb(), transactionDate: original.date }, after: { reversed: true } });
  loanEvent(ctx, 'loan.transaction_reversed', loan, { transactionId: original.id, transactionDate: original.date, amount: original.amount.toDb(), recovery: true });
  return {
    result: transactionResult(loan, original.id, {
      transactionDate: p.transactionDate,
      transactionAmount: 0,
      ...(p.note ? { note: p.note } : {}),
      reversedTransactionId: original.id, // [Extension]
      status: statusData(loan.account.status)
    }),
    entity: 'loan',
    entityId: loan.id
  };
}

/**
 * A recovery payment on a written-off loan (Fineract `?command=recoverypayment`, RECOVERYPAYMENT_LOAN;
 * writeoff-provisioning FR-WO-03). Exactly once, like a repayment (FR-TXN-02); one dated more than
 * `max-backdate-days` back waits for RECOVERYPAYMENT_LOAN_CHECKER.
 */
export const recoveryPayment = defineCommand({
  type: 'RECOVERYPAYMENT_LOAN',
  permission: 'RECOVERYPAYMENT_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  schema: repaymentSchema,
  idempotency: 'required',
  deriveKey: (p) => ({
    loanId: p.loanId,
    transactionDate: p.transactionDate,
    transactionAmount: p.transactionAmount,
    paymentTypeId: p.paymentTypeId ?? null,
    externalId: p.externalId ?? null,
    note: p.note ?? null
  }),
  requiresChecker: backdatedBeyondLimit,
  async handle(ctx) {
    const { tx, payload: p } = ctx;
    const duplicate = await sameTransaction(tx, { loanId: p.loanId, externalId: p.externalId }, [LOAN_TRANSACTION_TYPE.RECOVERY_REPAYMENT]);
    if (duplicate) return duplicate;
    const loan = await lockLoan(tx, p.loanId);
    if (loan.account.status !== LOAN_STATUS.WRITTEN_OFF) {
      throw invalid('id', 'error.msg.loan.account.is.not.written.off', 'Recovery repayments may only be made on loans which are written off');
    }
    return bookRecovery(ctx, loan, { transactionDate: p.transactionDate, transactionAmount: p.transactionAmount, paymentTypeId: p.paymentTypeId, externalId: p.externalId, note: p.note }, false);
  }
});

export const LOAN_TRANSACTION_COMMANDS = [repayLoan, adjustLoanTransaction, waiveInterest, refundOverpayment, writeOffLoan, undoWriteOffLoan, recoveryPayment];
