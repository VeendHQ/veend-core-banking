/**
 * Versioned SQL migrations for the platform schema and every tenant schema (G1, ADR-002, ADR-003).
 *
 * Layout: db/migrations/platform/*.sql, db/migrations/tenant/*.sql and, per capability,
 * db/migrations/capability/<capability>/*.sql (format in ./sql-file.ts; capabilities in
 * ../tenancy/capabilities.ts). A tenant run migrates the core schema `t_<key>`, then each capability
 * schema `t_<key>__<capability>` in CAPABILITIES order (kernel first), under the tenant's lock.
 *
 * Guarantees:
 * - Each migration and its bookkeeping rows commit in one transaction, so a crash never leaves a
 *   migration applied but unrecorded. (The umzug storage is therefore read-only: `up`/`down` write
 *   the records themselves.)
 * - One runner per schema at a time: a session advisory lock keyed on the schema serialises
 *   concurrent runners (several pods starting together, or a CLI run during a deploy).
 * - Applied migrations are immutable: a changed checksum, or an applied migration whose file is gone,
 *   stops the run before anything is applied.
 * - Rerunning is a no-op; a failed run resumes from the first unapplied migration.
 * - Each schema records its own history in `<schema>.schema_migrations`; `platform.schema_migration_status`
 *   mirrors it for the migration-status endpoint (FR-PLT-10).
 * - Every tenant run also ensures the tenant's DB role and its privileges (../tenancy/roles.ts), and
 *   exposes the role name to tenant migrations as `current_setting('fineract_mod.tenant_role')`.
 * - Every capability schema, its role and privileges are ensured on every tenant run, whether or not
 *   the capability has migrations yet, so command handlers can always switch to the role (S11).
 *   Capability migrations see `current_setting('fineract_mod.capability_role')`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { Umzug, type RunnableMigration } from 'umzug';
import config from '../../config/index.js';
import {
  PLATFORM_SCHEMA,
  TENANT_KEY_PATTERN,
  TENANT_SCHEMA_PREFIX,
  isValidTenantKey,
  roleForTenant
} from '../tenancy/tenant-key.js';
import { ensureCapabilityRole, ensureTenantRole, prepareTenantPrivileges } from '../tenancy/roles.js';
import {
  CAPABILITIES,
  CAPABILITY_SEPARATOR,
  isCapability,
  roleForCapability,
  schemaForCapability,
  type Capability
} from '../tenancy/capabilities.js';
import { getPool, quoteIdent } from './pg.js';
import { MIGRATION_FILE, parseMigrationSql, type ParsedMigration } from './sql-file.js';

/** Which folder of db/migrations a schema runs: `capability/<name>` for a capability schema. */
export type MigrationSet = 'platform' | 'tenant' | `capability/${Capability}`;

export { PLATFORM_SCHEMA, TENANT_KEY_PATTERN, TENANT_SCHEMA_PREFIX };

export class MigrationError extends Error {
  constructor(message: string, readonly schema: string, readonly migration?: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MigrationError';
  }
}

export interface MigrateOptions {
  pool?: pg.Pool;
  migrationsDir?: string;
  log?: (message: string) => void;
}

export interface MigrateResult {
  schema: string;
  applied: string[];
  durationMs: number;
  /** On a tenant's result: one entry per capability schema, kernel first. */
  capabilities?: MigrateResult[];
}

export interface MigrationStatus {
  schema: string;
  executed: string[];
  pending: string[];
}

export function tenantSchemaName(tenantKey: string): string {
  if (!isValidTenantKey(tenantKey)) {
    throw new MigrationError(
      `Invalid tenant key "${tenantKey}": must match ${TENANT_KEY_PATTERN.source}`,
      TENANT_SCHEMA_PREFIX + tenantKey
    );
  }
  return TENANT_SCHEMA_PREFIX + tenantKey;
}

function defaultMigrationsDir(): string {
  if (config.database.migrationsDir) return path.resolve(config.database.migrationsDir);
  // src/platform/db and dist/platform/db are both three levels below the repo root.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../db/migrations');
}

interface MigrationFile extends ParsedMigration {
  name: string;
  file: string;
}

function loadMigrationFiles(dir: string, set: MigrationSet): MigrationFile[] {
  const setDir = path.join(dir, set);
  if (!fs.existsSync(setDir)) return [];
  return fs
    .readdirSync(setDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => {
      if (!MIGRATION_FILE.test(f)) {
        throw new MigrationError(`Bad migration file name "${f}": expected NNNN_description.sql`, set, f);
      }
      const file = path.join(setDir, f);
      return { name: f.replace(/\.sql$/, ''), file, ...parseMigrationSql(fs.readFileSync(file, 'utf8'), f) };
    });
}

function capabilityOf(set: MigrationSet): Capability | undefined {
  return set.startsWith('capability/') ? (set.slice('capability/'.length) as Capability) : undefined;
}

/** The tenant key of a core (`t_<key>`) or capability (`t_<key>__<cap>`) schema. */
function tenantKeyOf(schema: string): string {
  const key = schema.slice(TENANT_SCHEMA_PREFIX.length);
  const at = key.lastIndexOf(CAPABILITY_SEPARATOR);
  return at > 0 && isCapability(key.slice(at + CAPABILITY_SEPARATOR.length)) ? key.slice(0, at) : key;
}

/**
 * Capability migrations see their own schema and the kernel's, like the capability's role: a table
 * of the core schema or of another capability is out of reach by name too.
 */
function searchPathFor(schema: string, set: MigrationSet): string {
  if (set === 'platform') return quoteIdent(PLATFORM_SCHEMA);
  const capability = capabilityOf(set);
  if (capability && capability !== 'kernel') {
    return `${quoteIdent(schema)}, ${quoteIdent(schemaForCapability(tenantKeyOf(schema), 'kernel'))}`;
  }
  if (capability) return quoteIdent(schema);
  return `${quoteIdent(schema)}, ${quoteIdent(PLATFORM_SCHEMA)}`;
}

/** The migration set of a schema name: platform, a tenant's core schema or one of its capability schemas. */
export function migrationSetForSchema(schema: string): MigrationSet {
  if (schema === PLATFORM_SCHEMA) return 'platform';
  if (!schema.startsWith(TENANT_SCHEMA_PREFIX)) throw new MigrationError(`"${schema}" is not a platform or tenant schema`, schema);
  const key = tenantKeyOf(schema);
  tenantSchemaName(key);
  if (schema === TENANT_SCHEMA_PREFIX + key) return 'tenant';
  const capability = schema.slice(TENANT_SCHEMA_PREFIX.length + key.length + CAPABILITY_SEPARATOR.length) as Capability;
  return `capability/${capability}`;
}

async function withSchemaLock<T>(pool: pg.Pool, schema: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const lockKey = `fineract-mod:migrate:${schema}`;
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
    try {
      return await fn(client);
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
    }
  } finally {
    client.release();
  }
}

async function ensureBookkeeping(client: pg.PoolClient, schema: string, set: MigrationSet): Promise<void> {
  if (set !== 'platform') {
    const { rows } = await client.query<{ ok: string | null }>(
      "SELECT to_regclass('platform.schema_migration_status')::text AS ok"
    );
    if (!rows[0]?.ok) {
      throw new MigrationError('Platform migrations must run before tenant migrations', schema);
    }
  }
  await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`);
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${quoteIdent(schema)}.schema_migrations (
       name         TEXT PRIMARY KEY,
       checksum     TEXT NOT NULL,
       execution_ms INTEGER NOT NULL,
       applied_at   TIMESTAMPTZ NOT NULL DEFAULT now()
     )`
  );
  const key = tenantKeyOf(schema);
  const capability = capabilityOf(set);
  if (set === 'tenant') {
    await ensureTenantRole(client, key);
    await prepareTenantPrivileges(client, key);
  } else if (capability) {
    await ensureCapabilityRole(client, key, capability);
  }
}

async function executedRows(client: pg.PoolClient, schema: string): Promise<Array<{ name: string; checksum: string }>> {
  const { rows } = await client.query<{ name: string; checksum: string }>(
    `SELECT name, checksum FROM ${quoteIdent(schema)}.schema_migrations ORDER BY name`
  );
  return rows;
}

function verifyHistory(schema: string, executed: Array<{ name: string; checksum: string }>, files: MigrationFile[]): void {
  const byName = new Map(files.map((f) => [f.name, f]));
  for (const row of executed) {
    const file = byName.get(row.name);
    if (!file) {
      throw new MigrationError(`Applied migration ${row.name} has no file in this build`, schema, row.name);
    }
    if (file.checksum !== row.checksum) {
      throw new MigrationError(
        `Applied migration ${row.name} was edited after it ran (checksum mismatch). Write a new migration instead`,
        schema,
        row.name
      );
    }
  }
}

/** umzug wraps errors thrown by a migration in its own MigrationError; surface ours (with schema and name). */
async function unwrapUmzug<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const cause = (err as { cause?: unknown }).cause;
    throw cause instanceof MigrationError ? cause : err;
  }
}

function buildUmzug(client: pg.PoolClient, schema: string, set: MigrationSet, files: MigrationFile[]): Umzug<pg.PoolClient> {
  const schemaQ = quoteIdent(schema);
  const searchPath = searchPathFor(schema, set);

  const inTransaction = async (name: string, body: () => Promise<void>): Promise<void> => {
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL search_path = ${searchPath}`);
      const capability = capabilityOf(set);
      if (set === 'tenant') {
        await client.query("SELECT set_config('fineract_mod.tenant_role', $1, true)", [roleForTenant(tenantKeyOf(schema))]);
      } else if (capability) {
        await client.query("SELECT set_config('fineract_mod.capability_role', $1, true)", [
          roleForCapability(tenantKeyOf(schema), capability)
        ]);
      }
      await body();
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      const reason = err instanceof Error ? err.message : String(err);
      throw new MigrationError(`Migration ${name} failed on ${schema}: ${reason}`, schema, name, { cause: err });
    }
  };

  const migrations: RunnableMigration<pg.PoolClient>[] = files.map((m) => ({
    name: m.name,
    path: m.file,
    up: () =>
      inTransaction(m.name, async () => {
        const started = Date.now();
        await client.query(m.up);
        await client.query(`INSERT INTO ${schemaQ}.schema_migrations (name, checksum, execution_ms) VALUES ($1, $2, $3)`, [
          m.name,
          m.checksum,
          Date.now() - started
        ]);
        await client.query(
          `INSERT INTO platform.schema_migration_status (schema_name, version, checksum) VALUES ($1, $2, $3)
           ON CONFLICT (schema_name, version) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now()`,
          [schema, m.name, m.checksum]
        );
      }),
    down: () =>
      inTransaction(m.name, async () => {
        if (!m.down) throw new Error('no "-- migrate:down" section');
        await client.query(m.down);
        await client.query(`DELETE FROM ${schemaQ}.schema_migrations WHERE name = $1`, [m.name]);
        // The status table may itself have been dropped by the platform baseline's down section.
        const { rows } = await client.query<{ ok: string | null }>(
          "SELECT to_regclass('platform.schema_migration_status')::text AS ok"
        );
        if (rows[0]?.ok) {
          await client.query('DELETE FROM platform.schema_migration_status WHERE schema_name = $1 AND version = $2', [
            schema,
            m.name
          ]);
        }
      })
  }));

  return new Umzug<pg.PoolClient>({
    migrations,
    context: client,
    logger: undefined,
    storage: {
      // Records are written inside each migration's own transaction (see up/down above).
      logMigration: async () => undefined,
      unlogMigration: async () => undefined,
      executed: async () => (await executedRows(client, schema)).map((r) => r.name)
    }
  });
}

/** Migrate one schema on a client that already holds the lock. */
async function migrateLocked(client: pg.PoolClient, schema: string, set: MigrationSet, options: MigrateOptions): Promise<MigrateResult> {
  const files = loadMigrationFiles(options.migrationsDir ?? defaultMigrationsDir(), set);
  const started = Date.now();
  await ensureBookkeeping(client, schema, set);
  verifyHistory(schema, await executedRows(client, schema), files);
  const applied = (await unwrapUmzug(() => buildUmzug(client, schema, set, files).up())).map((m) => m.name);
  const result = { schema, applied, durationMs: Date.now() - started };
  options.log?.(
    applied.length === 0
      ? `${schema}: up to date`
      : `${schema}: applied ${applied.length} migration(s) in ${result.durationMs} ms (${applied.join(', ')})`
  );
  return result;
}

export function migratePlatform(options: MigrateOptions = {}): Promise<MigrateResult> {
  return withSchemaLock(options.pool ?? getPool(), PLATFORM_SCHEMA, (client) =>
    migrateLocked(client, PLATFORM_SCHEMA, 'platform', options)
  );
}

/** The tenant's core schema, then its capability schemas (kernel first), all under the tenant's lock. */
export function migrateTenant(tenantKey: string, options: MigrateOptions = {}): Promise<MigrateResult> {
  const schema = tenantSchemaName(tenantKey);
  return withSchemaLock(options.pool ?? getPool(), schema, async (client) => {
    const result = await migrateLocked(client, schema, 'tenant', options);
    const capabilities: MigrateResult[] = [];
    for (const capability of CAPABILITIES) {
      capabilities.push(
        await migrateLocked(client, schemaForCapability(tenantKey, capability), `capability/${capability}`, options)
      );
    }
    return { ...result, capabilities };
  });
}

/**
 * Tenant keys whose core schemas exist (capability schemas are not tenants: their names contain `__`,
 * which a tenant key may not). Migrations follow the schemas, not the registry (platform.tenant), so
 * no schema is ever left behind: one created by `npm run migrate -- --tenants` before it was registered,
 * or one of a CLOSED tenant, is still migrated.
 */
export async function listTenantKeys(pool: pg.Pool = getPool()): Promise<string[]> {
  const { rows } = await pool.query<{ schema_name: string }>(
    `SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 't\\_%' ORDER BY schema_name`
  );
  return rows
    .map((r) => r.schema_name.slice(TENANT_SCHEMA_PREFIX.length))
    .filter(isValidTenantKey);
}

export interface MigrateAllOptions extends MigrateOptions {
  /** Tenant keys to migrate (schemas are created if missing). Defaults to every existing tenant schema. */
  tenants?: string[];
  /** Tenants migrated in parallel. Each holds one pooled connection. */
  concurrency?: number;
}

/** Platform first, then tenants in parallel. Stops at the first failure after in-flight tenants finish. */
export async function migrateAll(options: MigrateAllOptions = {}): Promise<MigrateResult[]> {
  const pool = options.pool ?? getPool();
  options.tenants?.forEach(tenantSchemaName); // validate every key before touching any schema
  const results: MigrateResult[] = [await migratePlatform({ ...options, pool })];
  const tenants = options.tenants ?? (await listTenantKeys(pool));

  const queue = [...tenants];
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, tenants.length || 1));
  let failure: unknown = null;
  const worker = async (): Promise<void> => {
    while (failure === null) {
      const key = queue.shift();
      if (key === undefined) return;
      try {
        results.push(await migrateTenant(key, { ...options, pool }));
      } catch (err) {
        failure ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (failure !== null) throw failure;
  return results;
}

export async function migrationStatus(
  schema: string,
  set: MigrationSet,
  options: MigrateOptions = {}
): Promise<MigrationStatus> {
  const pool = options.pool ?? getPool();
  const files = loadMigrationFiles(options.migrationsDir ?? defaultMigrationsDir(), set);
  const { rows } = await pool.query<{ ok: string | null }>('SELECT to_regclass($1)::text AS ok', [
    `${quoteIdent(schema)}.schema_migrations`
  ]);
  const executed = rows[0]?.ok
    ? (await pool.query<{ name: string }>(`SELECT name FROM ${quoteIdent(schema)}.schema_migrations ORDER BY name`)).rows.map(
        (r) => r.name
      )
    : [];
  const done = new Set(executed);
  return { schema, executed, pending: files.map((f) => f.name).filter((n) => !done.has(n)) };
}

/** Development only: undo the last `step` migrations of one schema. Production is forward-only. */
export async function rollback(
  schema: string,
  set: MigrationSet,
  options: MigrateOptions & { step?: number } = {}
): Promise<string[]> {
  if (config.env === 'production') {
    throw new MigrationError('Rollback is disabled in production: migrations are forward-only', schema);
  }
  const pool = options.pool ?? getPool();
  const files = loadMigrationFiles(options.migrationsDir ?? defaultMigrationsDir(), set);
  if ((await migrationStatus(schema, set, { ...options, pool })).executed.length === 0) return [];
  // A capability schema shares its tenant's lock, like migrateTenant.
  const lockSchema = set === 'platform' ? schema : TENANT_SCHEMA_PREFIX + tenantKeyOf(schema);
  return withSchemaLock(pool, lockSchema, async (client) => {
    const reverted = await unwrapUmzug(() => buildUmzug(client, schema, set, files).down({ step: options.step ?? 1 }));
    return reverted.map((m) => m.name);
  });
}
