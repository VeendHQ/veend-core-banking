/**
 * S11: capability boundaries at run time (ADR-011, modular strategy §3.6, hand-off N8).
 * Acceptance (roadmap P0): a handler reading another capability's table fails with "permission denied".
 * The lint half is test/platform/lint/boundaries.test.ts.
 */

import { expect } from 'chai';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import {
  MigrationError,
  listTenantKeys,
  migratePlatform,
  migrateTenant,
  migrationSetForSchema,
  rollback
} from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { CommandBus, CommandDefinitionError, CommandRegistry, defineCommand } from '../../../src/platform/commands/index.js';
import {
  CAPABILITIES,
  isCapabilitySchema,
  roleForCapability,
  schemaForCapability,
  type Capability
} from '../../../src/platform/tenancy/capabilities.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { isValidTenantKey } from '../../../src/platform/tenancy/tenant-key.js';
import {
  TxUsageError,
  currentCapability,
  sqlStateOf,
  withCapability,
  withTenantTx,
  type TxHandle
} from '../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase, schemaExists, tableExists } from '../helpers/db.js';
import { principal } from '../commands/fixtures.js';

const INSUFFICIENT_PRIVILEGE = '42501';
const UNDEFINED_TABLE = '42P01';

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** db/migrations copied to a temp dir, so a test can add capability migrations. */
function scratchMigrations(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-cap-migrations-'));
  fs.cpSync(path.join(root, 'db/migrations'), dir, { recursive: true });
  return dir;
}

function writeMigration(dir: string, capability: Capability, name: string, up: string, down?: string): void {
  const folder = path.join(dir, 'capability', capability);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${name}.sql`), `-- migrate:up\n${up}\n${down ? `\n-- migrate:down\n${down}\n` : ''}`);
}

/** A read-only probe command owned by `capability` that runs `sql` in its handler. */
function probe(type: string, capability: Capability | undefined, sql: string) {
  return defineCommand({
    type,
    permission: 'CREATE_CLIENT',
    ...(capability ? { capability } : {}),
    idempotency: 'optional',
    schema: z.object({}).strict(),
    async handle({ tx }) {
      const rows = await tx.query<{ n: number }>(sql);
      return { result: { changes: { rows: rows.length, capability: currentCapability() ?? null } } };
    }
  });
}

describe('platform/capabilities naming (unit)', function () {
  it('names one schema and role per capability next to the core schema', function () {
    expect(CAPABILITIES[0]).to.equal('kernel');
    expect(CAPABILITIES).to.have.members(['kernel', 'lending', 'deposits', 'payments', 'cash', 'risk', 'finops', 'insight']);
    expect(schemaForCapability('alpha', 'lending')).to.equal('t_alpha__lending');
    expect(roleForCapability('alpha', 'lending')).to.match(/^fm\w*_t_alpha__lending$/);
    expect(isCapabilitySchema('t_alpha__lending')).to.equal(true);
    expect(isCapabilitySchema('t_alpha')).to.equal(false);
    expect(isCapabilitySchema('t_alpha__bogus')).to.equal(false);
    expect(() => schemaForCapability('alpha', 'bogus' as Capability)).to.throw(RangeError);
  });

  it('keeps every name within the PostgreSQL identifier limit', function () {
    const longest = 'a'.repeat(31);
    for (const c of CAPABILITIES) expect(roleForCapability(longest, c).length).to.be.at.most(63);
  });

  it('refuses tenant keys containing the separator (BR-PLT-01)', function () {
    expect(isValidTenantKey('alpha_bank')).to.equal(true);
    expect(isValidTenantKey('alpha__bank')).to.equal(false);
    expect(isValidTenantKey('alpha__lending')).to.equal(false);
  });

  it('maps schema names to migration sets', function () {
    expect(migrationSetForSchema('platform')).to.equal('platform');
    expect(migrationSetForSchema('t_alpha')).to.equal('tenant');
    expect(migrationSetForSchema('t_alpha__kernel')).to.equal('capability/kernel');
    expect(migrationSetForSchema('t_alpha_x__lending')).to.equal('capability/lending');
    expect(() => migrationSetForSchema('t_alpha__bogus')).to.throw(MigrationError);
    expect(() => migrationSetForSchema('public')).to.throw(MigrationError);
  });

  it('refuses a command declaring an unknown capability', function () {
    expect(() => probe('PROBE_BAD', 'bogus' as Capability, 'SELECT 1')).to.throw(CommandDefinitionError, /unknown capability/);
  });
});

describe('platform/capabilities boundaries (S11)', function () {
  const pool = () => getPool();
  const registry = new CommandRegistry().register(
    probe('READ_OWN_LENDING', 'lending', 'SELECT * FROM probe_loan'),
    probe('READ_KERNEL_LENDING', 'lending', 'SELECT * FROM party'),
    probe('READ_DEPOSITS_LENDING', 'lending', 'SELECT * FROM t_alpha__deposits.savings_account'),
    probe('READ_DEPOSITS_UNQUALIFIED_LENDING', 'lending', 'SELECT * FROM savings_account'),
    probe('READ_CORE_LENDING', 'lending', 'SELECT * FROM t_alpha.command_log'),
    probe('READ_OTHER_TENANT_LENDING', 'lending', 'SELECT * FROM t_beta__lending.probe_loan'),
    probe('READ_LENDING_CORE', undefined, 'SELECT * FROM t_alpha__lending.probe_loan'),
    defineCommand({
      type: 'WRITE_OWN_LENDING',
      permission: 'CREATE_CLIENT',
      capability: 'lending',
      idempotency: 'optional',
      schema: z.object({ name: z.string() }).strict(),
      async handle({ tx, payload, audit, emit }) {
        const [row] = await tx.query<{ id: string }>('INSERT INTO probe_loan (name) VALUES ($1) RETURNING id', [payload.name]);
        const id = Number(row.id);
        audit({ entity: 'loan', entityId: id, after: { name: payload.name } });
        emit({ type: 'loan.created', aggregate: { type: 'loan', id }, data: { loanId: id } });
        return { result: { resourceId: id }, entity: 'loan', entityId: id };
      }
    })
  );
  const bus = new CommandBus(registry);

  async function lastLog(): Promise<{ type: string; status: string; error: { name?: string } | null }> {
    const { rows } = await pool().query('SELECT type, status, error FROM t_alpha.command_log ORDER BY chain_seq DESC LIMIT 1');
    return rows[0] as { type: string; status: string; error: { name?: string } | null };
  }

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(pool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    await provisionTenant({ key: 'beta', name: 'Beta' });
    // Created by the migration role, as capability migrations would: default privileges grant the owner.
    for (const t of ['alpha', 'beta']) {
      await pool().query(`CREATE TABLE t_${t}__kernel.party (id BIGSERIAL PRIMARY KEY, name TEXT)`);
      await pool().query(`CREATE TABLE t_${t}__lending.probe_loan (id BIGSERIAL PRIMARY KEY, name TEXT)`);
      await pool().query(`CREATE TABLE t_${t}__deposits.savings_account (id BIGSERIAL PRIMARY KEY, name TEXT)`);
      await pool().query(`INSERT INTO t_${t}__kernel.party (name) VALUES ('p')`);
    }
  });

  after(async function () {
    await dropAppSchemas(pool());
    await closeSequelize();
    await closePools();
  });

  describe('provisioning', function () {
    it('creates one schema and one NOLOGIN role per capability for each tenant', async function () {
      for (const c of CAPABILITIES) {
        expect(await schemaExists(pool(), schemaForCapability('alpha', c)), c).to.equal(true);
        const { rows } = await pool().query<{ rolcanlogin: boolean; rolinherit: boolean }>(
          'SELECT rolcanlogin, rolinherit FROM pg_roles WHERE rolname = $1',
          [roleForCapability('alpha', c)]
        );
        expect(rows, c).to.have.length(1);
        expect(rows[0].rolcanlogin).to.equal(false);
      }
    });

    it('does not count capability schemas as tenants', async function () {
      expect(await listTenantKeys()).to.deep.equal(['alpha', 'beta']);
    });

    it('grants each capability role its own schema and the kernel, and nothing else', async function () {
      const can = async (cap: Capability, schema: string): Promise<boolean> => {
        const { rows } = await pool().query<{ ok: boolean }>("SELECT has_schema_privilege($1, $2, 'USAGE') AS ok", [
          roleForCapability('alpha', cap),
          schema
        ]);
        return rows[0].ok;
      };
      expect(await can('lending', 't_alpha__lending')).to.equal(true);
      expect(await can('lending', 't_alpha__kernel')).to.equal(true);
      expect(await can('lending', 't_alpha__deposits')).to.equal(false);
      expect(await can('lending', 't_alpha')).to.equal(false);
      expect(await can('lending', 'platform')).to.equal(false);
      expect(await can('lending', 't_beta__lending')).to.equal(false);
      expect(await can('kernel', 't_alpha__kernel')).to.equal(true);
      expect(await can('kernel', 't_alpha__lending')).to.equal(false);
    });

    it('refuses a tenant key containing the separator in the registry too', async function () {
      const err = await rejection(
        pool().query("INSERT INTO platform.tenant (key, schema, name) VALUES ('ab__cd', 't_ab__cd', 'X')")
      );
      expect((err as { code?: string }).code).to.equal('23514');
    });
  });

  describe('handlers run under their capability role', function () {
    it('lets a handler read its own tables and the kernel', async function () {
      const own = await bus.execute('READ_OWN_LENDING', {}, { principal: principal() });
      expect(own.status).to.equal(200);
      expect((own.body as { changes: { capability: string } }).changes.capability).to.equal('lending');
      const kernel = await bus.execute('READ_KERNEL_LENDING', {}, { principal: principal() });
      expect((kernel.body as { changes: { rows: number } }).changes.rows).to.equal(1);
    });

    it("fails a handler that reads another capability's table with permission denied (acceptance)", async function () {
      const err = await rejection(bus.execute('READ_DEPOSITS_LENDING', {}, { principal: principal() }));
      expect(sqlStateOf(err)).to.equal(INSUFFICIENT_PRIVILEGE);
      expect(err.message).to.match(/permission denied/);
      // The failure is recorded in command_log by the tenant role, in its own transaction.
      const log = await lastLog();
      expect(log).to.include({ type: 'READ_DEPOSITS_LENDING', status: 'FAILED' });
    });

    it("does not find another capability's table by its bare name", async function () {
      const err = await rejection(bus.execute('READ_DEPOSITS_UNQUALIFIED_LENDING', {}, { principal: principal() }));
      expect(sqlStateOf(err)).to.equal(UNDEFINED_TABLE);
    });

    it("fails a handler that reads the tenant's core schema or another tenant's capability", async function () {
      for (const type of ['READ_CORE_LENDING', 'READ_OTHER_TENANT_LENDING']) {
        const err = await rejection(bus.execute(type, {}, { principal: principal() }));
        expect(sqlStateOf(err), type).to.equal(INSUFFICIENT_PRIVILEGE);
      }
    });

    it('keeps platform commands (no capability) out of capability schemas', async function () {
      const err = await rejection(bus.execute('READ_LENDING_CORE', {}, { principal: principal() }));
      expect(sqlStateOf(err)).to.equal(INSUFFICIENT_PRIVILEGE);
    });

    it('writes command_log, entity_audit and the outbox as the tenant role after the handler', async function () {
      const outcome = await bus.execute('WRITE_OWN_LENDING', { name: 'L1' }, { principal: principal() });
      const id = outcome.commandId;
      const { rows: loans } = await pool().query("SELECT 1 FROM t_alpha__lending.probe_loan WHERE name = 'L1'");
      expect(loans).to.have.length(1);
      const { rows: log } = await pool().query('SELECT status FROM t_alpha.command_log WHERE id = $1', [id]);
      expect(log[0]).to.deep.equal({ status: 'SUCCEEDED' });
      const { rows: audit } = await pool().query('SELECT 1 FROM t_alpha.entity_audit WHERE command_id = $1', [id]);
      expect(audit).to.have.length(1);
      const { rows: events } = await pool().query("SELECT 1 FROM t_alpha.outbox_event WHERE command_id = $1 AND type = 'loan.created'", [id]);
      expect(events).to.have.length(1);
    });
  });

  describe('withCapability', function () {
    const roleNow = async (tx: TxHandle): Promise<{ role: string; path: string }> => {
      const [row] = await tx.query<{ role: string; path: string }>('SELECT current_user AS role, current_setting($1) AS path', ['search_path']);
      return row;
    };

    const usage = async (tx: TxHandle, schema: string): Promise<boolean> => {
      const [row] = await tx.query<{ ok: boolean }>("SELECT has_schema_privilege($1, 'USAGE') AS ok", [schema]);
      return row.ok;
    };

    it('switches role and search_path, stacks, and restores them', async function () {
      await withTenantTx('alpha', async (tx) => {
        const core = await roleNow(tx);
        expect(await usage(tx, 't_alpha')).to.equal(true);
        await withCapability('lending', async () => {
          expect(await roleNow(tx)).to.deep.equal({
            role: roleForCapability('alpha', 'lending'),
            path: 't_alpha__lending, t_alpha__kernel'
          });
          await withCapability('deposits', async () => {
            expect(currentCapability()).to.equal('deposits');
            expect(await tx.query('SELECT * FROM savings_account')).to.deep.equal([]);
            expect(await usage(tx, 't_alpha__deposits')).to.equal(true);
          });
          expect(currentCapability()).to.equal('lending');
          expect((await roleNow(tx)).role).to.equal(roleForCapability('alpha', 'lending'));
          expect(await usage(tx, 't_alpha__deposits')).to.equal(false);
          expect(await usage(tx, 't_alpha')).to.equal(false);
          // Same capability again: no switch.
          await withCapability('lending', async () => expect(currentCapability()).to.equal('lending'));
        });
        expect(await roleNow(tx)).to.deep.equal(core);
        expect(currentCapability()).to.equal(undefined);
      });
    });

    it('restores the core scope after a handler error that did not abort the transaction', async function () {
      await withTenantTx('alpha', async (tx) => {
        const core = await roleNow(tx);
        const err = await rejection(
          withCapability('lending', async () => {
            throw new Error('domain rule');
          })
        );
        expect(err.message).to.equal('domain rule');
        expect(await roleNow(tx)).to.deep.equal(core);
      });
    });

    it('must run inside a tenant transaction', async function () {
      const err = await rejection(withCapability('lending', async () => 1));
      expect(err).to.be.instanceOf(TxUsageError);
    });

    it('refuses parallel capability scopes in one transaction', async function () {
      const err = await rejection(
        withTenantTx('alpha', async (tx) => {
          await Promise.all([
            withCapability('lending', () => tx.query('SELECT pg_sleep(0.05), * FROM probe_loan')),
            withCapability('deposits', () => tx.query('SELECT * FROM savings_account'))
          ]);
        })
      );
      expect(err).to.be.instanceOf(TxUsageError);
    });
  });

  describe('capability migrations', function () {
    it('runs db/migrations/capability/<cap> in its schema, kernel first, and is a no-op on rerun', async function () {
      const dir = scratchMigrations();
      writeMigration(dir, 'kernel', '0001_journal', 'CREATE TABLE journal (id BIGSERIAL PRIMARY KEY, memo TEXT);');
      writeMigration(
        dir,
        'lending',
        '9001_product',
        // Sees the kernel by bare name: kernel migrations ran first.
        'CREATE TABLE product (id BIGSERIAL PRIMARY KEY, journal_id BIGINT REFERENCES journal (id));',
        'DROP TABLE product;'
      );
      const first = await migrateTenant('alpha', { migrationsDir: dir });
      const bySchema = new Map(first.capabilities?.map((r) => [r.schema, r.applied]));
      expect(first.capabilities?.map((r) => r.schema)).to.deep.equal(CAPABILITIES.map((c) => `t_alpha__${c}`));
      expect(bySchema.get('t_alpha__kernel')).to.deep.equal(['0001_journal']);
      expect(bySchema.get('t_alpha__lending')).to.deep.equal(['9001_product']);
      expect(await tableExists(pool(), 't_alpha__lending.product')).to.equal(true);
      expect(await tableExists(pool(), 't_alpha.product')).to.equal(false);

      const again = await migrateTenant('alpha', { migrationsDir: dir });
      for (const r of again.capabilities ?? []) expect(r.applied, r.schema).to.deep.equal([]);
      const { rows } = await pool().query(
        "SELECT schema_name, version FROM platform.schema_migration_status WHERE schema_name LIKE 't\\_alpha\\_\\_%' ORDER BY 1, 2"
      );
      // The tenant was provisioned with the repository's capability migrations; the scratch ones come on top.
      const repo = (capability: string) =>
        fs
          .readdirSync(fileURLToPath(new URL(`../../../db/migrations/capability/${capability}`, import.meta.url)))
          .filter((f) => f.endsWith('.sql'))
          .map((f) => f.replace(/\.sql$/, ''));
      expect(rows).to.deep.equal([
        ...['0001_journal', ...repo('kernel')].sort().map((version) => ({ schema_name: 't_alpha__kernel', version })),
        ...[...repo('lending'), '9001_product'].sort().map((version) => ({ schema_name: 't_alpha__lending', version })),
        ...repo('risk').sort().map((version) => ({ schema_name: 't_alpha__risk', version }))
      ]);

      // Development rollback works per capability schema.
      expect(await rollback('t_alpha__lending', 'capability/lending', { migrationsDir: dir })).to.deep.equal(['9001_product']);
      expect(await tableExists(pool(), 't_alpha__lending.product')).to.equal(false);
      const reapplied = await migrateTenant('alpha', { migrationsDir: dir });
      expect(reapplied.capabilities?.find((r) => r.schema === 't_alpha__lending')?.applied).to.deep.equal(['9001_product']);
    });

    it("keeps capability migrations out of other capabilities' schemas", async function () {
      const dir = scratchMigrations();
      writeMigration(dir, 'deposits', '0001_peek', 'SELECT * FROM probe_loan;');
      const err = await rejection(migrateTenant('beta', { migrationsDir: dir }));
      expect(err).to.be.instanceOf(MigrationError);
      expect(err.message).to.match(/t_beta__deposits.*relation "probe_loan" does not exist/);
    });

    it('lets a kernel migration narrow a privilege for every capability at once', async function () {
      const dir = scratchMigrations();
      writeMigration(
        dir,
        'kernel',
        '0001_ledger',
        `CREATE TABLE ledger_entry (id BIGSERIAL PRIMARY KEY, memo TEXT);
DO $$ BEGIN
  EXECUTE format('REVOKE UPDATE, DELETE ON ledger_entry FROM %I', current_setting('fineract_mod.capability_role'));
END $$;`
      );
      await migrateTenant('beta', { migrationsDir: dir });
      await pool().query("INSERT INTO t_beta__kernel.ledger_entry (memo) VALUES ('x')");
      await withTenantTx('beta', (tx) =>
        withCapability('lending', async () => {
          expect(await tx.query('SELECT memo FROM ledger_entry')).to.deep.equal([{ memo: 'x' }]);
          await tx.execute("INSERT INTO ledger_entry (memo) VALUES ('y')");
        })
      );
      const err = await rejection(
        withTenantTx('beta', (tx) => withCapability('lending', () => tx.execute("UPDATE ledger_entry SET memo = 'z'")))
      );
      expect(sqlStateOf(err)).to.equal(INSUFFICIENT_PRIVILEGE);
    });
  });
});
