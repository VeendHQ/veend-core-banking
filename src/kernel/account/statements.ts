/**
 * Statements (ADR-011; architecture review §3.2 "one Statement service"): an account's statement is read
 * from the ledger, not from a product's own transaction table, so every kind gets the same statement and
 * it cannot disagree with the books.
 *
 * - Lines: journal lines carrying the account's dimension (loan id or savings id) on the roles the
 *   engine's `statement` names, in the engine's normal direction (a deposit grows by credits, a loan's
 *   principal by debits), ordered by entry date then line id.
 * - Opening balance: the same lines before `from`; closing: opening plus the period's lines, which is the
 *   ledger balance at `to`.
 * - `reconcileAccount`: the ledger balance against the balance components the engine pairs with it; the
 *   COB checks every account with it.
 * - Reads only: they run in the caller's scope (the kernel's, or a capability's, which sees the kernel). An account whose product posts nothing (accounting rule NONE) has
 *   an empty statement and does not reconcile against the ledger.
 */

import { Money } from '../../platform/money/index.js';
import type { TxHandle } from '../../platform/tx/index.js';
import { accountBalances, accountNotFound, findAccount } from './accounts.js';
import { productEngines, type AccountRef } from './engine.js';

export interface StatementLine {
  entryId: number;
  lineId: number;
  transactionId: string;
  /** The accounting (booking) date. */
  entryDate: string;
  valueDate: string;
  event: string;
  role: string;
  /** In the account's normal direction: an increase is positive. */
  amount: Money;
  balance: Money;
  reversal: boolean;
}

export interface Statement {
  account: AccountRef;
  currency: string;
  from?: string;
  to?: string;
  opening: Money;
  lines: StatementLine[];
  closing: Money;
}

const DIMENSION = { LOAN: 'loan_id', SAVINGS: 'savings_id' } as const;

/** The account's statement for [from, to] (either end open). */
export async function accountStatement(tx: TxHandle, ref: AccountRef, period: { from?: string; to?: string } = {}): Promise<Statement> {
  const account = await findAccount(tx, ref);
  if (!account) throw accountNotFound(ref);
  const spec = productEngines.get(account.kind).statement;
  const sign = spec.normal === 'DEBIT' ? '' : '-';
  const column = DIMENSION[ref.space];
  const roles = [...spec.roles];
  const currency = account.currency;
  let opening = Money.zero(currency);
  if (period.from !== undefined) {
    const [row] = await tx.query<{ total: string | null }>(
      `SELECT sum(${sign}(l.debit - l.credit)) AS total FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE l.${column} = $1 AND l.role = ANY($2) AND e.currency_code = $3 AND e.entry_date < $4`,
      [ref.id, roles, currency, period.from]
    );
    if (row?.total) opening = Money.fromDb(row.total, currency);
  }
  const params: Array<string | number | string[]> = [ref.id, roles, currency];
  const range: string[] = [];
  if (period.from !== undefined) {
    params.push(period.from);
    range.push(`e.entry_date >= $${params.length}`);
  }
  if (period.to !== undefined) {
    params.push(period.to);
    range.push(`e.entry_date <= $${params.length}`);
  }
  const rows = await tx.query<{
    entry_id: string;
    line_id: string;
    transaction_ref: string;
    entry_date: string;
    value_date: string;
    event: string;
    role: string;
    amount: string;
    reversal: boolean;
  }>(
    `SELECT e.id AS entry_id, l.id AS line_id, e.transaction_ref, to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date,
            to_char(e.value_date, 'YYYY-MM-DD') AS value_date, e.event, l.role, ${sign}(l.debit - l.credit) AS amount,
            e.reverses_entry_id IS NOT NULL AS reversal
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
      WHERE l.${column} = $1 AND l.role = ANY($2) AND e.currency_code = $3${range.map((r) => ` AND ${r}`).join('')}
      ORDER BY e.entry_date, l.id`,
    params
  );
  let balance = opening;
  const lines = rows.map((r) => {
    const amount = Money.fromDb(r.amount, currency);
    balance = balance.plus(amount);
    return {
      entryId: Number(r.entry_id),
      lineId: Number(r.line_id),
      transactionId: r.transaction_ref,
      entryDate: r.entry_date,
      valueDate: r.value_date,
      event: r.event,
      role: r.role,
      amount,
      balance,
      reversal: r.reversal
    };
  });
  return {
    account: ref,
    currency,
    ...(period.from !== undefined ? { from: period.from } : {}),
    ...(period.to !== undefined ? { to: period.to } : {}),
    opening,
    lines,
    closing: balance
  };
}

export interface Reconciliation {
  ledger: Money;
  components: Money;
  matches: boolean;
}

/** The account's ledger balance (its statement's closing) against the components the engine pairs with it. */
export async function reconcileAccount(tx: TxHandle, ref: AccountRef): Promise<Reconciliation> {
  const statement = await accountStatement(tx, ref);
  const account = (await findAccount(tx, ref))!;
  const spec = productEngines.get(account.kind).statement;
  const balances = await accountBalances(tx, ref, account.currency);
  const components = Money.sum(
    spec.components.map((c) => balances.get(c) ?? Money.zero(account.currency)),
    account.currency
  );
  return { ledger: statement.closing, components, matches: statement.closing.equals(components) };
}
