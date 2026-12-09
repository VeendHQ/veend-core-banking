/**
 * S1 acceptance (roadmap P0 "DB layer"): a fresh DB migrates platform + 3 tenants in < 60 s, and a
 * rerun is a no-op. Plus the guarantees in src/platform/db/migrator.ts.
 */

import { expect } from 'chai';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, closePools } from '../../../src/platform/db/pg.js';
import {
  MigrationError,
  listTenantKeys,
  migrateAll,
  migratePlatform,
  migrateTenant,
  migrationStatus,
  rollback,
  tenantSchemaName
} from '../../../src/platform/db/migrator.js';
import { dropAppSchemas, ensureTestDatabase, schemaExists, tableExists } from '../helpers/db.js';

const repoMigrations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../db/migrations');

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

/** A private copy of db/migrations that a test can add to or tamper with. */
/** The repository's tenant migrations, in order. */
function tenantMigrations(): string[] {
  return fs
    .readdirSync(path.join(repoMigrations, 'tenant'))
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => f.replace(/\.sql$/, ''));
}

function scratchMigrations(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-migrations-'));
  fs.cpSync(repoMigrations, dir, { recursive: true });
  return dir;
}

describe('platform/db migrator', function () {
  const pool = () => getPool();

  before(async function () {
    await ensureTestDatabase();
  });

  beforeEach(async function () {
    await dropAppSchemas(pool());
  });

  after(async function () {
    await dropAppSchemas(pool());
    await closePools();
  });

  it('migrates platform and 3 tenants on a fresh database in under 60 s', async function () {
    const started = Date.now();
    const results = await migrateAll({ tenants: ['alpha', 'beta', 'gamma'] });
    const elapsed = Date.now() - started;

    expect(elapsed).to.be.lessThan(60_000);
    expect(results.map((r) => r.schema).sort()).to.deep.equal(['platform', 't_alpha', 't_beta', 't_gamma']);
    for (const r of results) expect(r.applied.length).to.be.greaterThan(0);

    expect(await tableExists(pool(), 'platform.schema_migration_status')).to.equal(true);
    for (const t of ['alpha', 'beta', 'gamma']) {
      expect(await tableExists(pool(), `t_${t}.tenant_config`)).to.equal(true);
    }
    // Tenant tables are created in the tenant schema, never in platform.
    expect(await tableExists(pool(), 'platform.tenant_config')).to.equal(false);

    const { rows } = await pool().query('SELECT schema_name FROM platform.schema_migration_status ORDER BY schema_name');
    expect(rows.map((r) => r.schema_name)).to.include.members(['platform', 't_alpha', 't_beta', 't_gamma']);
  });

  it('is a no-op when rerun', async function () {
    await migrateAll({ tenants: ['alpha', 'beta', 'gamma'] });
    const second = await migrateAll({ tenants: ['alpha', 'beta', 'gamma'] });
    expect(second).to.have.length(4);
    for (const r of second) expect(r.applied).to.deep.equal([]);
  });

  it('migrates every existing tenant schema when no tenant list is given', async function () {
    await migrateAll({ tenants: ['alpha', 'beta'] });
    expect(await listTenantKeys()).to.deep.equal(['alpha', 'beta']);
    const results = await migrateAll();
    expect(results.map((r) => r.schema).sort()).to.deep.equal(['platform', 't_alpha', 't_beta']);
  });

  it('rejects an invalid tenant key before creating anything (BR-PLT-01)', async function () {
    expect(() => tenantSchemaName('Bad-Key')).to.throw(MigrationError);
    expect(() => tenantSchemaName('ab')).to.throw(MigrationError);
    const err = await rejection(migrateAll({ tenants: ['alpha', 'Not_Valid'] }));
    expect(err).to.be.instanceOf(MigrationError);
    expect(await schemaExists(pool(), 't_alpha')).to.equal(false);
    expect(await schemaExists(pool(), 'platform')).to.equal(false);
  });

  it('refuses tenant migrations before the platform schema exists', async function () {
    const err = await rejection(migrateTenant('alpha'));
    expect(err.message).to.match(/Platform migrations must run before tenant migrations/);
  });

  it('refuses to run when an applied migration was edited', async function () {
    const dir = scratchMigrations();
    await migratePlatform({ migrationsDir: dir });
    const file = path.join(dir, 'platform', '0001_platform_baseline.sql');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('-- migrate:down', 'SELECT 1;\n\n-- migrate:down'));

    const err = await rejection(migratePlatform({ migrationsDir: dir }));
    expect(err.message).to.match(/checksum mismatch/);
  });

  it('refuses to run when an applied migration has no file', async function () {
    const dir = scratchMigrations();
    fs.writeFileSync(path.join(dir, 'platform', '0099_extra.sql'), '-- migrate:up\nCREATE TABLE extra (id INT);\n');
    await migratePlatform({ migrationsDir: dir });
    fs.rmSync(path.join(dir, 'platform', '0099_extra.sql'));

    const err = await rejection(migratePlatform({ migrationsDir: dir }));
    expect(err.message).to.match(/has no file in this build/);
  });

  it('rolls a failed migration back completely and resumes from it on the next run', async function () {
    const dir = scratchMigrations();
    const bad = path.join(dir, 'platform', '0099_half_done.sql');
    fs.writeFileSync(bad, '-- migrate:up\nCREATE TABLE half_done (id INT);\nSELECT 1 / 0;\n');

    const err = await rejection(migratePlatform({ migrationsDir: dir }));
    expect(err).to.be.instanceOf(MigrationError);
    expect((err as MigrationError).migration).to.equal('0099_half_done');
    expect(await tableExists(pool(), 'platform.half_done')).to.equal(false);
    const status = await migrationStatus('platform', 'platform', { migrationsDir: dir });
    expect(status.executed).to.not.include('0099_half_done');
    expect(status.pending).to.deep.equal(['0099_half_done']);

    fs.writeFileSync(bad, '-- migrate:up\nCREATE TABLE half_done (id INT);\n');
    const resumed = await migratePlatform({ migrationsDir: dir });
    expect(resumed.applied).to.deep.equal(['0099_half_done']);
    expect(await tableExists(pool(), 'platform.half_done')).to.equal(true);
  });

  it('serialises concurrent runners on the same schema', async function () {
    await migratePlatform();
    const results = await Promise.all(Array.from({ length: 5 }, () => migrateTenant('delta')));
    const appliedCounts = results.map((r) => r.applied.length).sort();
    expect(appliedCounts).to.deep.equal([0, 0, 0, 0, tenantMigrations().length]);
  });

  it('rolls back the last migration in development and reapplies it', async function () {
    await migrateAll({ tenants: ['alpha'] });
    const all = tenantMigrations();
    const reverted = await rollback('t_alpha', 'tenant', { step: all.length });
    expect(reverted).to.deep.equal([...all].reverse());
    expect(await tableExists(pool(), 't_alpha.tenant_config')).to.equal(false);
    const { rowCount } = await pool().query("SELECT 1 FROM platform.schema_migration_status WHERE schema_name = 't_alpha'");
    expect(rowCount).to.equal(0);

    const again = await migrateTenant('alpha');
    expect(again.applied).to.deep.equal(all);
  });

  it('reports nothing to roll back on a schema that was never migrated', async function () {
    expect(await rollback('t_ghost', 'tenant')).to.deep.equal([]);
  });
});
