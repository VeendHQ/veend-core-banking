/**
 * Fineract's `/jobs` (05-modules/cob-jobs.md §6, FR-COB-06): the scheduler jobs the platform runs for the
 * caller's tenant, their run history, and a manual run. The jobs are code (src/platform/jobs); today the
 * list is Loan COB (job 1). Later periodic jobs register there and appear here.
 *
 *   GET  /jobs                              [JobDetailData]                     READ_SCHEDULER
 *   GET  /jobs/{jobId}                      JobDetailData                       READ_SCHEDULER
 *   GET  /jobs/{jobId}/runhistory           { totalFilteredRecords, pageItems }  READ_SCHEDULER; offset, limit
 *   POST /jobs/{jobId}?command=executeJob   202, no body                        EXECUTEJOB_SCHEDULER
 *
 * - An unknown job answers Fineract's 404 `error.msg.sheduler.job.id.invalid` (sic).
 * - executeJob runs the EXECUTEJOB_SCHEDULER command (logged, idempotent with `Idempotency-Key`); a
 *   tenant that has it under maker-checker gets the held command's result instead of 202.
 * - Not served: `PUT /jobs/{jobId}` (cron and active flag; jobs are fixed in code) and Fineract's
 *   `/scheduler` start/stop: pause COB with `POST /cobruns?command=pause`.
 * - [A version] Date-times are ISO-8601 UTC; Fineract's Gson renders java.util.Date in its own format.
 * - [A version] Fineract's runhistory pages default to 200 rows; `limit` here is 1 to 1000.
 */

import type { Request } from 'express';
import '../../platform/cob/index.js';
import { commandBus } from '../../platform/commands/bus.js';
import { addDays, instantIn, todayIn } from '../../platform/business-date/index.js';
import { jobNotFound, jobRegistry, type JobRun, type SchedulerJob } from '../../platform/jobs/index.js';
import { withTenantTx, type TxHandle } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { sendCommandOutcome } from './commands.js';
import { IDEMPOTENCY_KEY_HEADER } from './error-handler.js';
import { parameterErrorWithValue, unAuthenticated, validationErrors } from './errors.js';
import { badCommand, idParam, queryText, tenantKeyOf } from './inputs.js';

const RESOURCE = 'schedulerjob';
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

function runData(run: JobRun) {
  return {
    version: run.version,
    jobRunStartTime: run.startedAt,
    jobRunEndTime: run.endedAt,
    status: run.status,
    ...(run.errorMessage !== undefined ? { jobRunErrorMessage: run.errorMessage } : {}),
    triggerType: run.triggerType,
    ...(run.errorLog !== undefined ? { jobRunErrorLog: run.errorLog } : {})
  };
}

/** The next local midnight in the tenant's timezone: when the business date rolls and COB follows. */
function nextMidnight(timeZone: string, now = new Date()): string | undefined {
  return instantIn(timeZone, addDays(todayIn(timeZone, now), 1))?.toISOString();
}

async function jobData(tx: TxHandle, job: SchedulerJob, timeZone: string) {
  const [last] = (await job.history(tx, { offset: 0, limit: 1 })).runs;
  const next = nextMidnight(timeZone);
  return {
    jobId: job.id,
    displayName: job.displayName,
    shortName: job.shortName,
    ...(next !== undefined ? { nextRunTime: next } : {}),
    cronExpression: job.cronExpression,
    active: true,
    currentlyRunning: await job.currentlyRunning(tx),
    ...(last ? { lastRunHistory: runData(last) } : {})
  };
}

function jobFor(req: Request): SchedulerJob {
  const id = idParam(req, 'jobId', (raw) => jobNotFound(raw));
  const job = jobRegistry.get(id);
  if (!job) throw jobNotFound(id);
  return job;
}

function paging(req: Request, name: 'offset' | 'limit', fallback: number): number {
  const raw = queryText(req, name);
  if (raw === undefined) return fallback;
  const ok = /^\d{1,9}$/.test(raw) && (name === 'offset' || (Number(raw) >= 1 && Number(raw) <= MAX_LIMIT));
  if (!ok) {
    throw validationErrors([
      parameterErrorWithValue(
        `validation.msg.${RESOURCE}.${name}.invalid`,
        name === 'offset' ? 'The parameter `offset` must be zero or more.' : `The parameter \`limit\` must be between 1 and ${MAX_LIMIT}.`,
        name,
        raw
      )
    ]);
  }
  return Number(raw);
}

const timeZoneOf = (req: Request): string => req.tenant?.timezone ?? 'UTC';

export const JOB_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_SCHEDULER' },
    handler: async (req, res) => {
      const data = await withTenantTx(tenantKeyOf(req), async (tx) => {
        const out = [];
        for (const job of jobRegistry.list()) out.push(await jobData(tx, job, timeZoneOf(req)));
        return out;
      });
      res.json(data);
    }
  },
  {
    method: 'get',
    path: '/:jobId',
    access: { permission: 'READ_SCHEDULER' },
    handler: async (req, res) => {
      const job = jobFor(req);
      res.json(await withTenantTx(tenantKeyOf(req), (tx) => jobData(tx, job, timeZoneOf(req))));
    }
  },
  {
    method: 'get',
    path: '/:jobId/runhistory',
    access: { permission: 'READ_SCHEDULER' },
    handler: async (req, res) => {
      const job = jobFor(req);
      const page = { offset: paging(req, 'offset', 0), limit: paging(req, 'limit', DEFAULT_LIMIT) };
      const history = await withTenantTx(tenantKeyOf(req), (tx) => job.history(tx, page));
      res.json({ totalFilteredRecords: history.total, pageItems: history.runs.map(runData) });
    }
  },
  {
    method: 'post',
    path: '/:jobId',
    access: { permission: 'EXECUTEJOB_SCHEDULER' },
    handler: async (req, res) => {
      if (!req.principal) throw unAuthenticated();
      const command = queryText(req, 'command');
      if (command !== 'executeJob') throw badCommand(RESOURCE, req.query.command, ['executeJob']);
      const job = jobFor(req);
      const outcome = await commandBus.execute('EXECUTEJOB_SCHEDULER', { jobId: job.id }, { principal: req.principal, idempotencyKey: req.get(IDEMPOTENCY_KEY_HEADER) });
      if (outcome.pending) {
        sendCommandOutcome(res, outcome);
        return;
      }
      res.status(202).end();
    }
  }
];
