/**
 * Spring Boot actuator health endpoints, at the paths Fineract serves them, so existing probes keep
 * working (api-design §2 "Health"; platform-core §6):
 *
 *   GET /fineract-provider/actuator/health            {"status":"UP","groups":["liveness","readiness"]}
 *   GET /fineract-provider/actuator/health/liveness   {"status":"UP"}
 *   GET /fineract-provider/actuator/health/readiness  {"status":"UP"} or 503 {"status":"OUT_OF_SERVICE"}
 *
 * Bodies follow Spring Boot with probes enabled and details hidden: the store-by-store detail stays
 * on /health (internal). Health is DOWN (503) when the API cannot serve, which is when it is not ready.
 * [A] Spring sends `application/vnd.spring-boot.actuator.v3+json` when the client accepts any type; we
 * send `application/json`, which probes accept.
 */

import express, { type Router, type Request, type Response } from 'express';
import { checkReadiness } from '../../routes/health.js';
import log from '../../services/logger/index.js';

export interface ActuatorOptions {
  /** Whether the API can serve traffic (default: PostgreSQL, plus Mongo when enabled). */
  readiness?: () => Promise<{ ready: boolean }>;
}

export function createActuatorRouter(options: ActuatorOptions = {}): Router {
  const readiness = options.readiness ?? checkReadiness;
  const router = express.Router();

  async function ready(): Promise<boolean> {
    try {
      return (await readiness()).ready;
    } catch (err) {
      log.error('Readiness check failed', { err });
      return false;
    }
  }

  router.get('/health', async (_req: Request, res: Response) => {
    const up = await ready();
    res.status(up ? 200 : 503).json({ status: up ? 'UP' : 'DOWN', groups: ['liveness', 'readiness'] });
  });

  // The process is serving HTTP, so it is alive; dependencies belong to readiness, not liveness.
  router.get('/health/liveness', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'UP' });
  });

  router.get('/health/readiness', async (_req: Request, res: Response) => {
    const up = await ready();
    res.status(up ? 200 : 503).json({ status: up ? 'UP' : 'OUT_OF_SERVICE' });
  });

  return router;
}
