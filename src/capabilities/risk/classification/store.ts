/**
 * The classification engine's store (ADR-011: Credit risk is the single classification owner for loans and
 * overdrafts; roadmap "Classification engine"):
 *
 * - The classes are the provision categories with a days-past-due range (seeded with the CBN MFB classes,
 *   BR-WO-04). An exposure's class is the one whose inclusive range holds its days past due; the database
 *   keeps the ranges disjoint, so there is at most one.
 * - `classify` writes an exposure's row in the COB date's snapshot (class, days past due, all three
 *   exposure amounts of BR-WO-04a) in one statement, and answers the class it had in the previous snapshot.
 *   Everything that reports classification reads these rows: provisioning, the Loan Classification report
 *   and, from P5, the CBN 761 return (BR-REG-09). None of them recomputes days past due or classes.
 * - A date's snapshot is complete once its `classification_run` row is written (the CLASSIFICATION tenant
 *   step, after every item). Daily snapshots are kept SNAPSHOT_RETENTION_DAYS, month-ends always.
 */

import type { AccountKind, Exposure } from '../../../kernel/account/contract.js';
import { Money } from '../../../platform/money/index.js';
import type { TxHandle } from '../../../platform/tx/index.js';

export const SNAPSHOT_RETENTION_DAYS = 31;

export interface ClassificationClass {
  categoryId: number;
  name: string;
  minDaysPastDue: number;
  maxDaysPastDue: number;
}

export async function listClasses(tx: TxHandle): Promise<ClassificationClass[]> {
  const rows = await tx.query<{ id: string; name: string; min_days_past_due: number; max_days_past_due: number }>(
    'SELECT id, name, min_days_past_due, max_days_past_due FROM provision_category WHERE min_days_past_due IS NOT NULL ORDER BY min_days_past_due'
  );
  return rows.map((r) => ({ categoryId: Number(r.id), name: r.name, minDaysPastDue: r.min_days_past_due, maxDaysPastDue: r.max_days_past_due }));
}

export interface Classified {
  categoryId: number | null;
  /** The class in the latest earlier snapshot; undefined when the exposure had none. */
  previous?: number | null;
}

/** Write the exposure's row in `cobDate`'s snapshot, classed by its days past due. */
export async function classify(tx: TxHandle, cobDate: string, e: Exposure): Promise<Classified> {
  const [row] = await tx.query<{ category_id: string | null; had: boolean; previous: string | null }>(
    `WITH prev AS (
       SELECT category_id FROM classification_snapshot
        WHERE account_kind = $2 AND account_id = $3 AND cob_date < $1::date
        ORDER BY cob_date DESC LIMIT 1
     ), written AS (
       INSERT INTO classification_snapshot (cob_date, account_kind, account_id, product_id, office_id, currency_code, days_past_due,
                                            category_id, principal_outstanding, total_outstanding, past_due, npa)
       VALUES ($1, $2, $3, $4, $5, $6, $7,
               (SELECT id FROM provision_category WHERE min_days_past_due <= $7 AND $7 <= max_days_past_due),
               $8, $9, $10, $11)
       ON CONFLICT (cob_date, account_kind, account_id) DO UPDATE SET
         product_id = EXCLUDED.product_id, office_id = EXCLUDED.office_id, currency_code = EXCLUDED.currency_code,
         days_past_due = EXCLUDED.days_past_due, category_id = EXCLUDED.category_id,
         principal_outstanding = EXCLUDED.principal_outstanding, total_outstanding = EXCLUDED.total_outstanding,
         past_due = EXCLUDED.past_due, npa = EXCLUDED.npa, classified_at = now()
       RETURNING category_id
     )
     SELECT written.category_id, EXISTS (SELECT 1 FROM prev) AS had, (SELECT category_id FROM prev) AS previous FROM written`,
    [
      cobDate,
      e.kind,
      e.accountId,
      e.productId,
      e.officeId,
      e.currency,
      e.daysPastDue,
      e.principalOutstanding.toDb(),
      e.totalOutstanding.toDb(),
      e.pastDue.toDb(),
      e.npa
    ]
  );
  const num = (v: string | null) => (v === null ? null : Number(v));
  return { categoryId: num(row!.category_id), ...(row!.had ? { previous: num(row!.previous) } : {}) };
}

/** Remove the account's row from `cobDate`'s snapshot (it carries no exposure that day). */
export async function unclassify(tx: TxHandle, cobDate: string, kind: AccountKind, accountId: number): Promise<void> {
  await tx.execute('DELETE FROM classification_snapshot WHERE cob_date = $1 AND account_kind = $2 AND account_id = $3', [cobDate, kind, accountId]);
}

/** Mark `cobDate`'s snapshot complete and prune old snapshots; answers the rows written and pruned. */
export async function completeSnapshot(tx: TxHandle, cobDate: string): Promise<{ accounts: number; pruned: number }> {
  const [count] = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM classification_snapshot WHERE cob_date = $1', [cobDate]);
  await tx.execute(
    `INSERT INTO classification_run (cob_date, accounts) VALUES ($1, $2)
     ON CONFLICT (cob_date) DO UPDATE SET accounts = EXCLUDED.accounts, completed_at = now()`,
    [cobDate, count!.n]
  );
  const old = `cob_date < $1::date - $2::int AND cob_date <> (date_trunc('month', cob_date) + interval '1 month - 1 day')::date`;
  const pruned = await tx.execute(`DELETE FROM classification_snapshot WHERE ${old}`, [cobDate, SNAPSHOT_RETENTION_DAYS]);
  await tx.execute(`DELETE FROM classification_run WHERE ${old}`, [cobDate, SNAPSHOT_RETENTION_DAYS]);
  return { accounts: count!.n, pruned };
}

/** True when `cobDate` has a complete snapshot. */
export async function snapshotComplete(tx: TxHandle, cobDate: string): Promise<boolean> {
  const [row] = await tx.query<{ found: boolean }>('SELECT EXISTS (SELECT 1 FROM classification_run WHERE cob_date = $1) AS found', [cobDate]);
  return row!.found;
}

/** The latest complete snapshot's date on or before `onOrBefore` (any, when absent). */
export async function latestSnapshot(tx: TxHandle, onOrBefore?: string): Promise<string | undefined> {
  const [row] = await tx.query<{ cob_date: string | null }>(
    `SELECT to_char(max(cob_date), 'YYYY-MM-DD') AS cob_date FROM classification_run${onOrBefore ? ' WHERE cob_date <= $1' : ''}`,
    onOrBefore ? [onOrBefore] : []
  );
  return row?.cob_date ?? undefined;
}

/** One account's row in a snapshot. */
export interface SnapshotRow {
  cobDate: string;
  kind: AccountKind;
  accountId: number;
  productId: number;
  officeId: number;
  currency: string;
  daysPastDue: number;
  categoryId: number | null;
  principalOutstanding: Money;
  totalOutstanding: Money;
  pastDue: Money;
  npa: boolean;
}

/** An account's rows, newest first. */
export async function accountHistory(tx: TxHandle, kind: AccountKind, accountId: number): Promise<SnapshotRow[]> {
  const rows = await tx.query<{
    cob_date: string;
    product_id: string;
    office_id: string;
    currency_code: string;
    days_past_due: number;
    category_id: string | null;
    principal_outstanding: string;
    total_outstanding: string;
    past_due: string;
    npa: boolean;
  }>(
    `SELECT to_char(cob_date, 'YYYY-MM-DD') AS cob_date, product_id, office_id, currency_code, days_past_due, category_id,
            principal_outstanding::text, total_outstanding::text, past_due::text, npa
       FROM classification_snapshot WHERE account_kind = $1 AND account_id = $2 ORDER BY cob_date DESC`,
    [kind, accountId]
  );
  return rows.map((r) => ({
    cobDate: r.cob_date,
    kind,
    accountId,
    productId: Number(r.product_id),
    officeId: Number(r.office_id),
    currency: r.currency_code,
    daysPastDue: r.days_past_due,
    categoryId: r.category_id === null ? null : Number(r.category_id),
    principalOutstanding: Money.fromDb(r.principal_outstanding, r.currency_code),
    totalOutstanding: Money.fromDb(r.total_outstanding, r.currency_code),
    pastDue: Money.fromDb(r.past_due, r.currency_code),
    npa: r.npa
  }));
}

/** A snapshot's totals per class and currency (the Loan Classification report; CBN 761's buckets). */
export interface ClassTotal {
  categoryId: number | null;
  currency: string;
  accounts: number;
  principalOutstanding: Money;
  totalOutstanding: Money;
  pastDue: Money;
}

export async function classTotals(tx: TxHandle, cobDate: string, filter: { officeIds?: readonly number[]; kind?: AccountKind } = {}): Promise<ClassTotal[]> {
  const where = ['cob_date = $1'];
  const params: Array<string | number[]> = [cobDate];
  if (filter.kind) {
    params.push(filter.kind);
    where.push(`account_kind = $${params.length}`);
  }
  if (filter.officeIds) {
    params.push([...filter.officeIds]);
    where.push(`office_id = ANY($${params.length}::bigint[])`);
  }
  const rows = await tx.query<{ category_id: string | null; currency_code: string; n: number; principal: string; total: string; past_due: string }>(
    `SELECT category_id, currency_code, count(*)::int AS n, sum(principal_outstanding)::text AS principal,
            sum(total_outstanding)::text AS total, sum(past_due)::text AS past_due
       FROM classification_snapshot WHERE ${where.join(' AND ')}
      GROUP BY category_id, currency_code ORDER BY currency_code, category_id NULLS LAST`,
    params
  );
  return rows.map((r) => ({
    categoryId: r.category_id === null ? null : Number(r.category_id),
    currency: r.currency_code,
    accounts: r.n,
    principalOutstanding: Money.fromDb(r.principal, r.currency_code),
    totalOutstanding: Money.fromDb(r.total, r.currency_code),
    pastDue: Money.fromDb(r.past_due, r.currency_code)
  }));
}
