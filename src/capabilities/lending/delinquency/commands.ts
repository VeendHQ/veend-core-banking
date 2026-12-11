/**
 * Delinquency ranges and buckets (Fineract's `/delinquency/ranges` and `/delinquency/buckets`, as
 * `DelinquencyWritePlatformServiceImpl` handles them):
 *
 *   CREATE_DELINQUENCY_RANGE  { classification, minimumAgeDays, maximumAgeDays? }  → { resourceId }
 *   UPDATE_DELINQUENCY_RANGE  { delinquencyRangeId, classification, minimumAgeDays, maximumAgeDays? }
 *   DELETE_DELINQUENCY_RANGE  { delinquencyRangeId }  refused while a loan has been tagged with it or a bucket holds it
 *   CREATE_DELINQUENCY_BUCKET { name, ranges: [rangeId] }  ranges must not overlap
 *   UPDATE_DELINQUENCY_BUCKET { delinquencyBucketId, name, ranges }
 *   DELETE_DELINQUENCY_BUCKET { delinquencyBucketId }  refused while a loan product uses it
 *
 * The API checks the request's shape with Fineract's codes; these commands enforce the rules:
 * - a duplicate classification or bucket name: 403 `error.msg.data.integrity.issue.entity.duplicated`;
 * - maximum below minimum: 403 `error.msg.loan.delinquency.age.days,invalid` (Fineract's code, comma included);
 * - overlapping ranges in a bucket, including after a range is changed: 403
 *   `error.msg.loan.delinquency.bucket.ages.overlaped`;
 * - an unknown range in a bucket: 404 `error.msg.delinquency.range.id.not.exist` (Fineract ignores it) [A version].
 *
 * A changed bucket or range applies from the next classification (COB, or a command on the loan); tags
 * already in the history keep the range they named.
 */

import { z } from 'zod';
import { defineCommand } from '../../../platform/commands/define.js';
import { DomainRuleError } from '../../../platform/commands/errors.js';
import { uniqueViolation } from '../../../platform/tx/index.js';
import { overlaps, type DelinquencyRangeBand } from '../engine/arrears.js';
import { entityId, idOf } from '../shared.js';
import {
  bucketIdByName,
  bucketNotFound,
  bucketsWithRange,
  duplicated,
  findBucket,
  findRange,
  linked,
  rangeIdByClassification,
  rangeNotFound,
  type DelinquencyRange
} from './store.js';

const RANGE = 'delinquencyrange';
const BUCKET = 'delinquencyBucket';
const ageDays = z.number().int().min(1).max(100_000);

const rangeFields = {
  classification: z.string().trim().min(1).max(100),
  minimumAgeDays: ageDays,
  maximumAgeDays: ageDays.nullable().optional()
};
const bucketFields = {
  name: z.string().trim().min(1).max(100),
  ranges: z.array(entityId).min(1).max(100)
};

function invalidAges(min: number, max: number | null | undefined): void {
  if (max !== undefined && max !== null && min > max) {
    throw new DomainRuleError(
      'error.msg.loan.delinquency.age.days,invalid',
      "The age days values are invalid, the maximum age days can't be lower than minimum age days",
      min,
      max
    );
  }
}

/** Refuse a set of ranges in which two share a day. */
function checkNoOverlap(ranges: readonly DelinquencyRangeBand[]): void {
  const sorted = [...ranges].sort((a, b) => a.minimumAgeDays - b.minimumAgeDays);
  for (let i = 1; i < sorted.length; i++) {
    if (overlaps(sorted[i - 1]!, sorted[i]!)) {
      throw new DomainRuleError(
        'error.msg.loan.delinquency.bucket.ages.overlaped',
        'The delinquency ranges age days values are overlaped',
        sorted[i - 1]!.classification,
        sorted[i]!.classification
      );
    }
  }
}

const rangeView = (r: Omit<DelinquencyRange, 'id'>) => ({
  classification: r.classification,
  minimumAgeDays: r.minimumAgeDays,
  maximumAgeDays: r.maximumAgeDays ?? null
});

export const createDelinquencyRange = defineCommand({
  type: 'CREATE_DELINQUENCY_RANGE',
  permission: 'CREATE_DELINQUENCY_RANGE',
  resource: RANGE,
  capability: 'lending',
  idempotency: 'optional',
  schema: z.object(rangeFields).strict(),
  async handle({ tx, payload, audit }) {
    const existing = await rangeIdByClassification(tx, payload.classification);
    if (existing !== undefined) throw duplicated(existing, 'classification');
    invalidAges(payload.minimumAgeDays, payload.maximumAgeDays);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        'INSERT INTO delinquency_range (classification, minimum_age_days, maximum_age_days) VALUES ($1, $2, $3) RETURNING id',
        [payload.classification, payload.minimumAgeDays, payload.maximumAgeDays ?? null]
      );
      id = idOf(row!.id);
    } catch (err) {
      if (uniqueViolation(err)) throw duplicated(0, 'classification');
      throw err;
    }
    const after = { classification: payload.classification, minimumAgeDays: payload.minimumAgeDays, maximumAgeDays: payload.maximumAgeDays ?? null };
    audit({ entity: 'delinquency_range', entityId: id, after });
    return { result: { resourceId: id, changes: after }, entity: 'delinquency_range', entityId: id };
  }
});

export const updateDelinquencyRange = defineCommand({
  type: 'UPDATE_DELINQUENCY_RANGE',
  permission: 'UPDATE_DELINQUENCY_RANGE',
  resource: RANGE,
  capability: 'lending',
  idempotency: 'optional',
  schema: z.object({ delinquencyRangeId: entityId, ...rangeFields }).strict(),
  async handle({ tx, payload, audit }) {
    const current = await findRange(tx, payload.delinquencyRangeId, { lock: true });
    if (!current) throw rangeNotFound(payload.delinquencyRangeId);
    invalidAges(payload.minimumAgeDays, payload.maximumAgeDays);
    const next: DelinquencyRange = {
      id: current.id,
      classification: payload.classification,
      minimumAgeDays: payload.minimumAgeDays,
      ...(payload.maximumAgeDays != null ? { maximumAgeDays: payload.maximumAgeDays } : {})
    };
    const changes: Record<string, unknown> = {};
    if (next.classification.toLowerCase() !== current.classification.toLowerCase()) {
      const other = await rangeIdByClassification(tx, next.classification);
      if (other !== undefined && other !== current.id) throw duplicated(other, 'classification');
      changes.classification = next.classification;
    }
    if (next.minimumAgeDays !== current.minimumAgeDays) changes.minimumAgeDays = next.minimumAgeDays;
    if ((next.maximumAgeDays ?? null) !== (current.maximumAgeDays ?? null)) changes.maximumAgeDays = next.maximumAgeDays ?? null;
    if (Object.keys(changes).length === 0) return { result: { resourceId: current.id, changes }, entity: 'delinquency_range', entityId: current.id };
    // The range must still fit every bucket that holds it.
    for (const bucket of await bucketsWithRange(tx, current.id)) checkNoOverlap(bucket.ranges.map((r) => (r.id === current.id ? next : r)));
    await tx.execute('UPDATE delinquency_range SET classification = $2, minimum_age_days = $3, maximum_age_days = $4, updated_at = now() WHERE id = $1', [
      current.id,
      next.classification,
      next.minimumAgeDays,
      next.maximumAgeDays ?? null
    ]);
    audit({ entity: 'delinquency_range', entityId: current.id, before: rangeView(current), after: rangeView(next) });
    return { result: { resourceId: current.id, changes }, entity: 'delinquency_range', entityId: current.id };
  }
});

export const deleteDelinquencyRange = defineCommand({
  type: 'DELETE_DELINQUENCY_RANGE',
  permission: 'DELETE_DELINQUENCY_RANGE',
  resource: RANGE,
  capability: 'lending',
  idempotency: 'optional',
  schema: z.object({ delinquencyRangeId: entityId }).strict(),
  async handle({ tx, payload, audit }) {
    const current = await findRange(tx, payload.delinquencyRangeId, { lock: true });
    if (!current) throw rangeNotFound(payload.delinquencyRangeId);
    const [use] = await tx.query<{ tags: boolean; buckets: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM loan_delinquency_tag WHERE range_id = $1) AS tags,
              EXISTS (SELECT 1 FROM delinquency_bucket_range WHERE range_id = $1) AS buckets`,
      [current.id]
    );
    // [V] Fineract refuses a range loans were tagged with; a range a bucket still holds is refused the same way.
    if (use!.tags || use!.buckets) throw linked(current.id, 'delinquencyRangeId');
    await tx.execute('DELETE FROM delinquency_range WHERE id = $1', [current.id]);
    audit({ entity: 'delinquency_range', entityId: current.id, before: rangeView(current) });
    return { result: { resourceId: current.id }, entity: 'delinquency_range', entityId: current.id };
  }
});

async function rangesFor(tx: Parameters<typeof findRange>[0], ids: readonly number[]): Promise<DelinquencyRange[]> {
  const ranges: DelinquencyRange[] = [];
  for (const id of [...new Set(ids)]) {
    const found = await findRange(tx, id);
    if (!found) throw rangeNotFound(id);
    ranges.push(found);
  }
  checkNoOverlap(ranges);
  return ranges;
}

async function setBucketRanges(tx: Parameters<typeof findRange>[0], bucketId: number, ranges: readonly DelinquencyRange[]): Promise<void> {
  await tx.execute('DELETE FROM delinquency_bucket_range WHERE bucket_id = $1', [bucketId]);
  for (const r of ranges) await tx.execute('INSERT INTO delinquency_bucket_range (bucket_id, range_id) VALUES ($1, $2)', [bucketId, r.id]);
}

export const createDelinquencyBucket = defineCommand({
  type: 'CREATE_DELINQUENCY_BUCKET',
  permission: 'CREATE_DELINQUENCY_BUCKET',
  resource: BUCKET,
  capability: 'lending',
  idempotency: 'optional',
  schema: z.object(bucketFields).strict(),
  async handle({ tx, payload, audit }) {
    const existing = await bucketIdByName(tx, payload.name);
    if (existing !== undefined) throw duplicated(existing, 'name');
    const ranges = await rangesFor(tx, payload.ranges);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>('INSERT INTO delinquency_bucket (name) VALUES ($1) RETURNING id', [payload.name]);
      id = idOf(row!.id);
    } catch (err) {
      if (uniqueViolation(err)) throw duplicated(0, 'name');
      throw err;
    }
    await setBucketRanges(tx, id, ranges);
    audit({ entity: 'delinquency_bucket', entityId: id, after: { name: payload.name, ranges: ranges.map((r) => r.id) } });
    return { result: { resourceId: id }, entity: 'delinquency_bucket', entityId: id };
  }
});

export const updateDelinquencyBucket = defineCommand({
  type: 'UPDATE_DELINQUENCY_BUCKET',
  permission: 'UPDATE_DELINQUENCY_BUCKET',
  resource: BUCKET,
  capability: 'lending',
  idempotency: 'optional',
  schema: z.object({ delinquencyBucketId: entityId, ...bucketFields }).strict(),
  async handle({ tx, payload, audit }) {
    const current = await findBucket(tx, payload.delinquencyBucketId, { lock: true });
    if (!current) throw bucketNotFound(payload.delinquencyBucketId);
    const ranges = await rangesFor(tx, payload.ranges);
    const changes: Record<string, unknown> = {};
    if (payload.name.toLowerCase() !== current.name.toLowerCase()) {
      const other = await bucketIdByName(tx, payload.name);
      if (other !== undefined && other !== current.id) throw duplicated(other, 'name');
      await tx.execute('UPDATE delinquency_bucket SET name = $2, updated_at = now() WHERE id = $1', [current.id, payload.name]);
      changes.name = payload.name;
    }
    const before = current.ranges.map((r) => r.id).sort((a, b) => a - b);
    const after = ranges.map((r) => r.id).sort((a, b) => a - b);
    if (before.join() !== after.join()) {
      await setBucketRanges(tx, current.id, ranges);
      changes.ranges = after;
    }
    audit({ entity: 'delinquency_bucket', entityId: current.id, before: { name: current.name, ranges: before }, after: { name: payload.name, ranges: after } });
    return { result: { resourceId: current.id, changes }, entity: 'delinquency_bucket', entityId: current.id };
  }
});

export const deleteDelinquencyBucket = defineCommand({
  type: 'DELETE_DELINQUENCY_BUCKET',
  permission: 'DELETE_DELINQUENCY_BUCKET',
  resource: BUCKET,
  capability: 'lending',
  idempotency: 'optional',
  schema: z.object({ delinquencyBucketId: entityId }).strict(),
  async handle({ tx, payload, audit }) {
    const current = await findBucket(tx, payload.delinquencyBucketId, { lock: true });
    if (!current) throw bucketNotFound(payload.delinquencyBucketId);
    const [use] = await tx.query<{ used: boolean }>('SELECT EXISTS (SELECT 1 FROM loan_product WHERE delinquency_bucket_id = $1) AS used', [current.id]);
    if (use!.used) throw linked(current.id, 'delinquencyBucketId');
    await tx.execute('DELETE FROM delinquency_bucket WHERE id = $1', [current.id]);
    audit({ entity: 'delinquency_bucket', entityId: current.id, before: { name: current.name, ranges: current.ranges.map((r) => r.id) } });
    return { result: { resourceId: current.id }, entity: 'delinquency_bucket', entityId: current.id };
  }
});

export const DELINQUENCY_COMMANDS = [
  createDelinquencyRange,
  updateDelinquencyRange,
  deleteDelinquencyRange,
  createDelinquencyBucket,
  updateDelinquencyBucket,
  deleteDelinquencyBucket
];
