/**
 * EXECUTEJOB_SCHEDULER: Fineract's `POST /jobs/{jobId}?command=executeJob` (cob-jobs §6). Fineract checks
 * the permission and answers 202 at once; the run itself goes on in the background. Here the job's
 * `execute` starts the run in this command's transaction (so it is logged as the caller's), and the clock
 * process carries it on.
 */

import { z } from 'zod';
import { commandRegistry, defineCommand } from '../commands/define.js';
import { EntityNotFoundError } from '../commands/errors.js';
import { jobRegistry } from './registry.js';

export const jobNotFound = (jobId: number | string) =>
  new EntityNotFoundError('error.msg.sheduler.job.id.invalid', `Job with identifier ${jobId} does not exist`, jobId);

export const executeJob = defineCommand({
  type: 'EXECUTEJOB_SCHEDULER',
  permission: 'EXECUTEJOB_SCHEDULER',
  resource: 'schedulerjob',
  idempotency: 'optional',
  schema: z.object({ jobId: z.number().int().positive() }).strict(),
  async handle(ctx) {
    const job = jobRegistry.get(ctx.payload.jobId);
    if (!job) throw jobNotFound(ctx.payload.jobId);
    const changes = await job.execute(ctx);
    ctx.audit({ entity: 'scheduler_job', entityId: job.id, after: { executed: job.displayName, ...changes } });
    return { result: { resourceId: job.id, changes }, entity: 'scheduler_job', entityId: job.id };
  }
});

if (!commandRegistry.has(executeJob.type)) commandRegistry.register(executeJob);
