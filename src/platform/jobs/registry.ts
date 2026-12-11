/**
 * Scheduler jobs, as Fineract's `/jobs` lists them (05-modules/cob-jobs.md §6, FR-COB-06).
 *
 * A job is something the platform runs on a schedule for each tenant, with a run history. Fineract keeps
 * jobs in its `job` table under Quartz; here a job is code: its id and names are fixed, its history is
 * read from the job's own records (Loan COB from `cob_run`), and it runs from the clock process. There is
 * no job table, so `PUT /jobs/{id}` (cron and active flag) is not served.
 *
 * `execute` runs inside the EXECUTEJOB_SCHEDULER command (commands.ts), in the command's transaction, so
 * a manual run is in the command log. It should only start work the clock carries on, never do a whole
 * run inside an API request.
 */

import type { CommandContext } from '../commands/define.js';
import type { TxHandle } from '../tx/index.js';

/** One run, as Fineract's JobDetailHistoryData. */
export interface JobRun {
  /** The run's sequence (Fineract's `version`). */
  version: number;
  startedAt: string;
  endedAt: string;
  status: 'success' | 'failed';
  /** `cron` when the scheduler started it, `application` when a user did (Fineract's trigger types). */
  triggerType: 'cron' | 'application';
  errorMessage?: string;
  errorLog?: string;
}

export interface JobHistoryPage {
  total: number;
  runs: JobRun[];
}

export interface SchedulerJob {
  /** Fineract's job id: stable across tenants and releases. */
  readonly id: number;
  /** Fineract's display name, e.g. `Loan COB`. */
  readonly displayName: string;
  /** Fineract's short name, e.g. `LA_COB`. */
  readonly shortName: string;
  /** When it runs, as a Quartz cron expression (descriptive: the clock process decides). */
  readonly cronExpression: string;
  currentlyRunning(tx: TxHandle): Promise<boolean>;
  /** Finished runs, newest first. */
  history(tx: TxHandle, page: { offset: number; limit: number }): Promise<JobHistoryPage>;
  /** Start a run now; the result's changes go into the command's result. */
  execute(ctx: CommandContext<unknown>): Promise<Record<string, unknown>>;
}

export class JobRegistry {
  private readonly jobs = new Map<number, SchedulerJob>();

  register(job: SchedulerJob): this {
    if (!Number.isInteger(job.id) || job.id <= 0) throw new Error(`Job id ${job.id} must be a positive integer`);
    if (this.jobs.has(job.id)) throw new Error(`Job ${job.id} is already registered`);
    this.jobs.set(job.id, job);
    return this;
  }

  get(id: number): SchedulerJob | undefined {
    return this.jobs.get(id);
  }

  list(): SchedulerJob[] {
    return [...this.jobs.values()].sort((a, b) => a.id - b.id);
  }
}

export const jobRegistry = new JobRegistry();
