/**
 * Ledger queries (05-modules/accounting.md FR-ACC-07, BR-ACC-05, BR-ACC-08): journal lines as Fineract's
 * `/journalentries` lists them, account balances and the trial balance.
 *
 * - A Fineract "journal entry" is one line; lines of one posting share a transactionId. A line is
 *   `reversed` when its entry was reversed, or is itself a reversal (Fineract flags both sides).
 * - Running balances are computed when asked: the account's balance after the line, in the account's
 *   natural sign (debit-normal for ASSET and EXPENSE, credit-normal otherwise), over the whole
 *   organisation and over the line's office, ordered by entry date then line id.
 * - Balances come from `gl_balance` (stripes summed); the trial balance as of a date sums the lines.
 */

import { Money } from '../../platform/money/index.js';
import type { TxHandle } from '../../platform/tx/index.js';

/** A query parameter these queries bind. */
type BindValue = string | number | boolean;
import type { GlAccountType } from './gl-accounts.js';
import { idOf } from './shared.js';

export type JournalSide = 'DEBIT' | 'CREDIT';

export interface JournalLine {
  id: number;
  entryId: number;
  officeId: number;
  officeName: string;
  glAccountId: number;
  glAccountName: string;
  glAccountCode: string;
  glAccountType: GlAccountType;
  transactionDate: string;
  submittedOnDate: string;
  side: JournalSide;
  /** NUMERIC(19,6) text. */
  amount: string;
  currencyCode: string;
  transactionId: string;
  manualEntry: boolean;
  /** Fineract's entity: the loan or savings-type account the line belongs to. */
  loanId?: number;
  savingsId?: number;
  clientId?: number;
  event: string;
  role?: string;
  createdBy: string;
  createdDate: string;
  comments?: string;
  referenceNumber?: string;
  reversed: boolean;
  reversesEntryId?: number;
  paymentTypeId?: number;
  /** With `runningBalance`: the account's natural-sign balance after this line. */
  organizationRunningBalance?: string;
  officeRunningBalance?: string;
}

export const JOURNAL_ORDER_BY = ['id', 'transactionDate', 'transactionId', 'glAccountId', 'officeId'] as const;
export type JournalOrderBy = (typeof JOURNAL_ORDER_BY)[number];
const ORDER_COLUMNS: Record<JournalOrderBy, string> = {
  id: 'l.id',
  transactionDate: 'e.entry_date',
  transactionId: 'e.transaction_ref',
  glAccountId: 'l.gl_account_id',
  officeId: 'e.office_id'
};

export interface JournalQuery {
  officeId?: number;
  glAccountId?: number;
  manualEntriesOnly?: boolean;
  fromDate?: string;
  toDate?: string;
  submittedOnDateFrom?: string;
  submittedOnDateTo?: string;
  transactionId?: string;
  /** 1 loans, 2 savings. */
  entityType?: number;
  loanId?: number;
  savingsId?: number;
  entryId?: number;
}

export interface JournalPage {
  offset: number;
  limit: number;
  orderBy?: JournalOrderBy;
  sortOrder?: 'ASC' | 'DESC';
  runningBalance?: boolean;
}

/** Natural sign: +1 for debit-normal types (ASSET, EXPENSE), -1 for the others (BR-ACC-05). */
const SIGN = `CASE WHEN a.type IN (1, 5) THEN 1 ELSE -1 END`;

const SELECT_LINE = `
  l.id, l.entry_id, e.office_id, o.name AS office_name, l.gl_account_id, a.name AS gl_account_name, a.gl_code, a.type AS gl_account_type,
  to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date, to_char(e.submitted_on_date, 'YYYY-MM-DD') AS submitted_on_date,
  l.debit, l.credit, e.currency_code, e.transaction_ref, e.manual, l.loan_id, l.savings_id, l.client_id, e.event, l.role, e.created_by,
  to_char(e.created_at, 'YYYY-MM-DD') AS created_date, coalesce(l.comments, e.comments) AS comments, e.reference_number, e.reverses_entry_id, e.payment_type_id,
  (e.reverses_entry_id IS NOT NULL OR EXISTS (SELECT 1 FROM journal_entry r WHERE r.reverses_entry_id = e.id)) AS reversed`;

const FROM_LINES = `
  FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN gl_account a ON a.id = l.gl_account_id JOIN office o ON o.id = e.office_id`;

const RUNNING = `,
  (SELECT sum((x.debit - x.credit) * ${SIGN}) FROM journal_line x JOIN journal_entry xe ON xe.id = x.entry_id
    WHERE x.gl_account_id = l.gl_account_id AND xe.currency_code = e.currency_code
      AND (xe.entry_date, x.id) <= (e.entry_date, l.id)) AS organization_running_balance,
  (SELECT sum((x.debit - x.credit) * ${SIGN}) FROM journal_line x JOIN journal_entry xe ON xe.id = x.entry_id
    WHERE x.gl_account_id = l.gl_account_id AND xe.currency_code = e.currency_code AND xe.office_id = e.office_id
      AND (xe.entry_date, x.id) <= (e.entry_date, l.id)) AS office_running_balance`;

interface LineRow {
  id: string;
  entry_id: string;
  office_id: string;
  office_name: string;
  gl_account_id: string;
  gl_account_name: string;
  gl_code: string;
  gl_account_type: number;
  entry_date: string;
  submitted_on_date: string;
  debit: string;
  credit: string;
  currency_code: string;
  transaction_ref: string;
  manual: boolean;
  loan_id: string | null;
  savings_id: string | null;
  client_id: string | null;
  event: string;
  role: string | null;
  created_by: string;
  created_date: string;
  comments: string | null;
  reference_number: string | null;
  reverses_entry_id: string | null;
  payment_type_id: string | null;
  reversed: boolean;
  organization_running_balance?: string | null;
  office_running_balance?: string | null;
}

/** NUMERIC text at storage scale (sums come back with whatever scale Postgres gives them). */
const decimalText = (value: string | null | undefined): string => {
  const v = value ?? '0';
  const [whole, frac = ''] = v.split('.');
  return `${whole}.${frac.padEnd(6, '0').slice(0, 6)}`;
};

function line(row: LineRow): JournalLine {
  const isDebit = Number(row.debit) !== 0;
  return {
    id: idOf(row.id),
    entryId: idOf(row.entry_id),
    officeId: idOf(row.office_id),
    officeName: row.office_name,
    glAccountId: idOf(row.gl_account_id),
    glAccountName: row.gl_account_name,
    glAccountCode: row.gl_code,
    glAccountType: Number(row.gl_account_type) as GlAccountType,
    transactionDate: row.entry_date,
    submittedOnDate: row.submitted_on_date,
    side: isDebit ? 'DEBIT' : 'CREDIT',
    amount: isDebit ? row.debit : row.credit,
    currencyCode: row.currency_code,
    transactionId: row.transaction_ref,
    manualEntry: row.manual,
    ...(row.loan_id !== null ? { loanId: idOf(row.loan_id) } : {}),
    ...(row.savings_id !== null ? { savingsId: idOf(row.savings_id) } : {}),
    ...(row.client_id !== null ? { clientId: idOf(row.client_id) } : {}),
    event: row.event,
    ...(row.role !== null ? { role: row.role } : {}),
    createdBy: row.created_by,
    createdDate: row.created_date,
    ...(row.comments !== null ? { comments: row.comments } : {}),
    ...(row.reference_number !== null ? { referenceNumber: row.reference_number } : {}),
    reversed: row.reversed,
    ...(row.reverses_entry_id !== null ? { reversesEntryId: idOf(row.reverses_entry_id) } : {}),
    ...(row.payment_type_id !== null ? { paymentTypeId: idOf(row.payment_type_id) } : {}),
    ...('organization_running_balance' in row
      ? { organizationRunningBalance: decimalText(row.organization_running_balance), officeRunningBalance: decimalText(row.office_running_balance) }
      : {})
  };
}

function where(query: JournalQuery): { sql: string; params: BindValue[] } {
  const clauses: string[] = [];
  const params: BindValue[] = [];
  const add = (sql: string, value: BindValue) => {
    params.push(value);
    clauses.push(sql.replace('?', `$${params.length}`));
  };
  if (query.officeId !== undefined) add('e.office_id = ?', query.officeId);
  if (query.glAccountId !== undefined) add('l.gl_account_id = ?', query.glAccountId);
  if (query.manualEntriesOnly) clauses.push('e.manual');
  if (query.fromDate !== undefined) add('e.entry_date >= ?', query.fromDate);
  if (query.toDate !== undefined) add('e.entry_date <= ?', query.toDate);
  if (query.submittedOnDateFrom !== undefined) add('e.submitted_on_date >= ?', query.submittedOnDateFrom);
  if (query.submittedOnDateTo !== undefined) add('e.submitted_on_date <= ?', query.submittedOnDateTo);
  if (query.transactionId !== undefined) add('e.transaction_ref = ?', query.transactionId);
  if (query.entityType === 1) clauses.push('l.loan_id IS NOT NULL');
  if (query.entityType === 2) clauses.push('l.savings_id IS NOT NULL');
  if (query.loanId !== undefined) add('l.loan_id = ?', query.loanId);
  if (query.savingsId !== undefined) add('l.savings_id = ?', query.savingsId);
  if (query.entryId !== undefined) add('l.entry_id = ?', query.entryId);
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/** Journal lines matching `query`, a page of them (Fineract's default order: entry date, then id). */
export async function listJournalLines(tx: TxHandle, query: JournalQuery, page: JournalPage): Promise<{ total: number; lines: JournalLine[] }> {
  const { sql, params } = where(query);
  const [count] = await tx.query<{ total: string }>(`SELECT count(*) AS total ${FROM_LINES} ${sql}`, params);
  const direction = page.sortOrder === 'DESC' ? 'DESC' : 'ASC';
  const order = page.orderBy ? `${ORDER_COLUMNS[page.orderBy]} ${direction}, l.id ${direction}` : 'e.entry_date, l.id';
  const rows = await tx.query<LineRow>(
    `SELECT ${SELECT_LINE}${page.runningBalance ? RUNNING : ''} ${FROM_LINES} ${sql} ORDER BY ${order} OFFSET $${params.length + 1} LIMIT $${params.length + 2}`,
    [...params, page.offset, page.limit]
  );
  return { total: Number(count!.total), lines: rows.map(line) };
}

export async function findJournalLine(tx: TxHandle, id: number, runningBalance = false): Promise<JournalLine | undefined> {
  const [row] = await tx.query<LineRow>(`SELECT ${SELECT_LINE}${runningBalance ? RUNNING : ''} ${FROM_LINES} WHERE l.id = $1`, [id]);
  return row ? line(row) : undefined;
}

/** The journal entry (posting) a Fineract transactionId names, if any: its id. */
export async function entryIdsOfTransaction(tx: TxHandle, transactionId: string): Promise<number[]> {
  const rows = await tx.query<{ id: string }>('SELECT id FROM journal_entry WHERE transaction_ref = $1 ORDER BY id', [transactionId]);
  return rows.map((r) => idOf(r.id));
}

/** Natural-sign balances per account across offices and currencies, from `gl_balance` (BR-ACC-05). */
export async function accountBalances(tx: TxHandle): Promise<Map<number, string>> {
  const rows = await tx.query<{ gl_account_id: string; balance: string }>(
    `SELECT b.gl_account_id, sum(b.balance) * ${SIGN} AS balance FROM gl_balance b JOIN gl_account a ON a.id = b.gl_account_id GROUP BY b.gl_account_id, a.type`
  );
  return new Map(rows.map((r) => [idOf(r.gl_account_id), decimalText(r.balance)]));
}

/** Does any line post to the account? */
export async function hasEntries(tx: TxHandle, glAccountId: number): Promise<boolean> {
  const [row] = await tx.query('SELECT 1 FROM journal_line WHERE gl_account_id = $1 LIMIT 1', [glAccountId]);
  return Boolean(row);
}

/** Is the account's balance non-zero in some office or currency? */
export async function hasBalance(tx: TxHandle, glAccountId: number): Promise<boolean> {
  const [row] = await tx.query(
    'SELECT 1 FROM gl_balance WHERE gl_account_id = $1 GROUP BY office_id, currency_code HAVING sum(balance) <> 0 LIMIT 1',
    [glAccountId]
  );
  return Boolean(row);
}

export interface TrialBalanceRow {
  glAccountId: number;
  glCode: string;
  name: string;
  type: GlAccountType;
  currencyCode: string;
  debits: string;
  credits: string;
  /** Debits minus credits. */
  balance: string;
}

/**
 * The trial balance (BR-ACC-08): per detail account and currency, debits, credits and the debit-positive
 * balance; as of a date (inclusive), for an office and the offices under it, and for a currency, when
 * given. Σ balance is 0 per currency for the whole tenant.
 */
export async function trialBalance(tx: TxHandle, options: { asOf?: string; officeId?: number; currency?: string } = {}): Promise<TrialBalanceRow[]> {
  const params: BindValue[] = [];
  const clauses: string[] = [];
  if (options.asOf !== undefined) {
    params.push(options.asOf);
    clauses.push(`e.entry_date <= $${params.length}`);
  }
  if (options.officeId !== undefined) {
    params.push(options.officeId);
    clauses.push(`e.office_id IN (SELECT o.id FROM office o JOIN office top ON o.hierarchy LIKE top.hierarchy || '%' WHERE top.id = $${params.length})`);
  }
  if (options.currency !== undefined) {
    params.push(options.currency);
    clauses.push(`e.currency_code = $${params.length}`);
  }
  const rows = await tx.query<{ gl_account_id: string; gl_code: string; name: string; type: number; currency_code: string; debits: string; credits: string }>(
    `SELECT l.gl_account_id, a.gl_code, a.name, a.type, e.currency_code, sum(l.debit) AS debits, sum(l.credit) AS credits
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN gl_account a ON a.id = l.gl_account_id
       ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
      GROUP BY l.gl_account_id, a.gl_code, a.name, a.type, e.currency_code
      ORDER BY a.gl_code, e.currency_code`,
    params
  );
  return rows.map((r) => {
    const [debits, credits] = [decimalText(r.debits), decimalText(r.credits)];
    return {
      glAccountId: idOf(r.gl_account_id),
      glCode: r.gl_code,
      name: r.name,
      type: Number(r.type) as GlAccountType,
      currencyCode: r.currency_code,
      debits,
      credits,
      balance: subtract(debits, credits)
    };
  });
}

/** a - b for NUMERIC(19,6) texts, exactly (as integers of micro-units). */
function subtract(a: string, b: string): string {
  const micros = (v: string) => BigInt(v.replace('.', ''));
  const diff = micros(a) - micros(b);
  const negative = diff < 0n;
  const digits = (negative ? -diff : diff).toString().padStart(7, '0');
  return `${negative ? '-' : ''}${digits.slice(0, -6)}.${digits.slice(-6)}`;
}

/**
 * A loan's ledger by posting role: the net debit of its lines on each role (`journal_line.loan_id`), in its
 * currency. What a receivable role holds is what was booked and not yet settled, e.g. INTEREST_RECEIVABLE
 * is interest accrued and unpaid. Runs in the caller's transaction (any capability can read the ledger).
 */
export async function loanRoleBalances(tx: TxHandle, loanId: number, currency: string): Promise<Map<string, Money>> {
  const rows = await tx.query<{ role: string; net: string }>(
    'SELECT role, sum(debit - credit)::text AS net FROM journal_line WHERE loan_id = $1 AND role IS NOT NULL GROUP BY role',
    [loanId]
  );
  return new Map(rows.map((r) => [r.role, Money.fromDb(r.net, currency)]));
}
