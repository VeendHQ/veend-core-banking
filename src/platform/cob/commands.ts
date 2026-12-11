/**
 * Close-of-business commands (05-modules/cob-jobs.md FR-COB-01, FR-COB-06, BR-COB-08). Through the command
 * bus, so each is logged in the command chain; the run's own work happens outside it (runner.ts).
 *
 * - START_COB (EXECUTE_COB): opens the run for a date and splits each target's items into partitions.
 *   The date must be closed already (on or before the COB date, the business date − 1), follow the last
 *   run by one day once runs exist (BR-COB-08: D only after D − 1 succeeded), and COB must not be paused.
 *   Starting a date that has a run answers that run. The run's postings name this command.
 * - RETRY_COB (EXECUTE_COB): reopens a FAILED run: its failed partitions run again, skipping the items
 *   already closed.
 * - PAUSE_COB / RESUME_COB (PAUSE_COB): stop and restart COB for the tenant; a run in progress finishes
 *   the partition each process holds, then waits.
 */

import { z } from 'zod';
import { addDays, readBusinessDates } from '../business-date/index.js';
import { commandRegistry, defineCommand } from '../commands/define.js';
import { DomainRuleError, EntityNotFoundError } from '../commands/errors.js';
import { withCapability } from '../tx/index.js';
import { cobRegistry } from './registry.js';
import { cobPaused, findRun, latestRun } from './runner.js';

const RESOURCE = 'cob';
/** Items per partition (FR-COB-02). */
export const COB_PARTITION_SIZE = 500;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date (yyyy-MM-dd)');
const actorOf = (p: { username?: string; actorType: string; actorId: string }) => p.username ?? `${p.actorType}:${p.actorId}`;

export const startCob = defineCommand({
  type: 'START_COB',
  permission: 'EXECUTE_COB',
  resource: RESOURCE,
  idempotency: 'optional',
  schema: z.object({ cobDate: isoDate }).strict(),
  async handle({ tx, payload: { cobDate }, commandId, audit, emit }) {
    const existing = await findRun(tx, cobDate);
    if (existing) return { result: { resourceId: existing.id, changes: { cobDate, status: existing.status } }, entity: 'cob_run', entityId: existing.id };
    if (await cobPaused(tx)) throw new DomainRuleError('error.msg.cob.paused', 'Close of business is paused for this tenant'); // [Extension]
    const { cob } = await readBusinessDates(tx);
    if (cobDate > cob) {
      throw new DomainRuleError('error.msg.cob.date.not.closed', `${cobDate} is after the COB date ${cob}: business on it is not over`, cobDate, cob); // [Extension]
    }
    const latest = await latestRun(tx);
    if (latest) {
      if (cobDate < latest.cobDate) {
        throw new DomainRuleError('error.msg.cob.date.already.closed', `COB has run for ${latest.cobDate}; it cannot go back to ${cobDate}`, cobDate, latest.cobDate); // [Extension]
      }
      if (latest.status !== 'SUCCEEDED' || addDays(latest.cobDate, 1) !== cobDate) {
        throw new DomainRuleError(
          'error.msg.cob.previous.date.not.closed', // [Extension]
          `COB for ${cobDate} needs COB for ${addDays(cobDate, -1)} to have succeeded first (the last run is ${latest.cobDate}, ${latest.status})`,
          cobDate,
          latest.cobDate,
          latest.status
        );
      }
    }

    const [created] = await tx.query<{ id: string }>("INSERT INTO cob_run (cob_date, status, command_id) VALUES ($1, 'RUNNING', $2) RETURNING id", [cobDate, commandId]);
    const runId = Number(created!.id);
    const stats: Record<string, number> = {};
    let total = 0;
    for (const target of cobRegistry.targets()) {
      if (cobRegistry.steps(target.name).length === 0) continue;
      const ids = await withCapability(target.capability, (t) => target.eligible(t, cobDate));
      stats[target.name] = ids.length;
      total += ids.length;
      for (let idx = 0; idx * COB_PARTITION_SIZE < ids.length; idx++) {
        const chunk = ids.slice(idx * COB_PARTITION_SIZE, (idx + 1) * COB_PARTITION_SIZE);
        await tx.execute('INSERT INTO cob_partition (run_id, target, idx, from_id, to_id, items) VALUES ($1, $2, $3, $4, $5, $6)', [
          runId,
          target.name,
          idx,
          chunk[0]!,
          chunk[chunk.length - 1]!,
          chunk.length
        ]);
      }
    }
    await tx.execute('UPDATE cob_run SET items_total = $2, stats = $3 WHERE id = $1', [runId, total, JSON.stringify({ items: stats })]);
    audit({ entity: 'cob_run', entityId: runId, after: { cobDate, items: stats } });
    emit({ type: 'cob.started', data: { cobDate, runId, items: stats } });
    return { result: { resourceId: runId, changes: { cobDate, status: 'RUNNING', items: total } }, entity: 'cob_run', entityId: runId };
  }
});

export const retryCob = defineCommand({
  type: 'RETRY_COB',
  permission: 'EXECUTE_COB',
  resource: RESOURCE,
  idempotency: 'optional',
  schema: z.object({ cobDate: isoDate }).strict(),
  async handle({ tx, payload: { cobDate }, audit }) {
    const current = await findRun(tx, cobDate);
    if (!current) throw new EntityNotFoundError('error.msg.cob.run.not.found', `No COB run for ${cobDate}`, cobDate); // [Extension]
    if (current.status !== 'FAILED') {
      throw new DomainRuleError('error.msg.cob.run.not.failed', `The COB run for ${cobDate} is ${current.status}; only a failed run is retried`, cobDate, current.status); // [Extension]
    }
    const reopened = await tx.execute("UPDATE cob_partition SET status = 'PENDING', claimed_by = NULL, claimed_at = NULL WHERE run_id = $1 AND status = 'FAILED'", [current.id]);
    await tx.execute("UPDATE cob_run SET status = 'RUNNING', finished_at = NULL WHERE id = $1", [current.id]);
    audit({ entity: 'cob_run', entityId: current.id, before: { status: 'FAILED' }, after: { status: 'RUNNING', partitionsReopened: reopened } });
    return { result: { resourceId: current.id, changes: { status: 'RUNNING', partitionsReopened: reopened } }, entity: 'cob_run', entityId: current.id };
  }
});

const control = (paused: boolean) =>
  defineCommand({
    type: paused ? 'PAUSE_COB' : 'RESUME_COB',
    permission: 'PAUSE_COB',
    resource: RESOURCE,
    idempotency: 'optional',
    schema: z.object({}).strict(),
    async handle({ tx, principal, audit, emit }) {
      const before = await cobPaused(tx);
      if (before !== paused) {
        await tx.execute('UPDATE cob_control SET paused = $1, changed_by = $2, changed_at = now() WHERE id = 1', [paused, actorOf(principal)]);
        audit({ entity: 'cob_control', before: { paused: before }, after: { paused } });
        emit({ type: paused ? 'cob.paused' : 'cob.resumed', data: {} });
      }
      return { result: { changes: before !== paused ? { paused } : {} }, entity: 'cob_control' };
    }
  });

export const pauseCob = control(true);
export const resumeCob = control(false);

export const COB_COMMANDS = [startCob, retryCob, pauseCob, resumeCob];

for (const command of COB_COMMANDS) if (!commandRegistry.has(command.type)) commandRegistry.register(command);
