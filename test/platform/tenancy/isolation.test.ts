/**
 * S6 acceptance: the cross-tenant suite (roadmap P0 "Tenancy"; platform-core §13 "Integration").
 *
 * - In the database: under tenant A's role, B's schema, the platform schema, the migration history and
 *   DDL are all out of reach, while A's own tables work.
 * - Over HTTP: tenant comes from the principal only; a mismatching header is 403; B's ids are 404 for A
 *   because A's queries only ever see A's schema.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { notFound } from '../../../src/api/fineract/errors.js';
import { route } from '../../../src/api/fineract/route.js';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { resolveTenant } from '../../../src/api/fineract/tenant-resolver.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migrateAll, migratePlatform, migrateTenant } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import type { Principal } from '../../../src/platform/iam/principal.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { setTenantStatus, tenantDirectory, type TenantRecord } from '../../../src/platform/tenancy/registry.js';
import { roleForTenant } from '../../../src/platform/tenancy/tenant-key.js';
import { TxUsageError, withTenantTx } from '../../../src/platform/tx/index.js';
import { changesRole } from '../../../src/platform/tx/tx.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';

async function rejection(promise: Promise<unknown>): Promise<Error & { original?: { code?: string } }> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

const denied = /permission denied/;

describe('platform/tenancy cross-tenant isolation (database)', function () {
  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    await provisionTenant({ key: 'beta', name: 'Beta' });
    for (const t of ['alpha', 'beta']) {
      // Created by the migration role after provisioning, like a later migration would.
      await getPool().query(`CREATE TABLE t_${t}.account (id BIGSERIAL PRIMARY KEY, owner TEXT NOT NULL)`);
      await getPool().query(`INSERT INTO t_${t}.account (owner) VALUES ($1)`, [`${t}-owner`]);
    }
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  it('runs tenant transactions as the tenant role', async function () {
    const [row] = await withTenantTx('alpha', (tx) => tx.query<{ role: string }>('SELECT current_user AS role'));
    expect(row.role).to.equal(roleForTenant('alpha'));
  });

  it("reads and writes the tenant's own tables, sequences included", async function () {
    const rows = await withTenantTx('alpha', async (tx) => {
      await tx.execute("INSERT INTO account (owner) VALUES ('second')");
      await tx.execute("UPDATE account SET owner = owner || '!' WHERE owner = 'second'");
      await tx.execute("DELETE FROM account WHERE owner = 'second!'");
      return tx.query<{ owner: string }>('SELECT owner FROM account ORDER BY id');
    });
    expect(rows.map((r) => r.owner)).to.deep.equal(['alpha-owner']);
  });

  it("cannot read or write another tenant's schema", async function () {
    for (const sql of ['SELECT * FROM t_beta.account', "INSERT INTO t_beta.account (owner) VALUES ('x')", 'SELECT * FROM t_beta.tenant_config']) {
      expect((await rejection(withTenantTx('alpha', (tx) => tx.query(sql)))).message, sql).to.match(denied);
    }
  });

  it('cannot read the platform schema (the tenant registry included)', async function () {
    const err = await rejection(withTenantTx('alpha', (tx) => tx.query('SELECT key FROM platform.tenant')));
    expect(err.message).to.match(denied);
  });

  it('cannot read or change its migration history', async function () {
    for (const sql of ['SELECT * FROM schema_migrations', "DELETE FROM schema_migrations WHERE name LIKE '0001%'"]) {
      expect((await rejection(withTenantTx('alpha', (tx) => tx.query(sql)))).message, sql).to.match(denied);
    }
  });

  it('cannot change DDL in its own schema', async function () {
    for (const sql of ['DROP TABLE account', 'CREATE TABLE sneaky (id INT)', 'ALTER TABLE account ADD COLUMN x INT', 'TRUNCATE account']) {
      expect((await rejection(withTenantTx('alpha', (tx) => tx.query(sql)))).message, sql).to.match(/must be owner|permission denied/);
    }
  });

  it('refuses SQL that would leave the tenant role (PostgreSQL checks SET ROLE against the session user)', async function () {
    for (const sql of [
      `SET ROLE "${roleForTenant('beta')}"`,
      'RESET ROLE',
      'select 1; reset all',
      "SELECT set_config('role', 'postgres', true)",
      'SET SESSION AUTHORIZATION DEFAULT'
    ]) {
      const err = await rejection(withTenantTx('alpha', (tx) => tx.query(sql)));
      expect(err, sql).to.be.instanceOf(TxUsageError);
    }
    expect(changesRole('UPDATE app_user SET role = $1 WHERE id = $2')).to.equal(false);
    expect(changesRole('UPDATE app_user\nSET role = $1')).to.equal(false);
  });

  it('a later tenant migration can address the role through fineract_mod.tenant_role, and its REVOKE sticks', async function () {
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../db/migrations');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-migrations-'));
    fs.cpSync(repo, dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'tenant', '0099_append_only.sql'),
      `-- migrate:up
CREATE TABLE ledger_line (id BIGSERIAL PRIMARY KEY, amount NUMERIC(19,6) NOT NULL);
DO $$ BEGIN EXECUTE format('REVOKE UPDATE, DELETE ON ledger_line FROM %I', current_setting('fineract_mod.tenant_role')); END $$;
`
    );
    try {
      await provisionTenant({ key: 'gamma', name: 'Gamma' });
      await migrateTenant('gamma', { migrationsDir: dir });
      await migrateTenant('gamma', { migrationsDir: dir }); // a rerun must not re-grant
      await withTenantTx('gamma', (tx) => tx.execute("INSERT INTO ledger_line (amount) VALUES ('1.5')"));
      const err = await rejection(withTenantTx('gamma', (tx) => tx.execute('DELETE FROM ledger_line')));
      expect(err.message).to.match(denied);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await getPool().query('DROP SCHEMA t_gamma CASCADE');
      await getPool().query("DELETE FROM platform.tenant WHERE key = 'gamma'");
    }
  });

  it('npm run migrate adopts a schema made before S6 (role, grants on existing tables)', async function () {
    await getPool().query('CREATE SCHEMA t_legacy');
    await getPool().query('CREATE TABLE t_legacy.account (id BIGSERIAL PRIMARY KEY)');
    await getPool().query('INSERT INTO t_legacy.account DEFAULT VALUES');
    try {
      await migrateAll();
      const rows = await withTenantTx('legacy', (tx) => tx.query('SELECT id FROM account'));
      expect(rows).to.have.length(1);
      expect((await rejection(withTenantTx('legacy', (tx) => tx.query('SELECT * FROM schema_migrations')))).message).to.match(denied);
    } finally {
      await getPool().query('DROP SCHEMA t_legacy CASCADE');
    }
  });
});

// ---------------------------------------------------------------------------------------------

/** Test-only authenticator: the principal comes from a test header (the real one is covered in test/platform/iam). */
function fakeAuth(req: Request, _res: Response, next: NextFunction): void {
  const tenant = req.get('x-test-principal-tenant');
  if (tenant !== undefined) {
    const principal: Principal = { tenantKey: tenant || null, actorType: tenant ? 'SERVICE' : 'PLATFORM', actorId: 'test', permissions: [] };
    req.principal = principal;
  }
  next();
}

/** A tenant-scoped resource like the ones later slices add: it reads only through withTenantTx. */
function accountsResource() {
  const router = express.Router();
  router.get(
    '/:id',
    route(async (req, res) => {
      const tenant = req.tenant as TenantRecord;
      const rows = await withTenantTx(tenant.key, (tx) => tx.query<{ id: string; owner: string }>('SELECT id, owner FROM account WHERE id = $1', [req.params.id]));
      if (!rows[0]) throw notFound('error.msg.account.id.invalid', `Account with identifier ${req.params.id} does not exist`, Number(req.params.id));
      res.json({ id: Number(rows[0].id), owner: rows[0].owner });
    })
  );
  router.post(
    '/',
    route(async (req, res) => {
      res.json({ resourceIdentifier: (req.tenant as TenantRecord).key });
    })
  );
  return router;
}

describe('platform/tenancy cross-tenant isolation (HTTP)', function () {
  let app: express.Express;
  let betaOnlyId: number;

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    for (const key of ['alpha', 'beta']) {
      await provisionTenant({ key, name: key });
      await getPool().query(`CREATE TABLE t_${key}.account (id BIGINT PRIMARY KEY, owner TEXT NOT NULL)`);
    }
    await getPool().query("INSERT INTO t_alpha.account VALUES (1, 'alpha-owner')");
    await getPool().query("INSERT INTO t_beta.account VALUES (1, 'beta-owner'), (2, 'beta-only')");
    betaOnlyId = 2;
    tenantDirectory.invalidate();

    app = express();
    app.use(express.json());
    app.use('/fineract-provider', createFineractRouter({ resources: [{ path: '/accounts', router: accountsResource() }], authenticator: fakeAuth }));
  });

  afterEach(function () {
    tenantDirectory.invalidate();
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  const get = (path: string, principalTenant?: string) => {
    const r = request(app).get(`/fineract-provider/api/v1${path}`);
    return principalTenant === undefined ? r : r.set('x-test-principal-tenant', principalTenant);
  };

  it('serves the principal tenant, with or without the matching header', async function () {
    const plain = await get('/accounts/1', 'alpha');
    expect(plain.status).to.equal(200);
    expect(plain.body).to.deep.equal({ id: 1, owner: 'alpha-owner' });
    const withHeader = await get('/accounts/1', 'beta').set('Fineract-Platform-TenantId', 'beta');
    expect(withHeader.body).to.deep.equal({ id: 1, owner: 'beta-owner' });
  });

  it("answers 404 for another tenant's ids", async function () {
    const res = await get(`/accounts/${betaOnlyId}`, 'alpha');
    expect(res.status).to.equal(404);
    expect(res.body.userMessageGlobalisationCode).to.equal('error.msg.resource.not.found');
  });

  it('refuses a tenant header (or tenantIdentifier) that does not match the principal: 403', async function () {
    for (const res of [
      await get('/accounts/1', 'alpha').set('Fineract-Platform-TenantId', 'beta'),
      await get('/accounts/1?tenantIdentifier=beta', 'alpha')
    ]) {
      expect(res.status).to.equal(403);
      expect(res.body.httpStatusCode).to.equal('403');
      expect(res.body.userMessageGlobalisationCode).to.equal('error.msg.not.authorized');
    }
  });

  it('never takes the tenant from the header alone: no principal is 401', async function () {
    const res = await get('/accounts/1').set('Fineract-Platform-TenantId', 'alpha');
    expect(res.status).to.equal(401);
    expect(res.body.userMessageGlobalisationCode).to.equal('error.msg.not.authenticated');
  });

  it('refuses platform principals on tenant resources: 403', async function () {
    const res = await get('/accounts/1', '');
    expect(res.status).to.equal(403);
  });

  it('answers 401 invalid tenant for an unknown or closed tenant', async function () {
    const unknown = await get('/accounts/1', 'nobody');
    expect(unknown.status).to.equal(401);
    expect(unknown.body.userMessageGlobalisationCode).to.equal('error.msg.invalid.tenant.identifier');
  });

  it('serves reads but refuses writes for a SUSPENDED tenant', async function () {
    await setTenantStatus('beta', 'SUSPENDED');
    try {
      expect((await get('/accounts/1', 'beta')).status).to.equal(200);
      const write = await request(app).post('/fineract-provider/api/v1/accounts').set('x-test-principal-tenant', 'beta').send({});
      expect(write.status).to.equal(403);
      expect(write.body.userMessageGlobalisationCode).to.equal('validation.msg.domain.rule.violation');
      expect(write.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.tenant.suspended');
    } finally {
      await setTenantStatus('beta', 'ACTIVE');
    }
  });
});

describe('api/fineract tenant resolver (unit)', function () {
  const tenant = (status: TenantRecord['status']): TenantRecord =>
    ({ key: 'alpha', schema: 't_alpha', status } as unknown as TenantRecord);

  async function run(opts: { principal?: Principal; header?: string; method?: string; status?: TenantRecord['status'] | null }) {
    const resolver = resolveTenant({ lookup: async () => (opts.status === null ? undefined : tenant(opts.status ?? 'ACTIVE')) });
    const req = {
      principal: opts.principal,
      method: opts.method ?? 'GET',
      query: {},
      get: (name: string) => (name.toLowerCase() === 'fineract-platform-tenantid' ? opts.header : undefined)
    } as unknown as Request;
    let result: unknown = 'not called';
    await resolver(req, {} as Response, (err?: unknown) => {
      result = err;
    });
    return { err: result as { status?: number; body?: { userMessageGlobalisationCode: string } } | undefined, req };
  }

  const alpha: Principal = { tenantKey: 'alpha', actorType: 'SERVICE', actorId: 's', permissions: [] };

  it('sets req.tenant from the principal', async function () {
    const { err, req } = await run({ principal: alpha });
    expect(err).to.equal(undefined);
    expect(req.tenant?.key).to.equal('alpha');
  });

  it('compares the header exactly (no case folding)', async function () {
    expect((await run({ principal: alpha, header: 'Alpha' })).err?.status).to.equal(403);
    expect((await run({ principal: alpha, header: ' alpha ' })).err).to.equal(undefined);
  });

  it('treats PROVISIONING like unknown', async function () {
    expect((await run({ principal: alpha, status: 'PROVISIONING' })).err?.body?.userMessageGlobalisationCode).to.equal(
      'error.msg.invalid.tenant.identifier'
    );
    expect((await run({ principal: alpha, status: 'CLOSED' })).err?.status).to.equal(401);
    expect((await run({ principal: alpha, status: null })).err?.status).to.equal(401);
  });

  it('lets HEAD and OPTIONS through for SUSPENDED tenants, not PUT or DELETE', async function () {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) expect((await run({ principal: alpha, status: 'SUSPENDED', method })).err).to.equal(undefined);
    for (const method of ['POST', 'PUT', 'DELETE']) expect((await run({ principal: alpha, status: 'SUSPENDED', method })).err?.status).to.equal(403);
  });
});
