/**
 * Loan COB as a scheduler job (cob-jobs §6: "the COB job (`Loan COB`) and periodic jobs are listed" in
 * `/jobs`). Fineract 1.9's job is `LOAN_COB` ("Loan COB", short name LA_COB) [A version: id 1 here;
 * Fineract numbers its jobs by insertion order].
 *
 * - History: one run per finished COB run, newest first; `version` is the run's id. A RUNNING run is not
 *   history yet; it shows as `currentlyRunning`. A run the clock started is `cron`; one a user started
 *   through executeJob is `application`.
 * - executeJob: start the next COB date that is due (the day after the last run, or the COB date when
 *   none ran), as START_COB does, in the caller's command. The clock leader picks the run up on its next
 *   tick (at most a minute) and catches up any further dates. Nothing is due: no change. A run in
 *   progress: no change. A failed run must be retried first (`POST /cobruns/{date}?command=retry`).
 *   A paused tenant: START_COB's refusal.
 */

import { addDays, readBusinessDates } from '../business-date/index.js';
import { DomainRuleError } from '../commands/errors.js';
import { jobRegistry, type JobRun, type SchedulerJob } from '../jobs/registry.js';
import { startCob } from './commands.js';
import { COB_ACTOR_ID, latestRun } from './runner.js';

export const LOAN_COB_JOB_ID = 1;

interface HistoryRow {
  id: string;
  started_at: Date;
  finished_at: Date;
  status: 'SUCCEEDED' | 'FAILED';
  items_failed: number;
  cob_date: string;
  actor_id: string | null;
  total: string;
}

export const loanCobJob: SchedulerJob = {
  id: LOAN_COB_JOB_ID,
  displayName: 'Loan COB',
  shortName: 'LA_COB',
  // After each tenant's business date rolls at its local midnight (the clock checks every minute).
  cronExpression: '0 0 0 1/1 * ? *',
  async currentlyRunning(tx) {
    return (await latestRun(tx))?.status === 'RUNNING';
  },
  async history(tx, { offset, limit }) {
    const rows = await tx.query<HistoryRow>(
      `SELECT r.id, r.started_at, r.finished_at, r.status, r.items_failed, to_char(r.cob_date, 'YYYY-MM-DD') AS cob_date,
              c.actor_id, count(*) OVER () AS total
         FROM cob_run r LEFT JOIN command_log c ON c.id = r.command_id
        WHERE r.status <> 'RUNNING'
        ORDER BY r.id DESC
        OFFSET $1 LIMIT $2`,
      [offset, limit]
    );
    const total = rows.length > 0 ? Number(rows[0]!.total) : Number((await tx.query<{ n: string }>("SELECT count(*) AS n FROM cob_run WHERE status <> 'RUNNING'"))[0]!.n);
    const runs = rows.map(
      (r): JobRun => ({
        version: Number(r.id),
        startedAt: r.started_at.toISOString(),
        endedAt: r.finished_at.toISOString(),
        status: r.status === 'SUCCEEDED' ? 'success' : 'failed',
        triggerType: r.actor_id === null || r.actor_id === COB_ACTOR_ID ? 'cron' : 'application',
        ...(r.status === 'FAILED'
          ? { errorMessage: `COB for ${r.cob_date} failed for ${r.items_failed} item(s); see GET /cobruns/${r.cob_date}` }
          : {})
      })
    );
    return { total, runs };
  },
  async execute(ctx) {
    const { tx } = ctx;
    const latest = await latestRun(tx);
    if (latest?.status === 'RUNNING') return { cobDate: latest.cobDate, status: 'RUNNING' };
    if (latest?.status === 'FAILED') {
      throw new DomainRuleError(
        'error.msg.cob.run.failed', // [Extension]
        `The COB run for ${latest.cobDate} failed; retry it with POST /cobruns/${latest.cobDate}?command=retry`,
        latest.cobDate
      );
    }
    const { cob } = await readBusinessDates(tx);
    const next = latest ? addDays(latest.cobDate, 1) : cob;
    if (next > cob) return {};
    const out = await startCob.handle({ ...ctx, payload: { cobDate: next } });
    return { ...(out.result.changes ?? {}), runId: out.result.resourceId };
  }
};

if (!jobRegistry.get(LOAN_COB_JOB_ID)) jobRegistry.register(loanCobJob);
