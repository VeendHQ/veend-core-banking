/**
 * Database Initialization Service
 * 
 * Ensures all database connections are established before the application starts
 */

import type { Connection } from 'mongoose';
import log from '../logger/index.js';
import mongo from './mongo.js';
import logMongo from './logMongo.js';
import redis from './redis.js';
import { getPool } from '../../platform/db/pg.js';
import config from '../../config/index.js';
import { retryWithBackoff } from './retry.js';

export interface DatabaseConnectionStatus {
  postgres: boolean;
  mongo: boolean;
  logMongo: boolean;
  redis: boolean;
}

/** Set once PostgreSQL has answered; health checks that need a live probe use pingDatabase(). */
let postgresReady = false;

/**
 * Wait for MongoDB connection to be ready
 */
function waitForMongoConnection(connection: Connection, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timeout waiting for ${name} MongoDB connection`));
    }, 30000); // 30 second timeout

    if (connection.readyState === 1) {
      // Already connected
      clearTimeout(timeout);
      resolve();
      return;
    }

    connection.once('open', () => {
      clearTimeout(timeout);
      log.info(`${name} MongoDB connection established`);
      resolve();
    });

    connection.once('error', (err: Error) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

/**
 * Wait for Redis connection to be ready
 */
async function waitForRedisConnection(): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('Timeout waiting for Redis connection'));
    }, 30000); // 30 second timeout

    if (redis.isReady) {
      clearTimeout(timeout);
      resolve();
      return;
    }

    redis.once('ready', () => {
      clearTimeout(timeout);
      log.info('Redis connection established');
      resolve();
    });

    redis.once('error', (err: Error) => {
      clearTimeout(timeout);
      reject(err);
    });

    // If not already connecting, start connection
    if (!redis.isOpen && !redis.isReady) {
      redis.connect().catch((err: Error) => {
        clearTimeout(timeout);
        reject(err);
      });
    }
  });
}

/**
 * Wait for PostgreSQL to accept queries (ADR-002: the only store Fineract-Mod needs).
 */
async function waitForPostgres(): Promise<void> {
  const pool = getPool();
  await pool.query('SELECT 1');
  postgresReady = true;
  log.info('PostgreSQL connection established');
}

/**
 * Initialize all database connections.
 * PostgreSQL is required. Mongo is awaited only when MONGO_ENABLED (G13). Redis is required in production.
 */
export async function initializeDatabases(): Promise<DatabaseConnectionStatus> {
  log.info('Initializing database connections...');

  const status: DatabaseConnectionStatus = {
    postgres: false,
    mongo: false,
    logMongo: false,
    redis: false
  };
  const backoff = { maxRetries: 5, initialDelay: 2000, maxDelay: 30000 };

  const critical: Promise<void>[] = [
    retryWithBackoff(() => waitForPostgres(), backoff).then(() => {
      status.postgres = true;
    })
  ];

  if (config.mongoEnabled) {
    critical.push(
      retryWithBackoff(() => waitForMongoConnection(mongo, 'Main'), backoff).then(() => {
        status.mongo = true;
      }),
      retryWithBackoff(() => waitForMongoConnection(logMongo, 'Log'), backoff).then(() => {
        status.logMongo = true;
      })
    );
  } else {
    log.info('Mongo disabled (MONGO_ENABLED=false); legacy Trash, request-log and clock models are unavailable');
  }

  const redisReady = retryWithBackoff(() => waitForRedisConnection(), backoff).then(() => {
    status.redis = true;
  });

  await Promise.all(critical);

  if (config.env === 'production') {
    await redisReady.catch((err: unknown) => {
      log.error('Failed to initialize Redis after retries:', err);
      throw new Error('Redis connection required in production');
    });
  } else {
    redisReady.catch(() => {
      log.warn('Redis connection failed, continuing without Redis (some features may not work)');
    });
  }

  log.info('Database initialization complete', status);
  return status;
}

/**
 * Check if all required databases are connected
 */
export function checkDatabaseHealth(): DatabaseConnectionStatus {
  return {
    postgres: postgresReady,
    mongo: mongo.readyState === 1,
    logMongo: logMongo.readyState === 1,
    redis: redis.isReady || false
  };
}

export default initializeDatabases;
