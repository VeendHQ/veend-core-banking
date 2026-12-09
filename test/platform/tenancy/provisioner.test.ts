/**
 * S6: tenant registry and provisioning (FR-PLT-01, BR-PLT-01, ADR-003).
 */

import { expect } from 'chai';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import {
  TenantConflictError,
  TenantInputError,
  isValidTimeZone,
  provisionTenant,
  registerTenantSeeder,
  tenantInputProblems
} from '../../../src/platform/tenancy/provisioner.js';
import {
  TenantDirectory,
  TenantStateError,
  canTransition,
  findTenant,
  insertTenant,
  setTenantStatus,
  type TenantRecord
} from '../../../src/platform/tenancy/registry.js';
import { roleForTenant } from '../../../src/platform/tenancy/tenant-key.js';
import { dropAppSchemas, ensureTestDatabase, schemaExists, tableExists } from '../helpers/db.js';

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

const roleExists = async (role: string) => ((await getPool().query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount ?? 0) > 0;

describe('platform/tenancy provisioning', function () {
  before(async function () {
    await ensureTestDatabase();
  });

  beforeEach(async function () {
    await dropAppSchemas(getPool());
    await migratePlatform();
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  it('provisions schema, role, migrations and registry row, ending ACTIVE', async function () {
    const result = await provisionTenant({ key: 'alpha', name: 'Alpha Lender' });
    expect(result.created).to.equal(true);
    expect(result.tenant).to.include({
      key: 'alpha',
      schema: 't_alpha',
      name: 'Alpha Lender',
      type: 'LENDER',
      status: 'ACTIVE',
      timezone: 'Africa/Lagos',
      baseCurrency: 'NGN',
      sandboxOf: null
    });
    expect(await schemaExists(getPool(), 't_alpha')).to.equal(true);
    expect(await tableExists(getPool(), 't_alpha.tenant_config')).to.equal(true);
    expect(await roleExists(roleForTenant('alpha'))).to.equal(true);

    const [role] = (
      await getPool().query('SELECT rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = $1', [
        roleForTenant('alpha')
      ])
    ).rows;
    expect(role).to.deep.equal({ rolcanlogin: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false });
  });

  it('is idempotent: the same request again changes nothing', async function () {
    const first = await provisionTenant({ key: 'alpha', name: 'Alpha Lender', timezone: 'UTC', baseCurrency: 'USD' });
    const again = await provisionTenant({ key: 'alpha', name: '  Alpha Lender ', timezone: 'UTC', baseCurrency: 'USD' });
    expect(again.created).to.equal(false);
    expect(again.tenant).to.deep.equal(first.tenant);
  });

  it('refuses the same key with different attributes', async function () {
    await provisionTenant({ key: 'alpha', name: 'Alpha Lender' });
    const err = await rejection(provisionTenant({ key: 'alpha', name: 'Someone Else', type: 'BANK' }));
    expect(err).to.be.instanceOf(TenantConflictError);
    expect((err as TenantConflictError).fields).to.deep.equal(['name', 'type']);
  });

  it('provisions one tenant once under concurrent requests', async function () {
    const results = await Promise.all(Array.from({ length: 5 }, () => provisionTenant({ key: 'gamma', name: 'Gamma' })));
    expect(results.filter((r) => r.created)).to.have.length(1);
    expect(results.every((r) => r.tenant.status === 'ACTIVE')).to.equal(true);
  });

  it('resumes a provisioning that stopped half-way', async function () {
    await insertTenant({ key: 'delta', name: 'Delta', type: 'LENDER', timezone: 'Africa/Lagos', baseCurrency: 'NGN' });
    expect((await findTenant('delta'))?.status).to.equal('PROVISIONING');
    expect(await schemaExists(getPool(), 't_delta')).to.equal(false);

    const result = await provisionTenant({ key: 'delta', name: 'Delta' });
    expect(result.created).to.equal(false);
    expect(result.tenant.status).to.equal('ACTIVE');
    expect(await tableExists(getPool(), 't_delta.tenant_config')).to.equal(true);
  });

  it('provisions the sandbox twin <key>_sbx when asked', async function () {
    const result = await provisionTenant({ key: 'alpha', name: 'Alpha', type: 'TREASURY', sandbox: true });
    expect(result.sandbox?.tenant).to.include({ key: 'alpha_sbx', sandboxOf: 'alpha', name: 'Alpha (sandbox)', type: 'TREASURY', status: 'ACTIVE' });
    expect(await schemaExists(getPool(), 't_alpha_sbx')).to.equal(true);
    const again = await provisionTenant({ key: 'alpha', name: 'Alpha', type: 'TREASURY', sandbox: true });
    expect([again.created, again.sandbox?.created]).to.deep.equal([false, false]);
  });

  it('keeps the chart-of-accounts template in the tenant config', async function () {
    const result = await provisionTenant({ key: 'alpha', name: 'Alpha', coaTemplate: 'mfb-standard' });
    expect(result.tenant.config).to.deep.equal({ coaTemplate: 'mfb-standard' });
  });

  it('runs registered seeders in a tenant transaction under the tenant role', async function () {
    const seen: Array<{ role: string; path: string; status: string }> = [];
    const unregister = registerTenantSeeder('test-probe', async (tx, tenant: TenantRecord) => {
      const [row] = await tx.query<{ role: string; path: string }>("SELECT current_user AS role, current_setting('search_path') AS path");
      seen.push({ ...row, status: tenant.status });
      await tx.execute("INSERT INTO tenant_config (key, value) VALUES ('seeded', 'true') ON CONFLICT (key) DO NOTHING");
    });
    try {
      await provisionTenant({ key: 'alpha', name: 'Alpha' });
      await provisionTenant({ key: 'alpha', name: 'Alpha' }); // ACTIVE already: seeders do not run again
    } finally {
      unregister();
    }
    expect(seen).to.deep.equal([{ role: roleForTenant('alpha'), path: '"t_alpha", "platform"', status: 'PROVISIONING' }]);
    const { rows } = await getPool().query("SELECT value FROM t_alpha.tenant_config WHERE key = 'seeded'");
    expect(rows[0].value).to.equal(true);
  });

  it('refuses to reprovision a CLOSED tenant', async function () {
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    await setTenantStatus('alpha', 'CLOSED');
    const err = await rejection(provisionTenant({ key: 'alpha', name: 'Alpha' }));
    expect(err).to.be.instanceOf(TenantStateError);
  });

  it('BR-PLT-01: the key and schema never change', async function () {
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    const err = await rejection(getPool().query("UPDATE platform.tenant SET key = 'alpha2', schema = 't_alpha2' WHERE key = 'alpha'"));
    expect(err.message).to.match(/immutable \(BR-PLT-01\)/);
    const bad = await rejection(
      getPool().query("INSERT INTO platform.tenant (key, schema, name) VALUES ('Bad-Key', 't_Bad-Key', 'x')")
    );
    expect(bad.message).to.match(/check constraint/);
    const mismatch = await rejection(getPool().query("INSERT INTO platform.tenant (key, schema, name) VALUES ('zeta', 't_other', 'x')"));
    expect(mismatch.message).to.match(/tenant_schema_from_key/);
  });

  describe('lifecycle', function () {
    it('allows ACTIVE <-> SUSPENDED and either -> CLOSED, nothing out of CLOSED', async function () {
      await provisionTenant({ key: 'alpha', name: 'Alpha' });
      expect((await setTenantStatus('alpha', 'SUSPENDED')).status).to.equal('SUSPENDED');
      expect((await setTenantStatus('alpha', 'SUSPENDED')).status).to.equal('SUSPENDED');
      expect((await setTenantStatus('alpha', 'ACTIVE')).status).to.equal('ACTIVE');
      expect((await setTenantStatus('alpha', 'CLOSED')).status).to.equal('CLOSED');
      const err = await rejection(setTenantStatus('alpha', 'ACTIVE'));
      expect(err).to.be.instanceOf(TenantStateError);
      expect(err.message).to.equal('Tenant "alpha" cannot go from CLOSED to ACTIVE');
      expect(await rejection(setTenantStatus('nobody', 'ACTIVE'))).to.be.instanceOf(TenantStateError);
    });

    it('only the provisioner leaves PROVISIONING', function () {
      expect(canTransition('PROVISIONING', 'ACTIVE')).to.equal(true);
      expect(canTransition('PROVISIONING', 'SUSPENDED')).to.equal(false);
      expect(canTransition('CLOSED', 'ACTIVE')).to.equal(false);
    });
  });
});

describe('platform/tenancy input validation', function () {
  const codes = (input: Record<string, unknown>) => tenantInputProblems(input).map((p) => `${p.parameter}.${p.code}`);

  it('names every problem with Fineract-style codes', function () {
    expect(codes({})).to.deep.equal(['key.cannot.be.blank', 'name.cannot.be.blank']);
    expect(
      codes({ key: 'Alpha', name: 'x'.repeat(101), type: 'BROKER', timezone: '+01:00', baseCurrency: 'XYZ', coaTemplate: 'a b', sandbox: 'yes' })
    ).to.deep.equal([
      'key.does.not.match.regexp',
      'name.exceeds.max.length',
      'type.is.not.one.of.expected.enumerations',
      'timezone.invalid',
      'baseCurrency.is.not.one.of.expected.enumerations',
      'coaTemplate.invalid',
      'sandbox.invalid'
    ]);
    expect(codes({ key: 'a'.repeat(28), name: 'x', sandbox: true })).to.deep.equal(['key.exceeds.max.length']);
    expect(codes({ key: 'a'.repeat(27), name: 'x', sandbox: true })).to.deep.equal([]);
  });

  it('throws TenantInputError from provisionTenant before touching the database', async function () {
    const err = await rejection(provisionTenant({ key: 'x', name: '' }));
    expect(err).to.be.instanceOf(TenantInputError);
    expect((err as TenantInputError).problems.map((p) => p.parameter)).to.deep.equal(['key', 'name']);
  });

  it('accepts IANA zones only', function () {
    expect(isValidTimeZone('Africa/Lagos')).to.equal(true);
    expect(isValidTimeZone('UTC')).to.equal(true);
    expect(isValidTimeZone('America/Argentina/Buenos_Aires')).to.equal(true);
    for (const bad of ['+01:00', 'GMT+1', 'Mars/Olympus', '', 'Africa/Lagos; DROP']) {
      expect(isValidTimeZone(bad), bad).to.equal(false);
    }
  });
});

describe('platform/tenancy TenantDirectory', function () {
  it('caches lookups for the TTL and forgets on invalidate', async function () {
    let now = 0;
    let loads = 0;
    const directory = new TenantDirectory(1000, async () => {
      loads++;
      return undefined;
    }, () => now);
    await directory.get('alpha');
    await directory.get('alpha');
    expect(loads).to.equal(1);
    now = 1001;
    await directory.get('alpha');
    expect(loads).to.equal(2);
    directory.invalidate('alpha');
    await directory.get('alpha');
    expect(loads).to.equal(3);
  });
});
