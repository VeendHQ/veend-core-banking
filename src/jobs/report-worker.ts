/**
 * report-worker (bank profile; ADR-011 decision 6, modular strategy §3.7; S12 skeleton).
 *
 * Runs long reports and regulatory returns on the read replica, so they never compete with commands on
 * the primary. The skeleton binds to the replica and keeps the process alive; P5 (reporting) and P7-G
 * (regulatory returns) add the report jobs.
 *
 * - DATABASE_REPLICA_URL is required in production. Elsewhere it falls back to the primary, with a warning.
 * - Every connection is read-only (`default_transaction_read_only`), so a report cannot write even when
 *   it runs on the primary.
 */

import config from '../config/index.js';
import { closePools, getReplicaPool } from '../platform/db/pg.js';
import log from '../services/logger/index.js';

const HEARTBEAT_MS = 60_000;

export async function startReportWorker(): Promise<void> {
  if (!config.database.replicaUrl) {
    if (config.env === 'production') throw new Error('report-worker needs DATABASE_REPLICA_URL in production');
    log.warn('DATABASE_REPLICA_URL is not set: report-worker reads the primary (read-only sessions)');
  }
  const pool = getReplicaPool();
  pool.on('connect', (client) => {
    client.query('SET default_transaction_read_only = on').catch(() => undefined);
  });
  const { rows } = await pool.query<{ replica: boolean }>('SELECT pg_is_in_recovery() AS replica');
  log.info('report-worker ready', { onReplica: rows[0]?.replica === true });

  // Nothing else holds the event loop until report jobs exist; check the replica meanwhile.
  const heartbeat = setInterval(() => {
    pool.query('SELECT 1').catch((err: unknown) => log.error('report-worker: replica not reachable', { err }));
  }, HEARTBEAT_MS);

  const stop = (signal: string) => {
    log.info(`report-worker stopping (${signal})`);
    clearInterval(heartbeat);
    closePools().finally(() => process.exit(0));
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
}
