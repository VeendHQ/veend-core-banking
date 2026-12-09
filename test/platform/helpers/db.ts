/**
 * PostgreSQL helpers for platform tests.
 *
 * Tests run against DATABASE_URL (from .env.test or TEST_DATABASE_URL). Locally that is Postgres.app;
 * in CI a PostgreSQL 16 service container. The helpers only ever touch a database whose name contains
 * "test", so a misconfigured URL cannot wipe a real database.
 */

import pg from 'pg';
import config from '../../../src/config/index.js';

export function testDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set for tests');
  const name = new URL(url).pathname.slice(1);
  if (!/test/.test(name)) {
    throw new Error(`Refusing to run destructive test helpers against database "${name}" (name must contain "test")`);
  }
  return url;
}

/** Create the test database if it does not exist yet. */
export async function ensureTestDatabase(): Promise<void> {
  const url = new URL(testDatabaseUrl());
  const name = url.pathname.slice(1);
  url.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!rowCount) await admin.query(`CREATE DATABASE "${name.replace(/"/g, '""')}"`);
  } finally {
    await admin.end();
  }
}

/** Drop the platform schema and every tenant schema, and the test tenant roles, leaving an empty database. */
export async function dropAppSchemas(pool: pg.Pool): Promise<void> {
  testDatabaseUrl();
  const { rows } = await pool.query<{ schema_name: string }>(
    "SELECT schema_name FROM information_schema.schemata WHERE schema_name = 'platform' OR schema_name LIKE 't\\_%'"
  );
  for (const { schema_name } of rows) {
    await pool.query(`DROP SCHEMA "${schema_name.replace(/"/g, '""')}" CASCADE`);
  }
  await dropTenantRoles(pool);
}

/**
 * Drop the tenant roles of this deployment prefix. Roles are cluster-wide, so this only runs when the
 * prefix names a test deployment (.env.test sets DB_ROLE_PREFIX=fmtest_).
 */
export async function dropTenantRoles(pool: pg.Pool): Promise<void> {
  const prefix = config.database.rolePrefix;
  if (!/test/.test(prefix)) return;
  const { rows } = await pool.query<{ rolname: string }>(
    "SELECT rolname FROM pg_roles WHERE starts_with(rolname, $1 || 't_')",
    [prefix]
  );
  for (const { rolname } of rows) {
    const role = `"${rolname.replace(/"/g, '""')}"`;
    await pool.query(`DROP OWNED BY ${role}`);
    await pool.query(`DROP ROLE ${role}`);
  }
}

export async function tableExists(pool: pg.Pool, qualifiedName: string): Promise<boolean> {
  const { rows } = await pool.query<{ ok: string | null }>('SELECT to_regclass($1)::text AS ok', [qualifiedName]);
  return rows[0]?.ok !== null;
}

export async function schemaExists(pool: pg.Pool, schema: string): Promise<boolean> {
  const { rowCount } = await pool.query('SELECT 1 FROM information_schema.schemata WHERE schema_name = $1', [schema]);
  return (rowCount ?? 0) > 0;
}
