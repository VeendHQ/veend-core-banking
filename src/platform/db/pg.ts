/**
 * PostgreSQL connection pools (ADR-002, G14).
 *
 * One primary pool per process, plus an optional read-replica pool for reports and long
 * reads. Pools are created lazily so importing this module never opens a connection.
 */

import pg from 'pg';
import config from '../../config/index.js';

const { Pool, types } = pg;

// Keep exact values as strings at the driver boundary; the repository layer converts them.
// NUMERIC (1700) is already a string in node-postgres. DATE (1082) is not: by default it becomes
// a JS Date at local midnight, which shifts business dates across time zones. Keep it as 'YYYY-MM-DD'.
types.setTypeParser(1082, (value: string) => value);

let primary: pg.Pool | null = null;
let replica: pg.Pool | null = null;

function makePool(connectionString: string, name: string): pg.Pool {
  const pool = new Pool({
    connectionString,
    max: config.database.poolMax,
    min: config.database.poolMin,
    idleTimeoutMillis: config.database.poolIdleMs,
    connectionTimeoutMillis: config.database.poolAcquireMs,
    application_name: `fineract-mod:${name}`
  });
  // An idle client error (e.g. the server restarted) must not crash the process.
  pool.on('error', () => undefined);
  return pool;
}

/** The primary pool. All writes and online reads go here. */
export function getPool(): pg.Pool {
  if (!primary) primary = makePool(config.database.url, 'primary');
  return primary;
}

/** The read-replica pool, or the primary when no replica is configured. */
export function getReplicaPool(): pg.Pool {
  if (!config.database.replicaUrl) return getPool();
  if (!replica) replica = makePool(config.database.replicaUrl, 'replica');
  return replica;
}

/** Cheap liveness probe for health checks. */
export async function pingDatabase(pool: pg.Pool = getPool()): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

/** Close every pool this module opened (graceful shutdown, tests). */
export async function closePools(): Promise<void> {
  const closing: Promise<void>[] = [];
  if (primary) closing.push(primary.end());
  if (replica) closing.push(replica.end());
  primary = null;
  replica = null;
  await Promise.all(closing);
}

/** Quote a SQL identifier. Callers still validate identifiers they build from input. */
export function quoteIdent(identifier: string): string {
  return '"' + identifier.replace(/"/g, '""') + '"';
}
