/**
 * Delinquency ranges, buckets, and loans' delinquency (migration capability/lending/0007_delinquency.sql).
 */

import { DataIntegrityViolationError, EntityNotFoundError } from '../../../platform/commands/errors.js';
import { Money } from '../../../platform/money/index.js';
import type { TxHandle } from '../../../platform/tx/index.js';
import type { DelinquencyRangeBand } from '../engine/arrears.js';

export interface DelinquencyRange extends DelinquencyRangeBand {
  id: number;
  classification: string;
  minimumAgeDays: number;
  maximumAgeDays?: number;
}

export interface DelinquencyBucket {
  id: number;
  name: string;
  /** The bucket products created without one get. */
  isDefault: boolean;
  /** By minimum age. */
  ranges: DelinquencyRange[];
}

export interface LoanDelinquency {
  loanId: number;
  asOf: string;
  pastDueDays: number;
  delinquentDays: number;
  overdueSince?: string;
  overdue: { PRINCIPAL: Money; INTEREST: Money; FEE: Money; PENALTY: Money };
  rangeId?: number;
}

export interface DelinquencyTag {
  id: number;
  loanId: number;
  range: DelinquencyRange;
  addedOn: string;
  liftedOn?: string;
}

interface RangeRow {
  id: string;
  classification: string;
  minimum_age_days: number;
  maximum_age_days: number | null;
}

const RANGE_COLUMNS = 'r.id, r.classification, r.minimum_age_days, r.maximum_age_days';
const DATE = (column: string, as = column.replace(/^\w+\./, '')) => `to_char(${column}, 'YYYY-MM-DD') AS ${as}`;

const range = (r: RangeRow): DelinquencyRange => ({
  id: Number(r.id),
  classification: r.classification,
  minimumAgeDays: r.minimum_age_days,
  ...(r.maximum_age_days !== null ? { maximumAgeDays: r.maximum_age_days } : {})
});

export function rangeNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.delinquency.range.id.not.exist', `Delinquency range with id \`${id}\` does not exist.`, id);
}

export function bucketNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.delinquency.bucket.id.not.exist', `Delinquency bucket with id \`${id}\` does not exist.`, id);
}

/** [V] Fineract's PlatformDataIntegrityException for a range or bucket still in use. */
export function linked(id: number, parameter: string): DataIntegrityViolationError {
  return new DataIntegrityViolationError('error.msg.data.integrity.issue.entity.linked', `Data integrity issue with resource: ${id}`, parameter, id);
}

/** [V] Fineract's PlatformDataIntegrityException for a classification or bucket name already taken. */
export function duplicated(id: number, parameter: string): DataIntegrityViolationError {
  return new DataIntegrityViolationError('error.msg.data.integrity.issue.entity.duplicated', `Data integrity issue with resource: ${id}`, parameter, id);
}

export async function listRanges(tx: TxHandle): Promise<DelinquencyRange[]> {
  const rows = await tx.query<RangeRow>(`SELECT ${RANGE_COLUMNS} FROM delinquency_range r ORDER BY r.minimum_age_days, r.id`);
  return rows.map(range);
}

export async function findRange(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<DelinquencyRange | undefined> {
  const [row] = await tx.query<RangeRow>(`SELECT ${RANGE_COLUMNS} FROM delinquency_range r WHERE r.id = $1${options.lock ? ' FOR UPDATE' : ''}`, [id]);
  return row ? range(row) : undefined;
}

export async function rangeIdByClassification(tx: TxHandle, classification: string): Promise<number | undefined> {
  const [row] = await tx.query<{ id: string }>('SELECT id FROM delinquency_range WHERE classification = $1', [classification]);
  return row ? Number(row.id) : undefined;
}

async function rangesOfBuckets(tx: TxHandle, bucketIds: readonly number[]): Promise<Map<number, DelinquencyRange[]>> {
  const rows = await tx.query<RangeRow & { bucket_id: string }>(
    `SELECT m.bucket_id, ${RANGE_COLUMNS} FROM delinquency_bucket_range m JOIN delinquency_range r ON r.id = m.range_id
      WHERE m.bucket_id = ANY($1::bigint[]) ORDER BY r.minimum_age_days, r.id`,
    [bucketIds.map(String)]
  );
  const by = new Map<number, DelinquencyRange[]>(bucketIds.map((id) => [id, []]));
  for (const r of rows) by.get(Number(r.bucket_id))!.push(range(r));
  return by;
}

export async function listBuckets(tx: TxHandle): Promise<DelinquencyBucket[]> {
  const rows = await tx.query<{ id: string; name: string; is_default: boolean }>('SELECT id, name, is_default FROM delinquency_bucket ORDER BY id');
  const ranges = await rangesOfBuckets(tx, rows.map((r) => Number(r.id)));
  return rows.map((r) => ({ id: Number(r.id), name: r.name, isDefault: r.is_default, ranges: ranges.get(Number(r.id))! }));
}

export async function findBucket(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<DelinquencyBucket | undefined> {
  const [row] = await tx.query<{ id: string; name: string; is_default: boolean }>(
    `SELECT id, name, is_default FROM delinquency_bucket WHERE id = $1${options.lock ? ' FOR UPDATE' : ''}`,
    [id]
  );
  if (!row) return undefined;
  return { id: Number(row.id), name: row.name, isDefault: row.is_default, ranges: (await rangesOfBuckets(tx, [id])).get(id)! };
}

export async function bucketIdByName(tx: TxHandle, name: string): Promise<number | undefined> {
  const [row] = await tx.query<{ id: string }>('SELECT id FROM delinquency_bucket WHERE name = $1', [name]);
  return row ? Number(row.id) : undefined;
}

export async function defaultBucketId(tx: TxHandle): Promise<number | undefined> {
  const [row] = await tx.query<{ id: string }>('SELECT id FROM delinquency_bucket WHERE is_default');
  return row ? Number(row.id) : undefined;
}

/** The buckets a range belongs to, with all their ranges (to check a changed range still fits each). */
export async function bucketsWithRange(tx: TxHandle, rangeId: number): Promise<DelinquencyBucket[]> {
  const rows = await tx.query<{ bucket_id: string }>('SELECT bucket_id FROM delinquency_bucket_range WHERE range_id = $1 ORDER BY bucket_id', [rangeId]);
  const buckets: DelinquencyBucket[] = [];
  for (const r of rows) buckets.push((await findBucket(tx, Number(r.bucket_id)))!);
  return buckets;
}

/** The loan's delinquency bucket and arrears settings: its product's bucket and its product version's grace. */
export async function loanDelinquencySettings(
  tx: TxHandle,
  loanId: number
): Promise<{ bucketId?: number; tolerance: string; graceDays: number } | undefined> {
  const [row] = await tx.query<{ bucket_id: string | null; tolerance: string | null; grace: number | null }>(
    `SELECT p.delinquency_bucket_id AS bucket_id, v.terms #>> '{grace,arrearsTolerance}' AS tolerance, (v.terms #>> '{grace,daysInArrearsGrace}')::int AS grace
       FROM loan l JOIN loan_product p ON p.id = l.product_id
       JOIN loan_product_version v ON v.product_id = l.product_id AND v.version = l.product_version
      WHERE l.id = $1`,
    [loanId]
  );
  if (!row) return undefined;
  return { ...(row.bucket_id !== null ? { bucketId: Number(row.bucket_id) } : {}), tolerance: row.tolerance ?? '0', graceDays: row.grace ?? 0 };
}

interface DelinquencyRow {
  loan_id: string;
  as_of: string;
  past_due_days: number;
  delinquent_days: number;
  overdue_since: string | null;
  overdue_principal: string;
  overdue_interest: string;
  overdue_fee: string;
  overdue_penalty: string;
  range_id: string | null;
}

export async function findLoanDelinquency(tx: TxHandle, loanId: number, currency: string): Promise<LoanDelinquency | undefined> {
  const [r] = await tx.query<DelinquencyRow>(
    `SELECT loan_id, ${DATE('as_of')}, past_due_days, delinquent_days, ${DATE('overdue_since')}, overdue_principal::text AS overdue_principal,
            overdue_interest::text AS overdue_interest, overdue_fee::text AS overdue_fee, overdue_penalty::text AS overdue_penalty, range_id
       FROM loan_delinquency WHERE loan_id = $1`,
    [loanId]
  );
  if (!r) return undefined;
  const m = (v: string) => Money.fromDb(v, currency);
  return {
    loanId,
    asOf: r.as_of,
    pastDueDays: r.past_due_days,
    delinquentDays: r.delinquent_days,
    ...(r.overdue_since !== null ? { overdueSince: r.overdue_since } : {}),
    overdue: { PRINCIPAL: m(r.overdue_principal), INTEREST: m(r.overdue_interest), FEE: m(r.overdue_fee), PENALTY: m(r.overdue_penalty) },
    ...(r.range_id !== null ? { rangeId: Number(r.range_id) } : {})
  };
}

export async function saveLoanDelinquency(tx: TxHandle, d: LoanDelinquency): Promise<void> {
  await tx.execute(
    `INSERT INTO loan_delinquency (loan_id, as_of, past_due_days, delinquent_days, overdue_since, overdue_principal, overdue_interest, overdue_fee, overdue_penalty, range_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (loan_id) DO UPDATE SET as_of = EXCLUDED.as_of, past_due_days = EXCLUDED.past_due_days, delinquent_days = EXCLUDED.delinquent_days,
       overdue_since = EXCLUDED.overdue_since, overdue_principal = EXCLUDED.overdue_principal, overdue_interest = EXCLUDED.overdue_interest,
       overdue_fee = EXCLUDED.overdue_fee, overdue_penalty = EXCLUDED.overdue_penalty, range_id = EXCLUDED.range_id, updated_at = now()`,
    [
      d.loanId,
      d.asOf,
      d.pastDueDays,
      d.delinquentDays,
      d.overdueSince ?? null,
      d.overdue.PRINCIPAL.toDb(),
      d.overdue.INTEREST.toDb(),
      d.overdue.FEE.toDb(),
      d.overdue.PENALTY.toDb(),
      d.rangeId ?? null
    ]
  );
}

interface TagRow extends RangeRow {
  tag_id: string;
  loan_id: string;
  added_on: string;
  lifted_on: string | null;
}

const TAG_SELECT = `SELECT t.id AS tag_id, t.loan_id, ${DATE('t.added_on')}, ${DATE('t.lifted_on')}, ${RANGE_COLUMNS}
  FROM loan_delinquency_tag t JOIN delinquency_range r ON r.id = t.range_id`;

const tag = (r: TagRow): DelinquencyTag => ({
  id: Number(r.tag_id),
  loanId: Number(r.loan_id),
  range: range(r),
  addedOn: r.added_on,
  ...(r.lifted_on !== null ? { liftedOn: r.lifted_on } : {})
});

export async function openTag(tx: TxHandle, loanId: number): Promise<DelinquencyTag | undefined> {
  const [row] = await tx.query<TagRow>(`${TAG_SELECT} WHERE t.loan_id = $1 AND t.lifted_on IS NULL`, [loanId]);
  return row ? tag(row) : undefined;
}

/** Newest first, as Fineract's `findByLoanOrderByAddedOnDateDesc`. */
export async function tagHistory(tx: TxHandle, loanId: number): Promise<DelinquencyTag[]> {
  const rows = await tx.query<TagRow>(`${TAG_SELECT} WHERE t.loan_id = $1 ORDER BY t.added_on DESC, t.id DESC`, [loanId]);
  return rows.map(tag);
}

export async function liftTag(tx: TxHandle, tagId: number, on: string): Promise<void> {
  // A tag added and lifted on one day (a later command the same day) is lifted that day.
  await tx.execute('UPDATE loan_delinquency_tag SET lifted_on = GREATEST(added_on, $2::date) WHERE id = $1', [tagId, on]);
}

export async function addTag(tx: TxHandle, loanId: number, rangeId: number, on: string, commandId: number): Promise<void> {
  await tx.execute('INSERT INTO loan_delinquency_tag (loan_id, range_id, added_on, command_id) VALUES ($1, $2, $3, $4)', [loanId, rangeId, on, commandId]);
}
