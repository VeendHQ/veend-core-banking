/**
 * `/cobruns` [Extension] (cob-jobs §6, FR-COB-01..03): the close-of-business runs of the caller's tenant.
 * Fineract has no such resource: its Loan COB is watched through Spring Batch tables and `/jobs`.
 *
 *   GET  /cobruns?fromDate=&toDate=&dateFormat=&locale=   { paused, totalFilteredRecords, pageItems: [run] }, newest first
 *   GET  /cobruns/{runId | yyyy-MM-dd}                    one run with its partitions and failed items
 *   POST /cobruns?command=pause|resume                    PAUSE_COB / RESUME_COB (permission PAUSE_COB)
 *   POST /cobruns/{runId | yyyy-MM-dd}?command=retry      RETRY_COB on a FAILED run (permission EXECUTE_COB)
 *
 * Runs are started by the clock process (the scheduler catches each tenant up to its COB date), never
 * from the API. The list returns at most 400 runs (a year and a month); filter by date for older ones.
 */

import type { Request } from 'express';
import '../../platform/cob/commands.js';
import { cobPaused, findRun, listRuns, runFailures, runPartitions, type CobRun, type CobRunStatus } from '../../platform/cob/runner.js';
import { withTenantTx, type TxHandle } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { commandDispatchRoute } from './commands.js';
import { notFound } from './errors.js';
import { queryDate, tenantKeyOf } from './inputs.js';
import { fineractDate, type FineractDate } from './serializers.js';

interface EnumOption {
  id: number;
  code: string;
  value: string;
}

const STATUS: Record<CobRunStatus, EnumOption> = {
  RUNNING: { id: 100, code: 'cobRunStatus.running', value: 'Running' },
  SUCCEEDED: { id: 200, code: 'cobRunStatus.succeeded', value: 'Succeeded' },
  FAILED: { id: 300, code: 'cobRunStatus.failed', value: 'Failed' }
};

export interface CobRunData {
  id: number;
  cobDate: FineractDate;
  status: EnumOption;
  commandId: number;
  startedAt: string;
  finishedAt?: string;
  itemsTotal: number;
  itemsDone: number;
  itemsFailed: number;
  stats: Record<string, unknown>;
}

export function cobRunData(run: CobRun): CobRunData {
  return {
    id: run.id,
    cobDate: fineractDate(run.cobDate)!,
    status: STATUS[run.status],
    commandId: run.commandId,
    startedAt: run.startedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    itemsTotal: run.itemsTotal,
    itemsDone: run.itemsDone,
    itemsFailed: run.itemsFailed,
    stats: run.stats
  };
}

const runNotFound = (raw: string) => notFound('error.msg.cobrun.id.invalid', `COB run with identifier ${raw} does not exist`, raw);

/** `{runId}` or the run's COB date as yyyy-MM-dd. */
async function runFor(tx: TxHandle, raw: string): Promise<CobRun> {
  let run: CobRun | undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    run = await findRun(tx, raw);
  } else if (/^\d{1,15}$/.test(raw)) {
    const [row] = await tx.query<{ cob_date: string }>("SELECT to_char(cob_date, 'YYYY-MM-DD') AS cob_date FROM cob_run WHERE id = $1", [raw]);
    run = row ? await findRun(tx, row.cob_date) : undefined;
  }
  if (!run) throw runNotFound(raw);
  return run;
}

async function retryInput(req: Request): Promise<unknown> {
  const raw = String(req.params.runId);
  const run = await withTenantTx(tenantKeyOf(req), (tx) => runFor(tx, raw));
  return { cobDate: run.cobDate };
}

export const COB_RUN_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_COB' },
    handler: async (req, res) => {
      const range = { from: queryDate(req, 'fromDate'), to: queryDate(req, 'toDate') };
      const { paused, runs } = await withTenantTx(tenantKeyOf(req), async (tx) => ({
        paused: await cobPaused(tx),
        runs: await listRuns(tx, range)
      }));
      res.json({ paused, totalFilteredRecords: runs.length, pageItems: runs.map(cobRunData) });
    }
  },
  commandDispatchRoute({
    method: 'post',
    path: '/',
    resource: 'cobrun',
    verbs: {
      pause: { command: 'PAUSE_COB', input: () => ({}) },
      resume: { command: 'RESUME_COB', input: () => ({}) }
    }
  }),
  {
    method: 'get',
    path: '/:runId',
    access: { permission: 'READ_COB' },
    handler: async (req, res) => {
      const data = await withTenantTx(tenantKeyOf(req), async (tx) => {
        const run = await runFor(tx, String(req.params.runId));
        return { ...cobRunData(run), partitions: await runPartitions(tx, run.id), failures: await runFailures(tx, run.id) };
      });
      res.json(data);
    }
  },
  commandDispatchRoute({
    method: 'post',
    path: '/:runId',
    resource: 'cobrun',
    verbs: { retry: { command: 'RETRY_COB', input: retryInput } }
  })
];
