/**
 * S7: service clients, secrets, permissions and access tokens (BR-PLT-07; security-tenancy §1–2).
 */

import { expect } from 'chai';
import { createHash } from 'node:crypto';
import { SignJWT } from 'jose';
import config from '../../../src/config/index.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import {
  ClientInputError,
  assignRoles,
  authenticateClient,
  createClient,
  dropPreviousSecret,
  findClient,
  invalidateClientCaches,
  ipAllowed,
  rotateSecret,
  setClientActive
} from '../../../src/platform/iam/clients.js';
import { BASELINE_ROLES } from '../../../src/platform/iam/baseline-roles.js';
import { grantsOf, hasPermission, invalidateGrants } from '../../../src/platform/iam/permissions.js';
import { SECRET_PREFIX } from '../../../src/platform/iam/secrets.js';
import { TOKEN_TTL_SECONDS, TokenError, issueAccessToken, verifyAccessToken } from '../../../src/platform/iam/tokens.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

describe('platform/iam permissions (unit)', function () {
  it('applies ALL_FUNCTIONS and ALL_FUNCTIONS_READ like Fineract', function () {
    expect(hasPermission(['CREATE_LOAN'], 'CREATE_LOAN')).to.equal(true);
    expect(hasPermission(['CREATE_LOAN'], 'APPROVE_LOAN')).to.equal(false);
    expect(hasPermission(['ALL_FUNCTIONS'], 'APPROVE_LOAN')).to.equal(true);
    expect(hasPermission(['ALL_FUNCTIONS_READ'], 'READ_LOAN')).to.equal(true);
    expect(hasPermission(['ALL_FUNCTIONS_READ'], 'APPROVE_LOAN')).to.equal(false);
    expect(hasPermission([], 'READ_LOAN')).to.equal(false);
  });

  it('matches client IPs against CIDR allow-lists, IPv4-mapped IPv6 included', function () {
    expect(ipAllowed('10.1.2.3', null)).to.equal(true);
    expect(ipAllowed('10.1.2.3', ['10.0.0.0/8'])).to.equal(true);
    expect(ipAllowed('::ffff:10.1.2.3', ['10.0.0.0/8'])).to.equal(true);
    expect(ipAllowed('11.1.2.3', ['10.0.0.0/8'])).to.equal(false);
    expect(ipAllowed('2001:db8::1', ['2001:db8::/32'])).to.equal(true);
    expect(ipAllowed('2001:db9::1', ['2001:db8::/32', '10.0.0.0/8'])).to.equal(false);
    expect(ipAllowed(undefined, ['10.0.0.0/8'])).to.equal(false);
    expect(ipAllowed('not-an-ip', ['0.0.0.0/0'])).to.equal(false);
  });
});

describe('platform/iam service clients and roles', function () {
  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    invalidateClientCaches();
    invalidateGrants();
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  it('seeds the permission catalogue and the baseline roles at provisioning', async function () {
    const { rows } = await getPool().query<{ n: string }>('SELECT count(*) AS n FROM t_alpha.permission');
    expect(Number(rows[0].n)).to.be.greaterThan(100);
    const codes = (await getPool().query<{ code: string }>("SELECT code FROM t_alpha.permission WHERE entity = 'LOAN' ORDER BY code")).rows.map((r) => r.code);
    expect(codes).to.include.members(['READ_LOAN', 'APPROVE_LOAN', 'APPROVE_LOAN_CHECKER', 'REPAYMENT_LOAN', 'ADJUST_LOAN']);
    const roles = (await getPool().query<{ name: string }>('SELECT name FROM t_alpha.role ORDER BY name')).rows.map((r) => r.name);
    expect(roles).to.deep.equal(BASELINE_ROLES.map((r) => r.name).sort());
  });

  it('keeps the permission catalogue read-only for application code', async function () {
    const { withTenantTx } = await import('../../../src/platform/tx/index.js');
    const err = await rejection(withTenantTx('alpha', (tx) => tx.execute("INSERT INTO permission (code, \"grouping\") VALUES ('X', 'y')")));
    expect(err.message).to.match(/permission denied/);
  });

  it('creates a tenant client with roles; the secret is shown once and stored as argon2id only', async function () {
    const { client, secret } = await createClient({ clientId: 'lending', name: 'Lending', tenantKey: 'alpha', roles: ['SERVICE_LENDING'] });
    expect(client).to.include({ clientId: 'lending', tenantKey: 'alpha', active: true });
    expect(secret.startsWith(SECRET_PREFIX)).to.equal(true);
    expect(secret.length).to.be.greaterThan(40);
    const { rows } = await getPool().query<{ secret_hashes: string[] }>("SELECT secret_hashes FROM platform.oauth_client WHERE client_id = 'lending'");
    expect(rows[0].secret_hashes).to.have.length(1);
    expect(rows[0].secret_hashes[0]).to.match(/^\$argon2id\$/);
    expect(JSON.stringify(rows)).to.not.contain(secret);

    expect(await authenticateClient({ clientId: 'lending', secret })).to.include({ clientId: 'lending' });
    expect(await authenticateClient({ clientId: 'lending', secret: secret + 'x' })).to.equal(undefined);
    expect(await authenticateClient({ clientId: 'nobody', secret })).to.equal(undefined);

    const grants = await grantsOf('alpha', 'SERVICE', 'lending');
    expect(grants.roles.map((r) => r.name)).to.deep.equal(['SERVICE_LENDING']);
    expect(grants.permissions).to.include.members(['APPROVE_LOAN', 'ALL_FUNCTIONS_READ']);
  });

  it('refuses bad client definitions', async function () {
    const cases: Array<[Parameters<typeof createClient>[0], RegExp]> = [
      [{ clientId: 'X', name: 'n', tenantKey: 'alpha' }, /client id/],
      [{ clientId: 'plat', name: 'n' }, /at least one scope/],
      [{ clientId: 'plat', name: 'n', scopes: ['ROOT'] }, /unknown scope/],
      [{ clientId: 'plat', name: 'n', scopes: ['PLATFORM_ADMIN'], basicUsername: 'plat' }, /tenant clients only/],
      [{ clientId: 'basic1', name: 'n', tenantKey: 'alpha', basicUsername: 'basic1' }, /IP allow-list/],
      [{ clientId: 'basic1', name: 'n', tenantKey: 'alpha', basicUsername: 'basic1', ipAllowlist: ['10.0.0.0/33'] }, /invalid CIDR/],
      [{ clientId: 'ghost', name: 'n', tenantKey: 'nobody' }, /does not exist/],
      [{ clientId: 'norole', name: 'n', tenantKey: 'alpha', roles: ['NO_SUCH_ROLE'] }, /no role NO_SUCH_ROLE/]
    ];
    for (const [input, message] of cases) {
      const err = await rejection(createClient(input));
      expect(err, JSON.stringify(input)).to.be.instanceOf(ClientInputError);
      expect(err.message).to.match(message);
    }
    expect(await findClient('norole')).to.equal(undefined); // rolled back when the role was missing
  });

  it('rotates with two valid secrets, then drops the previous one (BR-PLT-07)', async function () {
    const { secret: first } = await createClient({ clientId: 'rotating', name: 'R', tenantKey: 'alpha' });
    const second = await rotateSecret('rotating');
    expect(await authenticateClient({ clientId: 'rotating', secret: first })).to.not.equal(undefined);
    expect(await authenticateClient({ clientId: 'rotating', secret: second })).to.not.equal(undefined);
    await dropPreviousSecret('rotating');
    expect(await authenticateClient({ clientId: 'rotating', secret: first })).to.equal(undefined);
    expect(await authenticateClient({ clientId: 'rotating', secret: second })).to.not.equal(undefined);
  });

  it('authenticates Basic usernames only from allow-listed IPs', async function () {
    const { secret } = await createClient({
      clientId: 'veend',
      name: 'veend-tenant',
      tenantKey: 'alpha',
      basicUsername: 'veendlender',
      ipAllowlist: ['10.0.0.0/8']
    });
    expect(await authenticateClient({ basicUsername: 'veendlender', secret, ip: '10.9.9.9' })).to.include({ clientId: 'veend' });
    expect(await authenticateClient({ basicUsername: 'veendlender', secret, ip: '192.168.0.1' })).to.equal(undefined);
    expect(await authenticateClient({ basicUsername: 'veendlender', secret })).to.equal(undefined);
    // The client id is not a Basic username.
    expect(await authenticateClient({ basicUsername: 'veend', secret, ip: '10.9.9.9' })).to.equal(undefined);
  });

  it('stops authenticating a deactivated client', async function () {
    const { secret } = await createClient({ clientId: 'retired', name: 'R', tenantKey: 'alpha' });
    await setClientActive('retired', false);
    expect(await authenticateClient({ clientId: 'retired', secret })).to.equal(undefined);
    await setClientActive('retired', true);
    expect(await authenticateClient({ clientId: 'retired', secret })).to.not.equal(undefined);
  });

  it('assigns roles idempotently, and disabled roles grant nothing', async function () {
    await createClient({ clientId: 'auditor', name: 'A', tenantKey: 'alpha' });
    await assignRoles('auditor', ['AUDITOR']);
    await assignRoles('auditor', ['AUDITOR']);
    invalidateGrants();
    expect((await grantsOf('alpha', 'SERVICE', 'auditor')).permissions).to.deep.equal(['ALL_FUNCTIONS_READ']);
    await getPool().query("UPDATE t_alpha.role SET disabled = true WHERE name = 'AUDITOR'");
    invalidateGrants();
    expect((await grantsOf('alpha', 'SERVICE', 'auditor')).permissions).to.deep.equal([]);
    await getPool().query("UPDATE t_alpha.role SET disabled = false WHERE name = 'AUDITOR'");
    invalidateGrants();
  });
});

describe('platform/iam access tokens (BR-PLT-07)', function () {
  const KEY = 'test-signing-key-0123456789-abcdefghijklmnop';
  const OLD_KEY = 'old-signing-key-0123456789-abcdefghijklmnopq';
  const saved = { ...config.auth };
  const kid = (k: string) => createHash('sha256').update(k).digest('hex').slice(0, 16);
  const enc = (k: string) => new TextEncoder().encode(k);

  before(function () {
    config.auth.tokenSigningKey = KEY;
    config.auth.previousTokenSigningKey = OLD_KEY;
  });

  after(function () {
    Object.assign(config.auth, saved);
  });

  const forge = (opts: { key?: string; kidOf?: string; alg?: string; typ?: string; iss?: string; aud?: string; exp?: number; claims?: Record<string, unknown> }) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ client_id: 'c1', tenant: 'alpha', ...(opts.claims ?? {}) })
      .setProtectedHeader({ alg: opts.alg ?? 'HS256', typ: opts.typ ?? 'at+jwt', kid: kid(opts.kidOf ?? opts.key ?? KEY) })
      .setIssuer(opts.iss ?? 'fineract-mod')
      .setAudience(opts.aud ?? 'fineract-mod')
      .setSubject('c1')
      .setIssuedAt(now - 5)
      .setExpirationTime(opts.exp ?? now + 60)
      .sign(enc(opts.key ?? KEY));
  };

  it('issues 10-minute tokens and verifies them', async function () {
    const { token, expiresIn } = await issueAccessToken({ clientId: 'c1', tenantKey: 'alpha', scopes: [] });
    expect(expiresIn).to.equal(TOKEN_TTL_SECONDS).and.to.equal(600);
    expect(await verifyAccessToken(token)).to.deep.equal({ clientId: 'c1', tenantKey: 'alpha', scopes: [] });
    const [header, payload] = token.split('.').slice(0, 2).map((p) => JSON.parse(Buffer.from(p, 'base64url').toString()));
    expect(header).to.deep.equal({ alg: 'HS256', typ: 'at+jwt', kid: kid(KEY) });
    expect(payload.exp - payload.iat).to.equal(600);
    const platform = await issueAccessToken({ clientId: 'ops', tenantKey: null, scopes: ['PLATFORM_ADMIN'] });
    expect(await verifyAccessToken(platform.token)).to.deep.equal({ clientId: 'ops', tenantKey: null, scopes: ['PLATFORM_ADMIN'] });
  });

  it('accepts the previous key during a rotation', async function () {
    expect((await verifyAccessToken(await forge({ key: OLD_KEY }))).clientId).to.equal('c1');
  });

  it('refuses tampered, expired, foreign, unsigned and confused tokens', async function () {
    const good = (await issueAccessToken({ clientId: 'c1', tenantKey: 'alpha', scopes: [] })).token;
    const [h, p, sig] = good.split('.');
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    const tampered = [h, Buffer.from(JSON.stringify({ ...payload, tenant: 'beta' })).toString('base64url'), sig].join('.');
    const unsigned = [Buffer.from(JSON.stringify({ alg: 'none', typ: 'at+jwt' })).toString('base64url'), p, ''].join('.');
    const now = Math.floor(Date.now() / 1000);

    const bad: Record<string, string | Promise<string>> = {
      tampered,
      unsigned,
      expired: forge({ exp: now - 60 }),
      'wrong key': forge({ key: 'some-other-key-0123456789-abcdefghijklmnopq', kidOf: KEY }),
      'unknown kid': forge({ key: 'some-other-key-0123456789-abcdefghijklmnopq' }),
      'wrong issuer': forge({ iss: 'someone-else' }),
      'wrong audience': forge({ aud: 'fineract' }),
      'wrong type': forge({ typ: 'JWT' }),
      'HS512 not HS256': forge({ alg: 'HS512' }),
      'client_id differs from sub': forge({ claims: { client_id: 'c2' } }),
      'tenant not a string': forge({ claims: { tenant: 7 } }),
      garbage: 'not.a.token'
    };
    for (const [name, token] of Object.entries(bad)) {
      const err = await rejection(verifyAccessToken(await token));
      expect(err, name).to.be.instanceOf(TokenError);
    }
  });

  it('refuses to start in production without a signing key', async function () {
    const { assertTokenKeysConfigured } = await import('../../../src/platform/iam/tokens.js');
    const env = config.env;
    config.auth.tokenSigningKey = undefined;
    config.env = 'production';
    try {
      expect(() => assertTokenKeysConfigured()).to.throw(/AUTH_TOKEN_SIGNING_KEY is required/);
    } finally {
      config.env = env;
      config.auth.tokenSigningKey = KEY;
    }
  });
});
