/**
 * The image's one entry point (operations.md "Images", ADR-011 decision 6; S12):
 *
 *   node dist/main.js api | worker | clock | channel-api | report-worker
 *
 * The process type comes from the first argument, else PROCESS_TYPE, else `api`. It must be one the
 * deployment profile runs (DEPLOYMENT_PROFILE, src/config/profiles.ts): `channel-api` and
 * `report-worker` start only under `bank`. Anything else exits with status 1 before connecting to
 * anything. So does compiled code started without NODE_ENV (./config/boot.ts). Every log entry carries
 * the process type and the profile.
 */

import { activeProfile, assertProcessAllowed, type ProcessType } from './config/profiles.js';
import { assertNodeEnvExplicit } from './config/boot.js';
import log, { setLogContext } from './services/logger/index.js';

const ENTRIES: Record<ProcessType, () => Promise<unknown>> = {
  api: () => import('./app.js'),
  worker: () => import('./services/queue/workers.js'),
  clock: () => import('./services/queue/clock.js'),
  'channel-api': () => import('./api/channel/server.js').then((m) => m.startChannelApi()),
  'report-worker': () => import('./jobs/report-worker.js').then((m) => m.startReportWorker())
};

async function main(): Promise<void> {
  const requested = process.argv[2] ?? process.env.PROCESS_TYPE ?? 'api';
  const profile = activeProfile();
  let type: ProcessType;
  try {
    assertNodeEnvExplicit();
    type = assertProcessAllowed(requested, profile);
  } catch (err) {
    log.error((err as Error).message, { process: requested, profile: profile.name });
    process.exitCode = 1;
    return;
  }
  process.env.PROCESS_TYPE = type;
  setLogContext({ process: type, profile: profile.name });
  log.info(`Starting ${type}`, { capabilities: profile.capabilities });
  await ENTRIES[type]();
}

main().catch((err: unknown) => {
  log.error('Process failed to start', { err });
  process.exit(1);
});
