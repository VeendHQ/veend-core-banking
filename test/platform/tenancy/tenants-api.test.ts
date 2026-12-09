/**
 * S6: `/tenants` [Extension] over HTTP: platform-admin only (a platform client's token since S7),
 * idempotent provisioning, Fineract-shaped results and errors, lifecycle commands.
 */

import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { createClient, invalidateClientCaches } from '../../../src/platform/iam/clients.js';
import { issueAccessToken } from '../../../src/platform/iam/tokens.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { dropAppSchemas, ensureTestDatabase, schemaExists } from '../helpers/db.js';

let TOKEN = '';

function app() {
  const a = express();
  a.use(express.json());
  a.use('/fineract-provider', createFineractRouter());
  return a;
}

describe('api/fineract /tenants [Extension]', function () {
  const api = app();
  const post = (path: string, body?: object) =>
    request(api).post(`/fineract-provider/api/v1/tenants${path}`).set('Authorization', `Bearer ${TOKEN}`).send(body ?? {});
  const get = (path: string) => request(api).get(`/fineract-provider/api/v1/tenants${path}`).set('Authorization', `Bearer ${TOKEN}`);

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    invalidateClientCaches();
    await createClient({ clientId: 'ops-admin', name: 'Operations', scopes: ['PLATFORM_ADMIN'] });
    TOKEN = (await issueAccessToken({ clientId: 'ops-admin', tenantKey: null, scopes: ['PLATFORM_ADMIN'] })).token;
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('platform-admin only', function () {
    it('answers 401 without, or with a wrong, bearer token', async function () {
      for (const auth of [undefined, 'Bearer wrong', `Basic ${Buffer.from('admin:password').toString('base64')}`, `Bearer ${TOKEN} extra`]) {
        const r = request(api).post('/fineract-provider/api/v1/tenants').send({ key: 'omega', name: 'Omega' });
        const res = await (auth ? r.set('Authorization', auth) : r);
        expect(res.status, String(auth)).to.equal(401);
        expect(res.body.userMessageGlobalisationCode).to.equal('error.msg.not.authenticated');
      }
      expect(await schemaExists(getPool(), 't_omega')).to.equal(false);
    });

    it('answers 403 to a platform client without the PLATFORM_ADMIN scope in its token', async function () {
      const narrow = (await issueAccessToken({ clientId: 'ops-admin', tenantKey: null, scopes: [] })).token;
      const res = await request(api).get('/fineract-provider/api/v1/tenants').set('Authorization', `Bearer ${narrow}`);
      expect(res.status).to.equal(403);
    });
  });

  it('provisions a tenant and answers with a CommandProcessingResult', async function () {
    const res = await post('', { key: 'alpha', name: 'Alpha Lender', type: 'LENDER', baseCurrency: 'NGN', sandbox: true });
    expect(res.status).to.equal(200);
    expect(res.body.resourceIdentifier).to.equal('alpha');
    expect(res.body.changes).to.deep.include({
      key: 'alpha',
      name: 'Alpha Lender',
      type: { id: 1, code: 'tenantType.lender', value: 'Lender' },
      status: { id: 300, code: 'tenantStatusType.active', value: 'Active' },
      timezone: 'Africa/Lagos',
      baseCurrency: 'NGN',
      sandboxKey: 'alpha_sbx'
    });
    expect(res.body.changes.createdDate).to.have.length(3);
    expect(await schemaExists(getPool(), 't_alpha')).to.equal(true);
    expect(await schemaExists(getPool(), 't_alpha_sbx')).to.equal(true);
  });

  it('replays the same request without changes', async function () {
    const res = await post('', { key: 'alpha', name: 'Alpha Lender', type: 'LENDER', baseCurrency: 'NGN', sandbox: true });
    expect(res.status).to.equal(200);
    expect(res.body).to.deep.equal({ resourceIdentifier: 'alpha' });
  });

  it('answers 400 with every validation error in Fineract shape', async function () {
    const res = await post('', { key: 'Alpha!', timezone: 'Nowhere/Land' });
    expect(res.status).to.equal(400);
    expect(res.body.userMessageGlobalisationCode).to.equal('validation.msg.validation.errors.exist');
    expect(res.body.errors.map((e: { userMessageGlobalisationCode: string }) => e.userMessageGlobalisationCode)).to.deep.equal([
      'validation.msg.tenant.key.does.not.match.regexp',
      'validation.msg.tenant.name.cannot.be.blank',
      'validation.msg.tenant.timezone.invalid'
    ]);
    expect(res.body.errors[0]).to.include({ parameterName: 'key', value: 'Alpha!' });
  });

  it('answers 403 data integrity for a taken key with different attributes', async function () {
    const res = await post('', { key: 'alpha', name: 'Not Alpha' });
    expect(res.status).to.equal(403);
    expect(res.body.userMessageGlobalisationCode).to.equal('error.msg.tenant.duplicate.key');
    expect(res.body.errors[0].parameterName).to.equal('key');
  });

  it('reads the registry', async function () {
    const one = await get('/alpha');
    expect(one.status).to.equal(200);
    expect(one.body).to.include({ key: 'alpha', name: 'Alpha Lender', baseCurrency: 'NGN' });
    const all = await get('');
    expect(all.body.map((t: { key: string }) => t.key)).to.deep.equal(['alpha', 'alpha_sbx']);
    expect(all.body[1].sandboxOf).to.equal('alpha');
    const missing = await get('/nobody');
    expect(missing.status).to.equal(404);
    expect(missing.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.tenant.key.invalid');
  });

  it('suspends, activates and closes with ?command=', async function () {
    const suspended = await post('/alpha?command=suspend');
    expect(suspended.status).to.equal(200);
    expect(suspended.body).to.deep.equal({
      resourceIdentifier: 'alpha',
      changes: { status: { id: 400, code: 'tenantStatusType.suspended', value: 'Suspended' } }
    });
    expect((await post('/alpha?command=suspend')).body).to.deep.equal({ resourceIdentifier: 'alpha' });
    expect((await post('/alpha?command=activate')).body.changes.status.code).to.equal('tenantStatusType.active');
    expect((await post('/alpha_sbx?command=close')).status).to.equal(200);

    const reopen = await post('/alpha_sbx?command=activate');
    expect(reopen.status).to.equal(403);
    expect(reopen.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.tenant.closed.cannot.be.active');

    const unknown = await post('/alpha?command=delete');
    expect(unknown.status).to.equal(400);
    expect(unknown.body.errors[0].userMessageGlobalisationCode).to.equal('validation.msg.tenant.command.is.not.one.of.expected.enumerations');
    expect((await post('/nobody?command=suspend')).status).to.equal(404);
  });

  it('will not let an admin activate a half-provisioned tenant', async function () {
    await getPool().query("INSERT INTO platform.tenant (key, schema, name) VALUES ('halfway', 't_halfway', 'Halfway')");
    const res = await post('/halfway?command=activate');
    expect(res.status).to.equal(403);
    expect(res.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.tenant.provisioning.cannot.be.active');
  });
});
