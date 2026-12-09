/**
 * channel-api (bank profile; ADR-011 decision 6, modular strategy §3.7; S12 skeleton).
 *
 * A separate process for 24×7 inbound rails (NIP credits, card authorisations), with its own port, pool
 * and SLO. Its rule (BR-COB-09 as amended by the review): an inbound credit is never refused because COB
 * holds the account. The credit is written to the kernel's `pending_credit` queue
 * (db/migrations/capability/kernel/0001_pending_credit.sql) with its value date, and the COB partition
 * applies it when it releases the lock.
 *
 * The skeleton serves health only. P6-C mounts the rail adapters under `/internal/<rail>` behind mTLS
 * and IP allow-lists (devops hand-off G6-A..C). It needs PostgreSQL and nothing else: it imports no
 * framework module that opens Redis or Mongo.
 */

import express, { type Express, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { Server } from 'node:http';
import config from '../../config/index.js';
import { closePools, pingDatabase } from '../../platform/db/pg.js';
import log from '../../services/logger/index.js';

export interface ChannelAppOptions {
  /** Whether the process can take traffic (default: PostgreSQL answers). */
  readiness?: () => Promise<boolean>;
}

/** Largest inbound message. Rail messages are small; refuse anything else early. */
export const CHANNEL_MAX_BODY = '256kb';

export function createChannelApp(options: ChannelAppOptions = {}): Express {
  const readiness = options.readiness ?? (() => pingDatabase());
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());

  app.get('/health/live', (_req: Request, res: Response) => {
    res.status(200).json({ alive: true, process: 'channel-api' });
  });
  app.get('/health/ready', async (_req: Request, res: Response) => {
    const ready = await readiness().catch(() => false);
    res.status(ready ? 200 : 503).json({ ready, process: 'channel-api' });
  });

  app.use(express.json({ limit: CHANNEL_MAX_BODY }));
  // P6-C: app.use('/internal/nip', nipInbound()) and the card-authorisation adapter, writing pending_credit.

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ status: 404, error: 'Not Found' });
  });
  return app;
}

export async function startChannelApi(): Promise<Server> {
  if (!(await pingDatabase())) throw new Error('channel-api: PostgreSQL is not reachable');
  const app = createChannelApp();
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(config.channelApiPort, () => resolve(s));
  });
  log.info(`channel-api listening on port ${config.channelApiPort}`);

  const stop = (signal: string) => {
    log.info(`channel-api stopping (${signal})`);
    server.close(() => {
      closePools().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  return server;
}
