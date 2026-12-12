/**
 * The posting engine (05-modules/accounting.md FR-ACC-03, BR-ACC-01..05; processing §3). PostingService is
 * the only writer of the ledger: a capability describes what happened in a `PostingRequest` (an event,
 * the product, and amounts by part) and never names a GL account; the engine finds the lines in the
 * posting-rule table, resolves each role to an account and writes one balanced journal entry.
 *
 * - Rules: `posting_rule`, by the product's accounting rule, the event and the part (highest version).
 *   A part without a rule under the product's accounting rule is not booked; cash-based books, for
 *   example, have no accruals and nothing to post for an interest waiver. NONE posts nothing.
 * - Roles to accounts (BR-ACC-04): a capability whose products carry GL mappings registers a
 *   `GlMappingSource`. For a role the engine tries (role, payment type, charge), (role, payment type),
 *   then, for FUND_SOURCE, the payment type's clearing account (processing §3 "Payment-type clearing"),
 *   then (role, charge) and (role). Nothing found fails the command with Fineract's 404
 *   `error.msg.productToAccountMapping.not.found`: a missing mapping is never posted to a suspense account.
 * - Lines on the same account, side and role are added together, so a repayment debits FUND_SOURCE once.
 * - Checks, with Fineract's journal-entry codes: not after the business date, not on or before the
 *   office's latest closure, enabled detail accounts. The database repeats the closure, account and
 *   balance checks (capability/kernel/0006), and the balance check is forced at the end of each posting,
 *   so a broken entry fails here rather than at commit.
 * - Reversal (BR-ACC-03): a mirror of the original entry on the same accounts (not today's mappings),
 *   dated the original date if its period is open, otherwise the first open date, keeping the original
 *   value date. An entry is reversed at most once, and a reversal is not reversed.
 * - Each entry emits `journal.posted` (accounting §9).
 */

import { DomainRuleError, EntityNotFoundError } from '../../platform/commands/errors.js';
import type { OutboxEventInput } from '../../platform/outbox/index.js';
import type { Principal } from '../../platform/iam/principal.js';
import { Money } from '../../platform/money/index.js';
import type { Capability } from '../../platform/tenancy/capabilities.js';
import { uniqueViolation, withCapability, type TxHandle } from '../../platform/tx/index.js';
import { findGlAccounts } from './gl-accounts.js';
import { idOf } from './shared.js';

/**
 * The lending events seeded in `posting_rule`. Events are data: another product kind adds its own (a
 * deposit's DEPOSIT, WITHDRAWAL, ...) with rows in the table and finance sign-off (hand-off §5.3). An event
 * with no rule under any accounting rule is a programming error and fails the posting.
 */
export const POSTING_EVENTS = [
  'DISBURSEMENT',
  'FEE_AT_DISBURSEMENT',
  'ACCRUAL',
  'ACCRUAL_ADJUSTMENT',
  'REPAYMENT',
  'REPAYMENT_ADJUSTMENT',
  'WAIVE_INTEREST',
  'WAIVE_CHARGE',
  'WRITEOFF',
  'RECOVERY',
  'REFUND'
] as const;
export type LendingPostingEvent = (typeof POSTING_EVENTS)[number];
/** A posting event: upper-case words, with rows in `posting_rule`. */
export type PostingEvent = LendingPostingEvent | (string & NonNullable<unknown>);
const EVENT_NAME = /^[A-Z][A-Z_]*$/;

export const POSTING_PARTS = ['PRINCIPAL', 'INTEREST', 'FEE', 'PENALTY', 'OVERPAYMENT', 'TOTAL'] as const;
export type PostingPartName = (typeof POSTING_PARTS)[number];

/** A product's accounting rule, as loan products name it. */
export type PostingAccountingRule = 'NONE' | 'CASH' | 'ACCRUAL_PERIODIC' | 'ACCRUAL_UPFRONT';

export interface PostingPart {
  part: PostingPartName;
  /** Zero is skipped; negative is refused. */
  amount: Money;
  /** The charge a FEE or PENALTY part comes from, for charge-specific income mappings. */
  chargeId?: number;
}

export interface PostingRequest {
  event: PostingEvent;
  accountingRule: PostingAccountingRule;
  /** The product whose GL mappings resolve the roles; `type` names the registered mapping source. */
  product: { type: string; id: number };
  officeId: number;
  currency: string;
  /** The source transaction's date (`YYYY-MM-DD`), which becomes the entry date. */
  valueDate: string;
  paymentTypeId?: number;
  /** Sub-ledger dimensions: the loan or the savings-type account the posting belongs to, and the client. */
  loanId?: number;
  savingsId?: number;
  clientId?: number;
  parts: PostingPart[];
  /** What caused the entry, e.g. `{ type: 'LOAN_TRANSACTION', id: 42 }`. */
  source: { type: string; id: number };
  /** Fineract's transactionId; defaults to 'L' + the source id for a loan transaction. */
  transactionRef?: string;
  comments?: string;
}

/** What a posting needs from the command it runs in. */
export interface PostingContext {
  readonly tx: TxHandle;
  readonly commandId: number;
  readonly businessDate: string;
  readonly principal: Principal;
  emit?(event: OutboxEventInput): void;
}

/** One stored product GL mapping, as a mapping source returns it. */
export interface ProductGlMapping {
  role: string;
  glAccountId: number;
  paymentTypeId?: number;
  chargeId?: number;
}

/**
 * Where a product type's GL mappings live. `mappings` runs under `capability`'s role, inside the posting
 * command's transaction.
 */
export interface GlMappingSource {
  productType: string;
  capability: Capability;
  mappings(tx: TxHandle, productId: number): Promise<ProductGlMapping[]>;
}

const sources = new Map<string, GlMappingSource>();

export function registerGlMappingSource(source: GlMappingSource): void {
  const existing = sources.get(source.productType);
  if (existing && existing !== source) throw new Error(`A GL mapping source for ${source.productType} products is already registered`);
  sources.set(source.productType, source);
}

export interface PostedEntry {
  id: number;
  transactionRef: string;
  entryDate: string;
  lines: PostedLine[];
}

export interface PostedLine {
  glAccountId: number;
  side: 'DEBIT' | 'CREDIT';
  amount: Money;
  role?: string;
}

/** A line before it is written. */
interface DraftLine extends PostedLine {
  loanId?: number;
  savingsId?: number;
  clientId?: number;
  comments?: string;
}

// ----------------------------------------------------------------------------------------- errors

const journalEntryInvalid = (reason: string, message: string, ...args: unknown[]) =>
  new DomainRuleError(`error.msg.glJournalEntry.invalid.${reason}`, message, ...args);

export const accountingClosed = (officeId: number, closedUntil: string, date: string) =>
  journalEntryInvalid(
    'accounting.closed',
    `Journal entry cannot be made for ${date}: accounting for office ${officeId} is closed until ${closedUntil}`,
    closedUntil
  );

export const futureDate = (date: string) =>
  journalEntryInvalid('future.date', `Journal entry cannot be made for a future date: ${date}`, date);

const mappingMissing = (productType: string, productId: number, role: string) =>
  new EntityNotFoundError(
    'error.msg.productToAccountMapping.not.found',
    `Mapping for product of type ${productType} with Id ${productId} and role ${role} does not exist`,
    productId,
    role
  );

// ------------------------------------------------------------------------------------ closure guard

/** The office's latest closing date in force, if any. */
export async function closedUntil(tx: TxHandle, officeId: number): Promise<string | undefined> {
  const [row] = await tx.query<{ closed_until: string | null }>(
    "SELECT to_char(max(closing_date), 'YYYY-MM-DD') AS closed_until FROM gl_closure WHERE office_id = $1 AND NOT deleted",
    [officeId]
  );
  return row?.closed_until ?? undefined;
}

const nextDay = (date: string): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

// --------------------------------------------------------------------------------------- resolution

interface RuleLine {
  part: PostingPartName;
  debitRole: string;
  creditRole: string;
}

async function rulesFor(tx: TxHandle, accountingRule: Exclude<PostingAccountingRule, 'NONE'>, event: PostingEvent): Promise<Map<string, RuleLine>> {
  const rows = await tx.query<{ part: PostingPartName; debit_role: string; credit_role: string }>(
    `SELECT DISTINCT ON (part) part, debit_role, credit_role FROM posting_rule
      WHERE accounting_rule = $1 AND event = $2 ORDER BY part, version DESC`,
    [accountingRule, event]
  );
  if (rows.length === 0) {
    // Nothing under this accounting rule is fine (a cash book posts no accruals); no rule at all is a mistake.
    const [known] = await tx.query('SELECT 1 FROM posting_rule WHERE event = $1 LIMIT 1', [event]);
    if (!known) throw new Error(`No posting rule exists for event ${event}`);
  }
  return new Map(rows.map((r) => [r.part, { part: r.part, debitRole: r.debit_role, creditRole: r.credit_role }]));
}

/** BR-ACC-04 resolution order, with the payment type's clearing account standing in for FUND_SOURCE. */
export function resolveRole(
  mappings: readonly ProductGlMapping[],
  role: string,
  options: { paymentTypeId?: number; chargeId?: number; clearingGlAccountId?: number }
): number | undefined {
  const { paymentTypeId, chargeId, clearingGlAccountId } = options;
  const forRole = mappings.filter((m) => m.role === role);
  const find = (pt: number | undefined, ch: number | undefined) => forRole.find((m) => m.paymentTypeId === pt && m.chargeId === ch)?.glAccountId;
  if (paymentTypeId !== undefined) {
    const found = (chargeId !== undefined ? find(paymentTypeId, chargeId) : undefined) ?? find(paymentTypeId, undefined);
    if (found !== undefined) return found;
    if (role === 'FUND_SOURCE' && clearingGlAccountId !== undefined) return clearingGlAccountId;
  }
  return (chargeId !== undefined ? find(undefined, chargeId) : undefined) ?? find(undefined, undefined);
}

async function productMappings(product: PostingRequest['product']): Promise<ProductGlMapping[]> {
  const source = sources.get(product.type);
  if (!source) throw new Error(`No GL mapping source is registered for ${product.type} products`);
  return withCapability(source.capability, (scoped) => source.mappings(scoped, product.id));
}

async function clearingAccount(tx: TxHandle, paymentTypeId: number): Promise<number | undefined> {
  const [row] = await tx.query<{ clearing_gl_account_id: string | null }>('SELECT clearing_gl_account_id FROM payment_type WHERE id = $1', [paymentTypeId]);
  if (!row) throw new EntityNotFoundError('error.msg.paymenttype.id.invalid', `Payment type with identifier ${paymentTypeId} does not exist`, paymentTypeId);
  return row.clearing_gl_account_id === null ? undefined : idOf(row.clearing_gl_account_id);
}

/** Add lines on the same account, side and role together (zero lines are dropped). */
function mergeLines(lines: DraftLine[]): DraftLine[] {
  const merged = new Map<string, DraftLine>();
  for (const line of lines) {
    if (line.amount.isZero()) continue;
    const key = `${line.glAccountId}|${line.side}|${line.role ?? ''}`;
    const found = merged.get(key);
    merged.set(key, found ? { ...found, amount: found.amount.plus(line.amount) } : line);
  }
  return [...merged.values()];
}

// ------------------------------------------------------------------------------------------- write

const actorOf = (p: Principal): string => p.username ?? `${p.actorType}:${p.actorId}`;

/** Accounts must be enabled detail accounts (BR-ACC-02), checked with Fineract's codes. */
async function checkAccounts(tx: TxHandle, lines: readonly DraftLine[]): Promise<void> {
  const ids = [...new Set(lines.map((l) => l.glAccountId))];
  const accounts = await findGlAccounts(tx, ids);
  for (const id of ids) {
    const account = accounts.get(id);
    if (!account) throw new EntityNotFoundError('error.msg.glaccount.id.invalid', `General Ledger account with identifier ${id} does not exist `, id);
    if (account.usage !== 1) {
      throw journalEntryInvalid('debit.or.credit.accounts', `General Ledger account ${id} is a header account; entries go to detail accounts`, id);
    }
    if (account.disabled) throw journalEntryInvalid('account.disabled', `General Ledger account ${id} is disabled`, id);
  }
}

interface EntryHeader {
  transactionRef: string;
  entryDate: string;
  valueDate: string;
  officeId: number;
  currency: string;
  event: string;
  sourceType: string;
  sourceId?: number;
  manual: boolean;
  paymentTypeId?: number;
  referenceNumber?: string;
  comments?: string;
  reversesEntryId?: number;
}

async function writeEntry(ctx: PostingContext, header: EntryHeader, lines: DraftLine[]): Promise<PostedEntry> {
  const { tx } = ctx;
  const [entry] = await tx.query<{ id: string }>(
    `INSERT INTO journal_entry (transaction_ref, entry_date, value_date, submitted_on_date, office_id, currency_code, event, source_type,
                                source_id, manual, payment_type_id, reference_number, comments, reverses_entry_id, command_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING id`,
    [
      header.transactionRef,
      header.entryDate,
      header.valueDate,
      ctx.businessDate,
      header.officeId,
      header.currency,
      header.event,
      header.sourceType,
      header.sourceId ?? null,
      header.manual,
      header.paymentTypeId ?? null,
      header.referenceNumber ?? null,
      header.comments ?? null,
      header.reversesEntryId ?? null,
      ctx.commandId,
      actorOf(ctx.principal)
    ]
  );
  const id = idOf(entry!.id);
  for (const line of lines) {
    await tx.execute(
      'INSERT INTO journal_line (entry_id, gl_account_id, debit, credit, role, loan_id, savings_id, client_id, comments) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [
        id,
        line.glAccountId,
        line.side === 'DEBIT' ? line.amount.toDb() : '0',
        line.side === 'CREDIT' ? line.amount.toDb() : '0',
        line.role ?? null,
        line.loanId ?? null,
        line.savingsId ?? null,
        line.clientId ?? null,
        line.comments ?? null
      ]
    );
  }
  // Run the deferred balance check now (BR-ACC-01), so a broken entry fails the command, not the commit.
  await tx.execute('SET CONSTRAINTS journal_entry_balanced, journal_line_balanced IMMEDIATE');
  await tx.execute('SET CONSTRAINTS journal_entry_balanced, journal_line_balanced DEFERRED');
  ctx.emit?.({
    type: 'journal.posted',
    aggregate: { type: 'journal_entry', id },
    data: {
      entryId: id,
      transactionId: header.transactionRef,
      event: header.event,
      officeId: header.officeId,
      currency: header.currency,
      entryDate: header.entryDate,
      source: { type: header.sourceType, id: header.sourceId ?? null },
      ...(header.reversesEntryId !== undefined ? { reversesEntryId: header.reversesEntryId } : {}),
      lines: lines.map((l) => ({ glAccountId: l.glAccountId, side: l.side, amount: l.amount.toDb(), role: l.role ?? null }))
    }
  });
  return { id, transactionRef: header.transactionRef, entryDate: header.entryDate, lines: lines.map(({ glAccountId, side, amount, role }) => ({ glAccountId, side, amount, role })) };
}

async function checkDate(tx: TxHandle, officeId: number, date: string, businessDate: string): Promise<void> {
  if (date > businessDate) throw futureDate(date);
  const closed = await closedUntil(tx, officeId);
  if (closed !== undefined && date <= closed) throw accountingClosed(officeId, closed, date);
}

/** Build the lines a request posts (empty when its accounting rule books nothing for it). */
async function linesFor(tx: TxHandle, request: PostingRequest): Promise<DraftLine[]> {
  if (request.accountingRule === 'NONE') return [];
  const rules = await rulesFor(tx, request.accountingRule, request.event);
  const parts = request.parts.filter((p) => !p.amount.isZero() && rules.has(p.part));
  if (parts.length === 0) return [];
  const mappings = await productMappings(request.product);
  const clearingGlAccountId = request.paymentTypeId !== undefined ? await clearingAccount(tx, request.paymentTypeId) : undefined;
  const account = (role: string, chargeId: number | undefined) => {
    const id = resolveRole(mappings, role, { paymentTypeId: request.paymentTypeId, chargeId, clearingGlAccountId });
    if (id === undefined) throw mappingMissing(request.product.type, request.product.id, role);
    return id;
  };
  const dimensions = {
    ...(request.loanId !== undefined ? { loanId: request.loanId } : {}),
    ...(request.savingsId !== undefined ? { savingsId: request.savingsId } : {}),
    ...(request.clientId !== undefined ? { clientId: request.clientId } : {})
  };
  const lines: DraftLine[] = [];
  for (const p of parts) {
    const rule = rules.get(p.part)!;
    lines.push({ glAccountId: account(rule.debitRole, p.chargeId), side: 'DEBIT', amount: p.amount, role: rule.debitRole, ...dimensions });
    lines.push({ glAccountId: account(rule.creditRole, p.chargeId), side: 'CREDIT', amount: p.amount, role: rule.creditRole, ...dimensions });
  }
  return mergeLines(lines);
}

function checkRequest(request: PostingRequest): void {
  if (!EVENT_NAME.test(request.event)) throw new Error(`Posting event ${String(request.event)} is not an upper-case name`);
  for (const p of request.parts) {
    if (!POSTING_PARTS.includes(p.part)) throw new Error(`Unknown posting part ${String(p.part)}`);
    if (p.amount.currency.code !== request.currency) {
      throw new Error(`Posting part ${p.part} is in ${p.amount.currency.code}, the posting in ${request.currency}`);
    }
    if (p.amount.isNegative()) throw new Error(`Posting part ${p.part} has a negative amount`);
  }
}

/**
 * Post each request as one journal entry, inside the caller's command transaction. Requests that book
 * nothing (accounting rule NONE, no rule for the event, zero amounts) are skipped.
 */
export async function post(ctx: PostingContext, requests: readonly PostingRequest[]): Promise<PostedEntry[]> {
  return withCapability('kernel', async (tx) => {
    const scoped = { ...ctx, tx };
    const posted: PostedEntry[] = [];
    for (const request of requests) {
      checkRequest(request);
      const lines = await linesFor(tx, request);
      if (lines.length === 0) continue;
      await checkDate(tx, request.officeId, request.valueDate, ctx.businessDate);
      await checkAccounts(tx, lines);
      posted.push(
        await writeEntry(
          scoped,
          {
            transactionRef: request.transactionRef ?? (request.source.type === 'LOAN_TRANSACTION' ? `L${request.source.id}` : `${request.source.type}-${request.source.id}`),
            entryDate: request.valueDate,
            valueDate: request.valueDate,
            officeId: request.officeId,
            currency: request.currency,
            event: request.event,
            sourceType: request.source.type,
            sourceId: request.source.id,
            manual: false,
            paymentTypeId: request.paymentTypeId,
            comments: request.comments
          },
          lines
        )
      );
    }
    return posted;
  });
}

// ---------------------------------------------------------------------------------------- reversal

export interface ReverseOptions {
  /** The reversal's transactionId; defaults to the original's. */
  transactionRef?: string;
  comments?: string;
  /** What caused the reversal (defaults to the original's source). */
  source?: { type: string; id: number };
}

/** Reverse a journal entry by a mirror entry (BR-ACC-03). Returns the reversal. */
export async function reverseEntry(ctx: PostingContext, entryId: number, options: ReverseOptions = {}): Promise<PostedEntry> {
  return withCapability('kernel', async (tx) => {
    const [original] = await tx.query<{
      id: string;
      transaction_ref: string;
      entry_date: string;
      value_date: string;
      office_id: string;
      currency_code: string;
      event: string;
      source_type: string;
      source_id: string | null;
      manual: boolean;
      payment_type_id: string | null;
      reference_number: string | null;
      reverses_entry_id: string | null;
      reversed_by: string | null;
    }>(
      `SELECT e.id, e.transaction_ref, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date, to_char(e.value_date, 'YYYY-MM-DD') AS value_date,
              e.office_id, e.currency_code, e.event, e.source_type, e.source_id, e.manual, e.payment_type_id, e.reference_number,
              e.reverses_entry_id, (SELECT r.id FROM journal_entry r WHERE r.reverses_entry_id = e.id) AS reversed_by
         FROM journal_entry e WHERE e.id = $1`,
      [entryId]
    );
    if (!original) throw journalEntryNotFound(entryId);
    if (original.reversed_by !== null || original.reverses_entry_id !== null) {
      throw alreadyReversed(entryId);
    }
    const officeId = idOf(original.office_id);
    const closed = await closedUntil(tx, officeId);
    const entryDate = closed !== undefined && original.entry_date <= closed ? nextDay(closed) : original.entry_date;
    if (entryDate > ctx.businessDate) throw accountingClosed(officeId, closed!, original.entry_date);
    const rows = await tx.query<{
      gl_account_id: string;
      debit: string;
      credit: string;
      role: string | null;
      loan_id: string | null;
      savings_id: string | null;
      client_id: string | null;
      comments: string | null;
    }>(
      'SELECT gl_account_id, debit, credit, role, loan_id, savings_id, client_id, comments FROM journal_line WHERE entry_id = $1 ORDER BY id',
      [entryId]
    );
    const currency = original.currency_code;
    const lines: DraftLine[] = rows.map((r) => {
      const debit = Money.fromDb(r.debit, currency);
      return {
        glAccountId: idOf(r.gl_account_id),
        side: debit.isZero() ? 'DEBIT' : 'CREDIT',
        amount: debit.isZero() ? Money.fromDb(r.credit, currency) : debit,
        ...(r.role !== null ? { role: r.role } : {}),
        ...(r.loan_id !== null ? { loanId: idOf(r.loan_id) } : {}),
        ...(r.savings_id !== null ? { savingsId: idOf(r.savings_id) } : {}),
        ...(r.client_id !== null ? { clientId: idOf(r.client_id) } : {}),
        // A reversal's own comment, when given, replaces each line's.
        ...(options.comments === undefined && r.comments !== null ? { comments: r.comments } : {})
      };
    });
    const source = options.source ?? (original.source_id !== null ? { type: original.source_type, id: idOf(original.source_id) } : undefined);
    // No row lock (the ledger grants no UPDATE, which FOR UPDATE needs): two concurrent reversals of one
    // entry meet journal_entry_reversed_once, and the loser gets the same refusal as a later caller.
    return writeEntry(
      { ...ctx, tx },
      {
        transactionRef: options.transactionRef ?? original.transaction_ref,
        entryDate,
        valueDate: original.value_date,
        officeId,
        currency,
        event: original.event,
        sourceType: options.source?.type ?? original.source_type,
        sourceId: source?.id,
        manual: original.manual,
        paymentTypeId: original.payment_type_id !== null ? idOf(original.payment_type_id) : undefined,
        referenceNumber: original.reference_number ?? undefined,
        comments: options.comments,
        reversesEntryId: entryId
      },
      lines
    ).catch((err: unknown) => {
      if (uniqueViolation(err) === 'journal_entry_reversed_once') throw alreadyReversed(entryId);
      throw err;
    });
  });
}

const alreadyReversed = (entryId: number) =>
  // [A] Fineract's code for reversing a reversed entry is unconfirmed until D12.
  new DomainRuleError('error.msg.glJournalEntry.already.reversed', `Journal entry ${entryId} is already reversed, or is itself a reversal`, entryId);

export const journalEntryNotFound = (id: number | string) =>
  new EntityNotFoundError('error.msg.journalEntries.id.invalid', `Journal Entry with entry Id ${id} does not exist `, id);

export const transactionNotFound = (transactionId: string) =>
  new EntityNotFoundError('error.msg.journalEntries.transactionId.invalid', `Journal Entries with transaction Identifier ${transactionId} do not exist`, transactionId);

/**
 * Reverse every entry a source transaction posted that is not reversed yet (a loan transaction undone):
 * newest first, each by its own mirror entry. Returns the reversals; none when nothing was posted.
 */
export async function reverseSourceEntries(ctx: PostingContext, source: { type: string; id: number }, options: Omit<ReverseOptions, 'source'> = {}): Promise<PostedEntry[]> {
  const ids = await withCapability('kernel', async (tx) =>
    tx.query<{ id: string }>(
      `SELECT e.id FROM journal_entry e
        WHERE e.source_type = $1 AND e.source_id = $2 AND e.reverses_entry_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.reverses_entry_id = e.id)
        ORDER BY e.id DESC`,
      [source.type, source.id]
    )
  );
  const reversals: PostedEntry[] = [];
  for (const row of ids) reversals.push(await reverseEntry(ctx, idOf(row.id), options));
  return reversals;
}

// ------------------------------------------------------------------------------------ manual entries

/** One debit or credit of a manual entry (Fineract's `SingleDebitOrCreditEntryCommand`). */
export interface ManualLine {
  glAccountId: number;
  amount: Money;
  comments?: string;
}

/** A manual journal entry (FR-ACC-04): explicit accounts, no roles, no source transaction. */
export interface ManualEntryRequest {
  officeId: number;
  currency: string;
  /** The entry date (`YYYY-MM-DD`): not after the business date, not in a closed period. */
  date: string;
  debits: readonly ManualLine[];
  credits: readonly ManualLine[];
  /** Fineract's transactionId for the entry. */
  transactionRef: string;
  /** What made it, e.g. `{ type: 'MANUAL', id: <command id> }`. */
  source: { type: string; id: number };
  paymentTypeId?: number;
  referenceNumber?: string;
  comments?: string;
}

/**
 * Post a manual journal entry with Fineract's checks, in its order (JournalEntryWritePlatformService):
 * the date (not future, not closed), at least one debit and one credit, debits equal to credits, then
 * each account: it exists, is an enabled detail account, and allows manual entries. Lines are kept as
 * given, not merged, as Fineract keeps them.
 */
export async function postManual(ctx: PostingContext, request: ManualEntryRequest): Promise<PostedEntry> {
  return postExplicit(ctx, request, { event: 'MANUAL', manual: true });
}

/**
 * A system journal entry to explicit GL accounts (kernel API 1.2.0): what a capability posts when the
 * accounts come from its own configuration rather than a product's role mappings, such as provisioning
 * (writeoff-provisioning FR-WO-06), whose criteria name a liability and an expense account per category.
 *
 * The checks are a manual entry's, in its order, except that an account need not allow manual entries:
 * the date (not future, not closed), at least one debit and one credit, debits equal to credits, each
 * account an enabled detail account. `event` names it in the ledger (`^[A-Z][A-Z_]*$`, not `MANUAL`).
 */
export interface SystemEntryRequest extends ManualEntryRequest {
  event: string;
}

export async function postSystemEntry(ctx: PostingContext, request: SystemEntryRequest): Promise<PostedEntry> {
  if (!EVENT_NAME.test(request.event) || request.event === 'MANUAL') throw new Error(`A system entry's event must be an upper-case name other than MANUAL, not ${request.event}`);
  return postExplicit(ctx, request, { event: request.event, manual: false });
}

async function postExplicit(ctx: PostingContext, request: ManualEntryRequest, kind: { event: string; manual: boolean }): Promise<PostedEntry> {
  return withCapability('kernel', async (tx) => {
    await checkDate(tx, request.officeId, request.date, ctx.businessDate);
    if (request.debits.length === 0 || request.credits.length === 0) {
      throw journalEntryInvalid('no.debits.or.credits', 'Journal Entry must have at least one Debit and one Credit');
    }
    const sum = (lines: readonly ManualLine[]) => lines.reduce((total, l) => total.plus(l.amount), Money.zero(request.currency));
    for (const line of [...request.debits, ...request.credits]) {
      if (line.amount.currency.code !== request.currency) throw new Error(`A line is in ${line.amount.currency.code}, the entry in ${request.currency}`);
      if (!line.amount.isPositive()) throw journalEntryInvalid('empty.account.or.amount', 'Both account and amount must be specified for all Debits and Credits');
    }
    if (!sum(request.debits).equals(sum(request.credits))) {
      throw journalEntryInvalid('mismatch.debits.credits', 'Sum of All Debits must equal the sum of all Credits for a Journal Entry');
    }
    const draft = (side: 'DEBIT' | 'CREDIT') => (l: ManualLine): DraftLine => ({
      glAccountId: l.glAccountId,
      side,
      amount: l.amount,
      ...(l.comments ? { comments: l.comments } : {})
    });
    const lines = [...request.debits.map(draft('DEBIT')), ...request.credits.map(draft('CREDIT'))];
    await checkAccounts(tx, lines);
    if (kind.manual) {
      const accounts = await findGlAccounts(tx, [...new Set(lines.map((l) => l.glAccountId))]);
      for (const account of accounts.values()) {
        if (!account.manualEntriesAllowed) {
          throw journalEntryInvalid('account.manual.adjustments.not.permitted', 'Target account does not allow manual adjustments', account.name, account.glCode);
        }
      }
    }
    return writeEntry(
      { ...ctx, tx },
      {
        transactionRef: request.transactionRef,
        entryDate: request.date,
        valueDate: request.date,
        officeId: request.officeId,
        currency: request.currency,
        event: kind.event,
        sourceType: request.source.type,
        sourceId: request.source.id,
        manual: kind.manual,
        paymentTypeId: request.paymentTypeId,
        referenceNumber: request.referenceNumber,
        comments: request.comments
      },
      lines
    );
  });
}

/**
 * Reverse a manual journal entry by its transactionId (FR-ACC-05; Fineract `?command=reverse`): each of
 * its entries not yet reversed is mirrored under `newRef`. System entries are reversed through their
 * source transaction, so their transactionIds are not found here (Fineract looks up manual entries only).
 */
export async function reverseManual(ctx: PostingContext, transactionRef: string, options: { newRef: string; comments?: string; source: { type: string; id: number } }): Promise<PostedEntry[]> {
  const ids = await withCapability('kernel', (tx) =>
    tx.query<{ id: string }>(
      `SELECT e.id FROM journal_entry e
        WHERE e.transaction_ref = $1 AND e.manual AND e.reverses_entry_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.reverses_entry_id = e.id)
        ORDER BY e.id`,
      [transactionRef]
    )
  );
  if (ids.length === 0) throw transactionNotFound(transactionRef);
  const reversals: PostedEntry[] = [];
  for (const row of ids) {
    const id = idOf(row.id);
    reversals.push(
      await reverseEntry(ctx, id, {
        transactionRef: options.newRef,
        comments: options.comments ?? `Reversal entry for Journal Entry with Entry Id  :${id} and transaction Id ${transactionRef}`,
        source: options.source
      })
    );
  }
  return reversals;
}
