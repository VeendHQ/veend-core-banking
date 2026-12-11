/**
 * When close of business runs (05-modules/cob-jobs.md FR-COB-01, BR-COB-08; edge case "business date
 * advanced several days"): after the business date rolls, each tenant is caught up one COB date at a
 * time, from the day after its last run to its COB date (the business date − 1). A tenant that has never
 * run COB starts at its COB date.
 *
 * - A RUNNING run (a restart, or another process's) is worked on first; one that stays RUNNING because
 *   another process holds a partition is left to it.
 * - A FAILED run stops the tenant until it is retried (RETRY_COB); a paused tenant does nothing.
 * - The clock leader calls `kick` on every tick; a tenant already being caught up is not started twice,
 *   and the tick does not wait for COB.
 */

import log from '../../services/logger/index.js';
import { addDays, readBusinessDates } from '../business-date/index.js';
import { CommandBus, commandBus } from '../commands/bus.js';
import { DomainRuleError } from '../commands/errors.js';
import { withTenantTx } from '../tx/index.js';
import './commands.js';
import { cobPaused, cobPrincipal, CobRunner, latestRun, type CobRun } from './runner.js';

export interface CatchUpResult {
  tenant: string;
  runs: Pick<CobRun, 'cobDate' | 'status'>[];
  /** Why it stopped short of the COB date, if it did. */
  stopped?: 'PAUSED' | 'FAILED' | 'BUSY' | 'REFUSED';
}

export class CobScheduler {
  private readonly runner: CobRunner;
  private readonly bus: CommandBus;
  private readonly inFlight = new Map<string, Promise<CatchUpResult>>();
  private stopped = false;

  constructor(options: { runner?: CobRunner; bus?: CommandBus } = {}) {
    this.runner = options.runner ?? new CobRunner();
    this.bus = options.bus ?? commandBus;
  }

  /** Run COB for every date the tenant has not closed, in order, until done or stopped. */
  async catchUp(tenantKey: string): Promise<CatchUpResult> {
    const result: CatchUpResult = { tenant: tenantKey, runs: [] };
    for (;;) {
      if (this.stopped) return result;
      const state = await withTenantTx(tenantKey, async (tx) => ({ paused: await cobPaused(tx), dates: await readBusinessDates(tx), latest: await latestRun(tx) }));
      if (state.paused) return { ...result, stopped: 'PAUSED' };
      let current = state.latest;
      if (current?.status === 'RUNNING') {
        current = await this.runner.process(tenantKey, current.cobDate);
        result.runs.push({ cobDate: current.cobDate, status: current.status });
        if (current.status === 'RUNNING') return { ...result, stopped: 'BUSY' };
      }
      if (current?.status === 'FAILED') return { ...result, stopped: 'FAILED' };
      const next = current ? addDays(current.cobDate, 1) : state.dates.cob;
      if (next > state.dates.cob) return result;
      try {
        await this.bus.execute('START_COB', { cobDate: next }, { principal: cobPrincipal(tenantKey), idempotencyKey: `cob-start-${next}` });
      } catch (err) {
        // Paused, or a run started elsewhere, between the read above and the command: try again next tick.
        if (!(err instanceof DomainRuleError)) throw err;
        log.warn('COB could not start', { tenant: tenantKey, cobDate: next, code: err.code });
        return { ...result, stopped: 'REFUSED' };
      }
    }
  }

  /** Start catching up each tenant not already in progress; does not wait. */
  kick(tenants: readonly string[]): void {
    if (this.stopped) return;
    for (const tenant of tenants) {
      if (this.inFlight.has(tenant)) continue;
      const work = this.catchUp(tenant)
        .catch((err: unknown) => {
          log.error('COB catch-up failed; will retry on the next tick', { tenant, err });
          return { tenant, runs: [] } as CatchUpResult;
        })
        .finally(() => this.inFlight.delete(tenant));
      this.inFlight.set(tenant, work);
    }
  }

  /** Wait for the catch-ups in progress (shutdown). */
  /** Shutdown: no new catch-ups; runs in progress hand their partitions back after the current item. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.runner.stop();
    await this.idle();
  }

  async idle(): Promise<void> {
    await Promise.all(this.inFlight.values());
  }
}
