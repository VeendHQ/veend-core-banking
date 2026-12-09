/**
 * Health Check Route
 * 
 * Provides health status of the application including database connections
 */

import express, { Router } from 'express';
import { checkDatabaseHealth } from '../services/database/init.js';
import { getQueue } from '../services/queue/bull.js';
import { ExpressRequest, ExpressResponse } from '../types/express.js';
import log from '../services/logger/index.js';
import config from '../config/index.js';
import { pingDatabase } from '../platform/db/pg.js';

/** PostgreSQL is always critical; Mongo only when enabled (G13). */
function criticalStores(db: ReturnType<typeof checkDatabaseHealth>, postgres: boolean): Record<string, boolean> {
  return config.mongoEnabled ? { postgres, mongo: db.mongo, logMongo: db.logMongo } : { postgres };
}

/**
 * Whether the stores the API needs are reachable. Shared by GET /health/ready and the Fineract
 * actuator readiness probe (src/api/fineract/actuator.ts).
 */
export async function checkReadiness(): Promise<{ ready: boolean; stores: Record<string, boolean> }> {
  const stores = criticalStores(checkDatabaseHealth(), await pingDatabase());
  return { ready: Object.values(stores).every(Boolean), stores };
}

const router: Router = express.Router();

/**
 * Health check endpoint
 * GET /health
 * 
 * Returns:
 * - status: 'healthy' | 'degraded' | 'unhealthy'
 * - databases: Connection status for each database
 * - queues: Queue status
 * - timestamp: Current server time
 */
router.get('/', async (_req: ExpressRequest, res: ExpressResponse) => {
  try {
    const dbHealth = checkDatabaseHealth();
    const postgres = await pingDatabase();
    const queueHealth: Record<string, boolean> = {};
    
    // Check queue health
    const queueNames = ['logRequest', 'logResponse', 'saveToTrash', 'sendWebhook', 'sendHTTPRequest'];
    for (const queueName of queueNames) {
      try {
        // Check if queue is accessible (Bull queues are always "connected" once created)
        getQueue(queueName);
        queueHealth[queueName] = true;
      } catch {
        queueHealth[queueName] = false;
      }
    }

    // Determine overall health status
    const criticalDbs = Object.values(criticalStores(dbHealth, postgres));
    const allCriticalHealthy = criticalDbs.every(status => status === true);
    const someDbsHealthy = criticalDbs.some(status => status === true);

    let status: 'healthy' | 'degraded' | 'unhealthy';
    if (allCriticalHealthy) {
      status = 'healthy';
    } else if (someDbsHealthy) {
      status = 'degraded';
    } else {
      status = 'unhealthy';
    }

    const healthResponse = {
      status,
      databases: {
        postgres: {
          connected: postgres,
          name: 'PostgreSQL'
        },
        mongo: {
          connected: dbHealth.mongo,
          name: 'Main MongoDB'
        },
        logMongo: {
          connected: dbHealth.logMongo,
          name: 'Log MongoDB'
        },
        redis: {
          connected: dbHealth.redis,
          name: 'Redis'
        }
      },
      queues: queueHealth,
      timestamp: new Date().toISOString(),
      uptime: process.uptime()
    };

    // Return appropriate HTTP status code
    const httpStatus = status === 'healthy' ? 200 : status === 'degraded' ? 200 : 503;
    res.status(httpStatus).json(healthResponse);
  } catch (err: unknown) {
    log.error('Health check error:', err);
    res.status(503).json({
      status: 'unhealthy',
      error: 'Health check failed',
      timestamp: new Date().toISOString()
    });
  }
});

/**
 * Readiness probe endpoint
 * GET /health/ready
 * 
 * Returns 200 if the application is ready to accept traffic
 * Returns 503 if the application is not ready
 */
router.get('/ready', async (_req: ExpressRequest, res: ExpressResponse) => {
  try {
    // Application is ready if critical databases are connected
    const { ready: isReady, stores: critical } = await checkReadiness();
    
    if (isReady) {
      res.status(200).json({
        ready: true,
        timestamp: new Date().toISOString()
      });
    } else {
      res.status(503).json({
        ready: false,
        reason: 'Critical databases not connected',
        databases: critical,
        timestamp: new Date().toISOString()
      });
    }
  } catch (err: unknown) {
    log.error('Readiness check error:', err);
    res.status(503).json({
      ready: false,
      error: 'Readiness check failed',
      timestamp: new Date().toISOString()
    });
  }
});

/**
 * Liveness probe endpoint
 * GET /health/live
 * 
 * Returns 200 if the application is alive
 * This is a simple check that the process is running
 */
router.get('/live', (_req: ExpressRequest, res: ExpressResponse) => {
  res.status(200).json({
    alive: true,
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

export default router;
