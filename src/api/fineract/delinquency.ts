/**
 * Delinquency ranges and buckets, Fineract [V] 1.9 `/delinquency` (05-modules/cob-jobs.md FR-COB-07, §14):
 *
 *   GET    /delinquency/ranges                DelinquencyRangeData[]
 *   GET    /delinquency/ranges/{id}           DelinquencyRangeData
 *   POST   /delinquency/ranges                { classification, minimumAgeDays, maximumAgeDays?, locale }
 *   PUT    /delinquency/ranges/{id}           the same, in full
 *   DELETE /delinquency/ranges/{id}
 *   GET    /delinquency/buckets               DelinquencyBucketData[]
 *   GET    /delinquency/buckets/{id}          DelinquencyBucketData
 *   POST   /delinquency/buckets               { name, ranges: [rangeId] }
 *   PUT    /delinquency/buckets/{id}          the same, in full
 *   DELETE /delinquency/buckets/{id}
 *
 * Fineract reads both under READ_DELINQUENCY_BUCKET. Its validators run here (resources
 * `delinquencyrange.create` and `delinquencyBucket.create`, `locale` required for ranges); the rules that
 * need the database (duplicates, overlaps, links) are the commands'.
 */

import type { Request } from 'express';
import {
  readDelinquencyBucket,
  readDelinquencyBuckets,
  readDelinquencyRange,
  readDelinquencyRanges,
  type DelinquencyBucket,
  type DelinquencyRange
} from '../../capabilities/lending/contract.js';
import type { RouteSpec } from './access.js';
import { commandRoute } from './commands.js';
import { notFound } from './errors.js';
import { idParam, tenantKeyOf } from './inputs.js';
import { FineractRequest } from './validation.js';

export interface DelinquencyRangeData {
  id: number;
  classification: string;
  minimumAgeDays: number;
  maximumAgeDays?: number;
}

export interface DelinquencyBucketData {
  id: number;
  name: string;
  ranges: DelinquencyRangeData[];
}

export const delinquencyRangeData = (r: DelinquencyRange): DelinquencyRangeData => ({
  id: r.id,
  classification: r.classification,
  minimumAgeDays: r.minimumAgeDays,
  ...(r.maximumAgeDays !== undefined ? { maximumAgeDays: r.maximumAgeDays } : {})
});

export const delinquencyBucketData = (b: DelinquencyBucket): DelinquencyBucketData => ({ id: b.id, name: b.name, ranges: b.ranges.map(delinquencyRangeData) });

// [V] DelinquencyRangeNotFoundException / DelinquencyBucketNotFoundException.
const rangeNotFound = (id: string | number) => notFound('error.msg.delinquency.range.id.not.exist', `Delinquency range with identifier ${id} does not exist`, id);
const bucketNotFound = (id: string | number) => notFound('error.msg.delinquency.bucket.id.not.exist', `Delinquency bucket with identifier ${id} does not exist`, id);
const rangeIdOf = (req: Request) => idParam(req, 'rangeId', rangeNotFound);
const bucketIdOf = (req: Request) => idParam(req, 'bucketId', bucketNotFound);

const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {});

/** [V] DelinquencyRangeParseAndValidator: whole numbers above 0; Fineract reads them with the request's locale. */
function rangeInput(req: Request, extra?: Record<string, unknown>): Record<string, unknown> {
  const body = bodyOf(req);
  const r = new FineractRequest(body).supportedParameters('classification', 'minimumAgeDays', 'maximumAgeDays');
  const rule = (name: string) => r.parameter('delinquencyrange.create', name);
  rule('locale').notBlank();
  rule('classification').notBlank();
  rule('minimumAgeDays').notBlank().integerGreaterThanNumber(0);
  rule('maximumAgeDays').integerGreaterThanNumber(0);
  r.throwIfErrors();
  const whole = (v: unknown) => (v === undefined || v === null || v === '' ? null : Number(v));
  return {
    classification: body.classification,
    minimumAgeDays: whole(body.minimumAgeDays),
    maximumAgeDays: whole(body.maximumAgeDays),
    ...extra
  };
}

/** [V] DelinquencyBucketParseAndValidator: range ids as numbers or numeric strings. */
function bucketInput(req: Request, extra?: Record<string, unknown>): Record<string, unknown> {
  const body = bodyOf(req);
  const r = new FineractRequest(body).supportedParameters('name', 'ranges');
  r.parameter('delinquencyBucket.create', 'name').notBlank();
  r.parameter('delinquencyBucket.create', 'ranges').notNull().arrayNotEmpty();
  r.throwIfErrors();
  const ranges = (body.ranges as unknown[]).map((id) => (typeof id === 'string' && /^\d+$/.test(id.trim()) ? Number(id) : id));
  return { name: body.name, ranges, ...extra };
}

export const DELINQUENCY_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/ranges',
    access: { permission: 'READ_DELINQUENCY_BUCKET' },
    handler: async (req, res) => {
      res.json((await readDelinquencyRanges(tenantKeyOf(req))).map(delinquencyRangeData));
    }
  },
  {
    method: 'get',
    path: '/ranges/:rangeId',
    access: { permission: 'READ_DELINQUENCY_BUCKET' },
    handler: async (req, res) => {
      const id = rangeIdOf(req);
      const range = await readDelinquencyRange(tenantKeyOf(req), id);
      if (!range) throw rangeNotFound(id);
      res.json(delinquencyRangeData(range));
    }
  },
  commandRoute({ method: 'post', path: '/ranges', command: 'CREATE_DELINQUENCY_RANGE', input: (req) => rangeInput(req) }),
  commandRoute({
    method: 'put',
    path: '/ranges/:rangeId',
    command: 'UPDATE_DELINQUENCY_RANGE',
    input: (req) => rangeInput(req, { delinquencyRangeId: rangeIdOf(req) })
  }),
  commandRoute({ method: 'delete', path: '/ranges/:rangeId', command: 'DELETE_DELINQUENCY_RANGE', input: (req) => ({ delinquencyRangeId: rangeIdOf(req) }) }),
  {
    method: 'get',
    path: '/buckets',
    access: { permission: 'READ_DELINQUENCY_BUCKET' },
    handler: async (req, res) => {
      res.json((await readDelinquencyBuckets(tenantKeyOf(req))).map(delinquencyBucketData));
    }
  },
  {
    method: 'get',
    path: '/buckets/:bucketId',
    access: { permission: 'READ_DELINQUENCY_BUCKET' },
    handler: async (req, res) => {
      const id = bucketIdOf(req);
      const bucket = await readDelinquencyBucket(tenantKeyOf(req), id);
      if (!bucket) throw bucketNotFound(id);
      res.json(delinquencyBucketData(bucket));
    }
  },
  commandRoute({ method: 'post', path: '/buckets', command: 'CREATE_DELINQUENCY_BUCKET', input: (req) => bucketInput(req) }),
  commandRoute({
    method: 'put',
    path: '/buckets/:bucketId',
    command: 'UPDATE_DELINQUENCY_BUCKET',
    input: (req) => bucketInput(req, { delinquencyBucketId: bucketIdOf(req) })
  }),
  commandRoute({ method: 'delete', path: '/buckets/:bucketId', command: 'DELETE_DELINQUENCY_BUCKET', input: (req) => ({ delinquencyBucketId: bucketIdOf(req) }) })
];
