/**
 * The loan lifecycle commands (05-modules/loan-lifecycle.md FR-LN-01..06; compat L3-L7): submit, approve,
 * undo approval, reject, withdraw, disburse and undo disbursal. Every status and money change goes through
 * the LoanEngine's events and the account kernel's `applyEvent` (ADR-011), so the loan's balances, status
 * history and journal entries move together in the command's transaction.
 *
 * Refusal codes follow Fineract's patterns; those not confirmed against the pinned release are marked
 * [A version] (D12).
 */

import { z } from 'zod';
import { defineCommand, type CommandContext } from '../../../platform/commands/define.js';
import { DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../../platform/commands/errors.js';
import type { Principal } from '../../../platform/iam/principal.js';
import { addDays } from '../../../platform/business-date/index.js';
import { CONFIGURATION, enabledValue } from '../../../platform/configuration/index.js';
import { Money } from '../../../platform/money/index.js';
import { uniqueViolation, type TxHandle } from '../../../platform/tx/index.js';
import { applyEvent, openAccount, updateTerms, type AccountContext, type AccountEvent } from '../../../kernel/account/contract.js';
import { reverseSourceEntries } from '../../../kernel/accounting/contract.js';
import { CLIENT_STATUS, findClient } from '../../../kernel/clients/contract.js';
import { findPaymentType, workingDayCalendar } from '../../../kernel/organisation/contract.js';
import { DateError, ScheduleDateError, ScheduleError, type ScheduleCharge, type ScheduleOptions, type ScheduleTerms } from '../../../kernel/schedule/contract.js';
import { disbursementEvent, LoanEventError, transitionEvent, undoDisbursalEvent, type LoanAccount } from '../engine/events.js';
import { LOAN_STATUS, LOAN_STATUS_ENUM, type LoanStatusCode } from '../engine/status.js';
import { ALLOCATION_STRATEGY_CODES, loanSchedule, LoanTermsError, type AllocationStrategyCode, type LoanTerms } from '../engine/terms.js';
import { findProduct, isActiveOn, productNotFound } from '../products/store.js';
import { entityId, text } from '../shared.js';
import { applyLoanDatatables } from './datatables.js';
import {
  getLoan,
  insertTransaction,
  LOAN_TRANSACTION_TYPE,
  loanTransactions,
  reverseTransactions,
  saveSchedule,
  type Loan
} from './store.js';

const RESOURCE = 'loan';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const actorOf = (p: Principal): string => p.username ?? `${p.actorType}:${p.actorId}`;

const blank = (name: string) => ({ message: `The parameter \`${name}\` is mandatory.`, params: { fineractCode: `validation.msg.${RESOURCE}.${name}.cannot.be.blank` } });
const date = (name: string) =>
  z.string({ required_error: blank(name).message, invalid_type_error: blank(name).message }).regex(ISO_DATE, { message: `The parameter \`${name}\` must be a date.` });
const note = z.string().max(1000).nullish();
const loanId = entityId;

/** What writing to a loan needs from a command's context, or from close of business's (a COB step's). */
export type LoanWriteContext = Pick<CommandContext<unknown>, 'tx' | 'commandId' | 'businessDate' | 'principal' | 'emit'>;

/** The account kernel's context from a command's. */
export const accountContext = (ctx: LoanWriteContext): AccountContext => ({
  tx: ctx.tx,
  commandId: ctx.commandId,
  businessDate: ctx.businessDate,
  principal: ctx.principal,
  emit: (e) => ctx.emit(e)
});

const statusData = (status: number) => ({ id: status, ...LOAN_STATUS_ENUM[status as LoanStatusCode] });

/** Fineract's `CommandProcessingResult` for a loan. */
const loanResult = (loan: Pick<Loan, 'id' | 'account'>, changes?: Record<string, unknown>) => ({
  officeId: loan.account.officeId,
  clientId: loan.account.clientId,
  loanId: loan.id,
  resourceId: loan.id,
  ...(changes && Object.keys(changes).length > 0 ? { changes } : {})
});

function loanEvent(ctx: CommandContext<unknown>, type: string, loan: Pick<Loan, 'id' | 'account'>, data: Record<string, unknown> = {}): void {
  ctx.emit({
    type,
    aggregate: { type: 'loan', id: loan.id },
    data: { loanId: loan.id, clientId: loan.account.clientId, officeId: loan.account.officeId, externalId: loan.account.externalId ?? null, ...data }
  });
}

/** Engine and schedule errors as Fineract-style refusals. */
async function engine<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof LoanEventError) throw new DomainRuleError(err.code, err.message);
    if (err instanceof ScheduleError || err instanceof ScheduleDateError || err instanceof DateError || err instanceof LoanTermsError) {
      // [A version] Fineract has no single code for a schedule it cannot build.
      throw new DomainRuleError('error.msg.loan.schedule.cannot.be.generated', err.message);
    }
    throw err;
  }
}

function notFuture(field: string, value: string, businessDate: string): void {
  if (value > businessDate) {
    // [A version]
    throw new DomainRuleError(`validation.msg.${RESOURCE}.${field}.cannot.be.a.future.date`, `The date ${value} for \`${field}\` is after the business date ${businessDate}.`, value);
  }
}

function notBefore(code: string, message: string, value: string, earliest: string | undefined): void {
  if (earliest !== undefined && value < earliest) throw new DomainRuleError(code, message, value, earliest);
}

async function activeClient(tx: TxHandle, clientId: number) {
  const client = await findClient(tx, clientId);
  if (!client) throw new EntityNotFoundError('error.msg.client.id.invalid', `Client with identifier ${clientId} does not exist`, clientId);
  if (client.status !== CLIENT_STATUS.ACTIVE) {
    // [A version] Fineract's ClientNotActiveException.
    throw new DomainRuleError('error.msg.client.not.active.exception', `Client with identifier ${clientId} is not active.`, clientId);
  }
  return client;
}

async function apply(ctx: LoanWriteContext, loan: Loan, event: AccountEvent) {
  return engine(() => applyEvent<LoanTerms>(accountContext(ctx), loan.account.ref, event));
}

async function setTerms(ctx: CommandContext<unknown>, loan: Loan, terms: LoanTerms): Promise<LoanAccount> {
  return (await engine(() => updateTerms<LoanTerms>(accountContext(ctx), loan.account.ref, terms))) as LoanAccount;
}

const source = (id: number) => ({ type: 'LOAN_TRANSACTION', id });

/** Schedules use the tenant's working days and do not move off holidays, as calculateLoanSchedule does. */
const scheduleOptions = async (tx: TxHandle): Promise<ScheduleOptions> => ({ calendar: await workingDayCalendar(tx), applyHolidays: false });

// ---------------------------------------------------------------------------------------------- submit

const datatables = z.array(z.object({ registeredTableName: z.string().min(1), data: z.record(z.string(), z.unknown()) }).strict()).max(20);

const createSchema = z
  .object({
    clientId: entityId,
    productId: entityId,
    /** The product version the API read the terms from; a product changed since is refused. */
    productVersion: z.number().int().positive(),
    submittedOnDate: date('submittedOnDate'),
    externalId: text(100).optional(),
    accountNo: text(20).optional(),
    submittedOnNote: z.string().max(500).optional(),
    /** The schedule terms and charges as the API resolved them from the application and the product. */
    schedule: z.record(z.string(), z.unknown()),
    charges: z.array(z.record(z.string(), z.unknown())).max(50),
    strategy: z.enum(ALLOCATION_STRATEGY_CODES as [AllocationStrategyCode, ...AllocationStrategyCode[]]),
    datatables: datatables.optional(),
    strict: z.boolean().optional()
  })
  .strict();

export const createLoan = defineCommand({
  type: 'CREATE_LOAN',
  permission: 'CREATE_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  idempotency: 'optional',
  schema: createSchema,
  async handle(ctx) {
    const { tx, payload: p, businessDate, principal, audit } = ctx;
    const client = await activeClient(tx, p.clientId);
    const product = await findProduct(tx, p.productId);
    if (!product) throw productNotFound(p.productId);
    if (product.version !== p.productVersion) {
      // [Extension] The terms were read from a version that has since changed; the caller retries.
      throw new DomainRuleError('error.msg.loanproduct.changed', `Loan product ${product.id} changed while the application was read; retry.`, product.id);
    }
    if (!isActiveOn(product, p.submittedOnDate)) {
      // [A version]
      throw new DomainRuleError('error.msg.loanproduct.not.active', `Loan product ${product.id} is not open on ${p.submittedOnDate}.`, product.id, p.submittedOnDate);
    }
    notFuture('submittedOnDate', p.submittedOnDate, businessDate);
    notBefore(
      'error.msg.loan.submittal.date.cannot.be.before.client.activation.date', // [A version]
      `The submitted date ${p.submittedOnDate} is before the client's activation date.`,
      p.submittedOnDate,
      client.activationDate
    );
    const schedule = p.schedule as unknown as ScheduleTerms;
    notBefore(
      'error.msg.loan.expected.disbursement.date.cannot.be.before.submittal.date', // [A version]
      `The expected disbursement date ${schedule.expectedDisbursementDate} is before the submitted date.`,
      schedule.expectedDisbursementDate,
      p.submittedOnDate
    );
    const terms: LoanTerms = {
      schedule,
      charges: p.charges as unknown as ScheduleCharge[],
      accountingRule: product.terms.accountingRule,
      strategy: p.strategy
    };
    const actx = accountContext(ctx);
    const opened = await engine(() =>
      openAccount<LoanTerms>(actx, {
        kind: 'LOAN',
        clientId: client.id,
        officeId: client.officeId,
        productId: product.id,
        productVersion: product.version,
        currency: product.terms.currency.code,
        terms,
        submittedOn: p.submittedOnDate,
        ...(p.externalId !== undefined ? { externalId: p.externalId } : {}),
        ...(p.accountNo !== undefined ? { accountNo: p.accountNo } : {})
      })
    );
    const id = opened.ref.id;
    const attributes = await applyLoanDatatables(tx, { id, attributes: {} }, p.datatables, p.strict === true);
    await tx.execute(
      `INSERT INTO loan (id, product_id, product_version, proposed_principal, expected_disbursement_date, submitted_on, submitted_by, attributes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [id, product.id, product.version, schedule.principal, schedule.expectedDisbursementDate, p.submittedOnDate, actorOf(principal), JSON.stringify(attributes.attributes)]
    );
    await saveSchedule(tx, id, await engine(async () => loanSchedule(terms, undefined, await scheduleOptions(tx))));
    const loan = await getLoan(tx, id);
    audit({ entity: 'loan', entityId: id, after: { status: loan.account.status, productId: product.id, principal: schedule.principal, externalId: p.externalId ?? null } });
    loanEvent(ctx, 'loan.submitted', loan, { productId: product.id, principal: schedule.principal });
    return { result: loanResult(loan), entity: 'loan', entityId: id };
  }
});

// ---------------------------------------------------------------------------------------------- approve / undo

const approveSchema = z
  .object({
    loanId,
    approvedOnDate: date('approvedOnDate'),
    approvedLoanAmount: z.string().regex(/^\d+(\.\d+)?$/).nullish(),
    expectedDisbursementDate: date('expectedDisbursementDate').nullish(),
    note
  })
  .strict();

/** The loan, locked for a command; a loan under integrity hold takes none (BR-COB-07). */
async function lockLoan(tx: TxHandle, id: number): Promise<Loan> {
  const loan = await getLoan(tx, id, { lock: true });
  if (loan.integrityHold) {
    throw new DomainRuleError(
      'error.msg.loan.integrity.hold', // [Extension]
      `Loan ${id} is on integrity hold since ${loan.integrityHold.on}: its records disagree. It takes no commands until the hold is released.`,
      id,
      loan.integrityHold.on
    );
  }
  return loan;
}

/** The loan's terms with a different principal or expected disbursement date. */
function withSchedule(terms: LoanTerms, change: Partial<Pick<ScheduleTerms, 'principal' | 'expectedDisbursementDate'>>): LoanTerms {
  return { ...terms, schedule: { ...terms.schedule, ...change } };
}

export const approveLoan = defineCommand({
  type: 'APPROVE_LOAN',
  permission: 'APPROVE_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  idempotency: 'optional',
  schema: approveSchema,
  async handle(ctx) {
    const { tx, payload: p, businessDate, principal, audit } = ctx;
    const loan = await lockLoan(tx, p.loanId);
    if (loan.account.status !== LOAN_STATUS.SUBMITTED) {
      throw new DomainRuleError('error.msg.loan.approval.not.allowed', `Loan ${loan.id} is not pending approval.`, loan.id, loan.account.status); // [A version]
    }
    notFuture('approvedOnDate', p.approvedOnDate, businessDate);
    notBefore('error.msg.loan.approval.date.cannot.be.before.submittal.date', 'The approval date is before the submitted date.', p.approvedOnDate, loan.submittedOn); // [A version]
    const proposed = Money.of(loan.proposedPrincipal, loan.account.currency);
    const approved = p.approvedLoanAmount ? Money.of(p.approvedLoanAmount, loan.account.currency) : proposed;
    if (!approved.isPositive() || !approved.isRoundedToCurrency()) {
      throw new DomainRuleError('validation.msg.loan.approvedLoanAmount.not.greater.than.zero', 'The approved amount must be greater than zero, in whole minor units.', p.approvedLoanAmount); // [A version]
    }
    if (approved.isGreaterThan(proposed)) {
      throw new DomainRuleError('error.msg.loan.approved.amount.cannot.exceed.proposed', 'The approved amount cannot exceed the proposed principal.', approved.toDb(), proposed.toDb()); // [A version]
    }
    const expected = p.expectedDisbursementDate ?? loan.expectedDisbursementDate;
    notBefore('error.msg.loan.expected.disbursement.date.cannot.be.before.approval.date', 'The expected disbursement date is before the approval date.', expected, p.approvedOnDate); // [A version]
    const changes: Record<string, unknown> = {};
    let account = loan.account;
    if (!approved.equals(Money.of(account.terms.schedule.principal, account.currency)) || expected !== account.terms.schedule.expectedDisbursementDate) {
      account = await setTerms(ctx, loan, withSchedule(account.terms, { principal: approved.amount.toFixed(), expectedDisbursementDate: expected }));
      await saveSchedule(tx, loan.id, await engine(async () => loanSchedule(account.terms, undefined, await scheduleOptions(tx))));
    }
    const { account: after } = await apply(ctx, loan, transitionEvent('APPROVE', { date: p.approvedOnDate, source: { type: 'LOAN', id: loan.id } }));
    await tx.execute(
      'UPDATE loan SET approved_on = $2, approved_by = $3, approved_principal = $4, expected_disbursement_date = $5, updated_at = now() WHERE id = $1',
      [loan.id, p.approvedOnDate, actorOf(principal), approved.toDb(), expected]
    );
    changes.status = statusData(after.status);
    changes.approvedOnDate = p.approvedOnDate;
    if (p.approvedLoanAmount) changes.approvedLoanAmount = approved.toApiNumber();
    if (p.expectedDisbursementDate) changes.expectedDisbursementDate = expected;
    if (p.note) changes.note = p.note;
    audit({ entity: 'loan', entityId: loan.id, before: { status: loan.account.status }, after: { status: after.status, approvedOnDate: p.approvedOnDate, approvedPrincipal: approved.toDb() } });
    loanEvent(ctx, 'loan.approved', loan, { approvedOnDate: p.approvedOnDate, approvedPrincipal: approved.toDb() });
    return { result: loanResult(loan, changes), entity: 'loan', entityId: loan.id };
  }
});

const undoSchema = z.object({ loanId, note }).strict();

export const undoApproveLoan = defineCommand({
  type: 'UNDOAPPROVAL_LOAN',
  permission: 'UNDOAPPROVAL_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  idempotency: 'optional',
  schema: undoSchema,
  async handle(ctx) {
    const { tx, payload: p, businessDate, audit } = ctx;
    const loan = await lockLoan(tx, p.loanId);
    if (loan.account.status !== LOAN_STATUS.APPROVED) {
      throw new DomainRuleError('error.msg.loan.undo.approval.not.allowed', `Loan ${loan.id} is not approved, or is disbursed.`, loan.id, loan.account.status); // [A version]
    }
    // Fineract puts back the proposed principal.
    if (loan.account.terms.schedule.principal !== loan.proposedPrincipal) {
      const account = await setTerms(ctx, loan, withSchedule(loan.account.terms, { principal: Money.of(loan.proposedPrincipal, loan.account.currency).amount.toFixed() }));
      await saveSchedule(tx, loan.id, await engine(async () => loanSchedule(account.terms, undefined, await scheduleOptions(tx))));
    }
    const { account: after } = await apply(ctx, loan, transitionEvent('UNDO_APPROVAL', { date: businessDate, source: { type: 'LOAN', id: loan.id } }));
    await tx.execute('UPDATE loan SET approved_on = NULL, approved_by = NULL, approved_principal = NULL, updated_at = now() WHERE id = $1', [loan.id]);
    audit({ entity: 'loan', entityId: loan.id, before: { status: loan.account.status, approvedOnDate: loan.approvedOn }, after: { status: after.status } });
    loanEvent(ctx, 'loan.approval_undone', loan);
    return { result: loanResult(loan, { status: statusData(after.status), ...(p.note ? { note: p.note } : {}) }), entity: 'loan', entityId: loan.id };
  }
});

// ---------------------------------------------------------------------------------------------- reject / withdraw

function closingCommand(kind: 'reject' | 'withdraw') {
  const field = kind === 'reject' ? 'rejectedOnDate' : 'withdrawnOnDate';
  const schema = z.object({ loanId, [field]: date(field), note }).strict() as unknown as z.ZodType<{ loanId: number; note?: string | null } & Record<string, string>>;
  return defineCommand({
    type: kind === 'reject' ? 'REJECT_LOAN' : 'WITHDRAW_LOAN',
    permission: kind === 'reject' ? 'REJECT_LOAN' : 'WITHDRAW_LOAN',
    resource: RESOURCE,
    capability: 'lending',
    idempotency: 'optional',
    schema,
    async handle(ctx) {
      const { tx, payload: p, businessDate, principal, audit } = ctx;
      const on = p[field]!;
      const loan = await lockLoan(tx, p.loanId);
      if (loan.account.status !== LOAN_STATUS.SUBMITTED) {
        throw new DomainRuleError(`error.msg.loan.${kind}.not.allowed`, `Loan ${loan.id} is not pending approval.`, loan.id, loan.account.status); // [A version]
      }
      notFuture(field, on, businessDate);
      notBefore(`error.msg.loan.${kind === 'reject' ? 'rejection' : 'withdrawal'}.date.cannot.be.before.submittal.date`, `The date is before the submitted date.`, on, loan.submittedOn); // [A version]
      const { account: after } = await apply(ctx, loan, transitionEvent(kind === 'reject' ? 'REJECT' : 'WITHDRAW', { date: on, source: { type: 'LOAN', id: loan.id } }));
      const column = kind === 'reject' ? 'rejected' : 'withdrawn';
      await tx.execute(`UPDATE loan SET ${column}_on = $2, ${column}_by = $3, updated_at = now() WHERE id = $1`, [loan.id, on, actorOf(principal)]);
      audit({ entity: 'loan', entityId: loan.id, before: { status: loan.account.status }, after: { status: after.status, [field]: on } });
      loanEvent(ctx, kind === 'reject' ? 'loan.rejected' : 'loan.withdrawn', loan, { [field]: on });
      return { result: loanResult(loan, { status: statusData(after.status), [field]: on, ...(p.note ? { note: p.note } : {}) }), entity: 'loan', entityId: loan.id };
    }
  });
}

export const rejectLoan = closingCommand('reject');
export const withdrawLoan = closingCommand('withdraw');

// ---------------------------------------------------------------------------------------------- disburse / undo

const disburseSchema = z
  .object({
    loanId,
    actualDisbursementDate: date('actualDisbursementDate'),
    transactionAmount: z.string().regex(/^\d+(\.\d+)?$/).nullish(),
    paymentTypeId: entityId.nullish(),
    externalId: text(100).nullish(),
    note
  })
  .strict();

export const disburseLoan = defineCommand({
  type: 'DISBURSE_LOAN',
  permission: 'DISBURSE_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  idempotency: 'optional',
  schema: disburseSchema,
  /**
   * BR-LN-04 (decided 2026-12-11): a disbursement dated more than `max-backdate-days` (tenant setting,
   * default 3) before the business date waits for a checker with DISBURSE_LOAN_CHECKER.
   */
  async requiresChecker(tx, p, businessDate) {
    const maxDays = await enabledValue(tx, CONFIGURATION.MAX_BACKDATE_DAYS);
    return maxDays !== undefined && p.actualDisbursementDate < addDays(businessDate, -maxDays);
  },
  async handle(ctx) {
    const { tx, payload: p, businessDate, principal, audit, commandId } = ctx;
    const loan = await lockLoan(tx, p.loanId);
    if (loan.account.status !== LOAN_STATUS.APPROVED) {
      throw new DomainRuleError('error.msg.loan.disbursal.not.allowed', `Loan ${loan.id} is not approved, or is already disbursed.`, loan.id, loan.account.status); // [A version]
    }
    await activeClient(tx, loan.account.clientId);
    const on = p.actualDisbursementDate;
    notFuture('actualDisbursementDate', on, businessDate);
    notBefore('error.msg.loan.disbursal.date.cannot.be.before.approval.date', 'The disbursement date is before the approval date.', on, loan.approvedOn); // [A version]
    if (p.paymentTypeId && !(await findPaymentType(tx, p.paymentTypeId))) {
      throw new EntityNotFoundError('error.msg.payment.type.invalid', `Payment Type with identifier ${p.paymentTypeId} does not exist`, p.paymentTypeId);
    }
    const currency = loan.account.currency;
    const amount = p.transactionAmount ? Money.of(p.transactionAmount, currency) : undefined;
    if (amount && !amount.isRoundedToCurrency()) {
      throw new DomainRuleError('validation.msg.loan.transactionAmount.not.in.currency.digits', 'The amount has more decimal places than the currency allows.', p.transactionAmount); // [A version]
    }

    const disbursementId = await insertTransaction(tx, {
      loanId: loan.id,
      type: LOAN_TRANSACTION_TYPE.DISBURSEMENT,
      date: on,
      amount: amount ?? Money.of(loan.approvedPrincipal!, currency),
      principal: amount ?? Money.of(loan.approvedPrincipal!, currency),
      outstandingAfter: amount ?? Money.of(loan.approvedPrincipal!, currency),
      ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
      ...(p.externalId ? { externalId: p.externalId } : {}),
      commandId,
      createdBy: actorOf(principal)
    }).catch((err: unknown) => {
      if (uniqueViolation(err) === 'loan_transaction_external_id') {
        throw new DataIntegrityViolationError('error.msg.loan.transaction.duplicate.externalId', `A loan transaction with external id ${p.externalId} exists.`, 'externalId', p.externalId); // [A version]
      }
      throw err;
    });
    const options = await scheduleOptions(tx);
    const built = await engine(() =>
      disbursementEvent(loan.account, {
        date: on,
        ...(amount ? { principal: amount } : {}),
        ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
        source: source(disbursementId),
        options
      })
    );
    const { account: after } = await apply(ctx, loan, built.event);
    const disbursed = Money.of(built.schedule.totalPrincipalDisbursed, currency);
    const data = built.event.data as { disbursementFees: Array<{ amount: string }>; upfront: Record<string, string> };
    const fees = Money.sum(
      data.disbursementFees.map((f) => Money.of(f.amount, currency)),
      currency
    );
    if (!fees.isZero()) {
      await insertTransaction(tx, {
        loanId: loan.id,
        type: LOAN_TRANSACTION_TYPE.REPAYMENT_AT_DISBURSEMENT,
        date: on,
        amount: fees,
        fee: fees,
        outstandingAfter: disbursed,
        ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
        commandId,
        createdBy: actorOf(principal)
      });
    }
    if (loan.account.terms.accountingRule === 'ACCRUAL_UPFRONT') {
      const upfront = (k: string) => Money.of(data.upfront[k] ?? '0', currency);
      const total = upfront('INTEREST').plus(upfront('FEE')).plus(upfront('PENALTY'));
      if (!total.isZero()) {
        await insertTransaction(tx, {
          loanId: loan.id,
          type: LOAN_TRANSACTION_TYPE.ACCRUAL,
          date: on,
          amount: total,
          interest: upfront('INTEREST'),
          fee: upfront('FEE'),
          penalty: upfront('PENALTY'),
          outstandingAfter: disbursed,
          commandId,
          createdBy: actorOf(principal)
        });
      }
    }
    await saveSchedule(tx, loan.id, built.schedule);
    await tx.execute('UPDATE loan SET disbursed_on = $2, disbursed_by = $3, disbursed_principal = $4, updated_at = now() WHERE id = $1', [
      loan.id,
      on,
      actorOf(principal),
      disbursed.toDb()
    ]);
    audit({ entity: 'loan', entityId: loan.id, before: { status: loan.account.status }, after: { status: after.status, actualDisbursementDate: on, principal: disbursed.toDb() } });
    loanEvent(ctx, 'loan.disbursed', loan, { actualDisbursementDate: on, principal: disbursed.toDb(), fees: fees.toDb(), transactionId: disbursementId });
    return {
      result: loanResult(loan, {
        status: statusData(after.status),
        actualDisbursementDate: on,
        ...(amount ? { transactionAmount: amount.toApiNumber() } : {}),
        ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
        ...(p.note ? { note: p.note } : {})
      }),
      entity: 'loan',
      entityId: loan.id
    };
  }
});

export const undoDisburseLoan = defineCommand({
  type: 'DISBURSALUNDO_LOAN',
  permission: 'DISBURSALUNDO_LOAN',
  resource: RESOURCE,
  capability: 'lending',
  idempotency: 'optional',
  schema: undoSchema,
  async handle(ctx) {
    const { tx, payload: p, businessDate, audit, commandId } = ctx;
    const loan = await lockLoan(tx, p.loanId);
    if (loan.account.status !== LOAN_STATUS.ACTIVE) {
      throw new DomainRuleError('error.msg.loan.undo.disbursal.not.allowed', `Loan ${loan.id} is not active.`, loan.id, loan.account.status); // [A version]
    }
    const transactions = (await loanTransactions(tx, loan.id, loan.account.currency)).filter((t) => !t.reversed);
    const atDisbursement: readonly number[] = [LOAN_TRANSACTION_TYPE.DISBURSEMENT, LOAN_TRANSACTION_TYPE.REPAYMENT_AT_DISBURSEMENT, LOAN_TRANSACTION_TYPE.ACCRUAL];
    if (transactions.some((t) => !atDisbursement.includes(t.type))) {
      // BR-LN-09: reverse the repayments first. [A version]
      throw new DomainRuleError('error.msg.loan.transaction.exists.after.disbursement', `Loan ${loan.id} has transactions after its disbursement; reverse them first.`, loan.id);
    }
    // The disbursement's entries, and those of any accrual COB booked since (newest first), and any interest
    // moved to suspense while the loan was non-performing (loans/npa.ts).
    await reverseSourceEntries(accountContext(ctx), { type: 'LOAN_INTEREST_SUSPENSE', id: loan.id }, { comments: 'Undo disbursal' });
    for (const t of [...transactions].reverse()) {
      if (t.type === LOAN_TRANSACTION_TYPE.DISBURSEMENT || t.type === LOAN_TRANSACTION_TYPE.ACCRUAL) {
        await reverseSourceEntries(accountContext(ctx), source(t.id), { comments: 'Undo disbursal' });
      }
    }
    await reverseTransactions(
      tx,
      transactions.map((t) => t.id),
      businessDate,
      commandId
    );
    const { account: after } = await apply(ctx, loan, undoDisbursalEvent(loan.account, { balances: loan.balances, date: businessDate, source: { type: 'LOAN', id: loan.id } }));
    await saveSchedule(tx, loan.id, await engine(async () => loanSchedule(loan.account.terms, undefined, await scheduleOptions(tx))));
    // Its overdue penalties go with the schedule (loans/penalties.ts).
    await tx.execute('UPDATE loan_overdue_charge SET active = false WHERE loan_id = $1 AND active', [loan.id]);
    await tx.execute('UPDATE loan SET disbursed_on = NULL, disbursed_by = NULL, disbursed_principal = NULL, npa = false, npa_since = NULL, updated_at = now() WHERE id = $1', [loan.id]);
    audit({ entity: 'loan', entityId: loan.id, before: { status: loan.account.status, actualDisbursementDate: loan.disbursedOn }, after: { status: after.status } });
    loanEvent(ctx, 'loan.disbursement_undone', loan, { reversedTransactions: transactions.map((t) => t.id) });
    return { result: loanResult(loan, { status: statusData(after.status), ...(p.note ? { note: p.note } : {}) }), entity: 'loan', entityId: loan.id };
  }
});

export const LOAN_COMMANDS = [createLoan, approveLoan, undoApproveLoan, rejectLoan, withdrawLoan, disburseLoan, undoDisburseLoan];

/** For the loan transaction commands (transactions.ts). */
export { apply, engine, loanEvent, loanResult, lockLoan, notBefore, notFuture, source, statusData };

