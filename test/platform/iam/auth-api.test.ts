/**
 * S7 acceptance over HTTP: the OAuth2 token endpoint, Fineract's `/authentication` and `/userdetails`,
 * and the route-table test: every Fineract route answers 401 without credentials and 403 without the
 * right permission (roadmap P0 "IAM").
 */

import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { describeAccess, type RouteSpec } from '../../../src/api/fineract/access.js';
import { FINERACT_RESOURCES } from '../../../src/api/fineract/resources.js';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { createClient, invalidateClientCaches, setClientActive } from '../../../src/platform/iam/clients.js';
import { invalidateGrants } from '../../../src/platform/iam/permissions.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { setTenantStatus, tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';

const API = '/fineract-provider/api/v1';
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

describe('api/fineract authentication (S7)', function () {
  const app = express().use(express.json()).use('/fineract-provider', createFineractRouter());
  const secrets: Record<string, string> = {};

  async function token(clientId: string, extra: Record<string, string> = {}) {
    const res = await request(app)
      .post('/fineract-provider/oauth2/token')
      .set('Authorization', basic(clientId, secrets[clientId]))
      .type('form')
      .send({ grant_type: 'client_credentials', ...extra });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    return res.body.access_token as string;
  }

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    invalidateClientCaches();
    invalidateGrants();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    await provisionTenant({ key: 'beta', name: 'Beta' });
    const make = async (input: Parameters<typeof createClient>[0]) => {
      secrets[input.clientId] = (await createClient(input)).secret;
    };
    await make({ clientId: 'lending', name: 'Lending', tenantKey: 'alpha', roles: ['SERVICE_LENDING'] });
    await make({ clientId: 'bare', name: 'No roles', tenantKey: 'alpha' });
    await make({ clientId: 'ops', name: 'Operations', scopes: ['PLATFORM_ADMIN'] });
    await make({ clientId: 'veend', name: 'veend-tenant', tenantKey: 'alpha', roles: ['SERVICE_LENDING'], basicUsername: 'veendlender', ipAllowlist: ['127.0.0.1/32', '::1/128'] });
    await make({ clientId: 'faraway', name: 'Elsewhere', tenantKey: 'alpha', basicUsername: 'faraway', ipAllowlist: ['10.0.0.0/8'] });
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('POST /oauth2/token (client credentials)', function () {
    const post = () => request(app).post('/fineract-provider/oauth2/token');

    it('issues a 10-minute bearer token, never cached', async function () {
      const res = await post().set('Authorization', basic('lending', secrets.lending)).type('form').send({ grant_type: 'client_credentials' });
      expect(res.status).to.equal(200);
      expect(res.headers['cache-control']).to.match(/no-store/);
      expect(res.body).to.include({ token_type: 'Bearer', expires_in: 600 });
      expect(res.body.access_token.split('.')).to.have.length(3);
      expect(res.body).to.not.have.property('scope');
    });

    it('accepts client_id and client_secret in the body (form or JSON)', async function () {
      const form = await post().type('form').send({ grant_type: 'client_credentials', client_id: 'lending', client_secret: secrets.lending });
      expect(form.status).to.equal(200);
      const json = await post().send({ grant_type: 'client_credentials', client_id: 'lending', client_secret: secrets.lending });
      expect(json.status).to.equal(200);
    });

    it('answers OAuth2 errors in OAuth2 shape', async function () {
      const wrong = await post().set('Authorization', basic('lending', 'nope')).type('form').send({ grant_type: 'client_credentials' });
      expect(wrong.status).to.equal(401);
      expect(wrong.body.error).to.equal('invalid_client');
      expect(wrong.headers['www-authenticate']).to.match(/^Basic/);

      const none = await post().type('form').send({ grant_type: 'client_credentials' });
      expect([none.status, none.body.error]).to.deep.equal([401, 'invalid_client']);

      const grant = await post().set('Authorization', basic('lending', secrets.lending)).type('form').send({ grant_type: 'password' });
      expect([grant.status, grant.body.error]).to.deep.equal([400, 'unsupported_grant_type']);

      const both = await post()
        .set('Authorization', basic('lending', secrets.lending))
        .type('form')
        .send({ grant_type: 'client_credentials', client_id: 'lending', client_secret: secrets.lending });
      expect([both.status, both.body.error]).to.deep.equal([400, 'invalid_request']);

      const scope = await post().set('Authorization', basic('lending', secrets.lending)).type('form').send({ grant_type: 'client_credentials', scope: 'PLATFORM_ADMIN' });
      expect([scope.status, scope.body.error]).to.deep.equal([400, 'invalid_scope']);
    });

    it('gives platform clients their scopes, narrowed on request', async function () {
      const all = await post().set('Authorization', basic('ops', secrets.ops)).type('form').send({ grant_type: 'client_credentials' });
      expect(all.body.scope).to.equal('PLATFORM_ADMIN');
      const more = await post().set('Authorization', basic('ops', secrets.ops)).type('form').send({ grant_type: 'client_credentials', scope: 'PLATFORM_ADMIN ROOT' });
      expect(more.body.error).to.equal('invalid_scope');
    });

    it('enforces the IP allow-list for token requests too', async function () {
      const res = await post().set('Authorization', basic('faraway', secrets.faraway)).type('form').send({ grant_type: 'client_credentials' });
      expect(res.status).to.equal(401);
    });

    it('refuses clients of a tenant that is not serving', async function () {
      // CLOSED is final, so use a tenant of its own.
      await provisionTenant({ key: 'gamma', name: 'Gamma' });
      const { secret } = await createClient({ clientId: 'gamma-svc', name: 'G', tenantKey: 'gamma' });
      await setTenantStatus('gamma', 'CLOSED');
      tenantDirectory.invalidate();
      const res = await post().set('Authorization', basic('gamma-svc', secret)).type('form').send({ grant_type: 'client_credentials' });
      expect([res.status, res.body.error]).to.deep.equal([400, 'unauthorized_client']);
    });
  });

  describe('Bearer tokens on the Fineract API', function () {
    it('GET /userdetails shows the principal, its roles and permissions', async function () {
      const res = await request(app).get(`${API}/userdetails`).set('Authorization', `Bearer ${await token('lending')}`);
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ username: 'lending', authenticated: true, shouldRenewPassword: false, isTwoFactorAuthenticationRequired: false });
      expect(res.body.roles.map((r: { name: string }) => r.name)).to.deep.equal(['SERVICE_LENDING']);
      expect(res.body.permissions).to.include('APPROVE_LOAN');
    });

    it('rejects a token whose tenant header names another tenant: 403', async function () {
      const res = await request(app).get(`${API}/userdetails`).set('Authorization', `Bearer ${await token('lending')}`).set('Fineract-Platform-TenantId', 'beta');
      expect(res.status).to.equal(403);
    });

    it('rejects malformed or forged tokens: 401', async function () {
      for (const auth of ['Bearer abc.def.ghi', 'Bearer', 'Token xyz', 'Bearer a b']) {
        const res = await request(app).get(`${API}/userdetails`).set('Authorization', auth);
        expect(res.status, auth).to.equal(401);
        expect(res.body.userMessageGlobalisationCode).to.equal('error.msg.not.authenticated');
      }
    });

    it("stops honouring a deactivated client's tokens", async function () {
      const t = await token('bare');
      expect((await request(app).get(`${API}/userdetails`).set('Authorization', `Bearer ${t}`)).status).to.equal(200);
      await setClientActive('bare', false);
      try {
        expect((await request(app).get(`${API}/userdetails`).set('Authorization', `Bearer ${t}`)).status).to.equal(401);
      } finally {
        await setClientActive('bare', true);
      }
    });
  });

  describe('POST /authentication and Basic (Fineract compat)', function () {
    it('answers like Fineract, with the key to send as Basic', async function () {
      const res = await request(app).post(`${API}/authentication`).set('Fineract-Platform-TenantId', 'alpha').send({ username: 'veendlender', password: secrets.veend });
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ username: 'veendlender', authenticated: true });
      expect(res.body.base64EncodedAuthenticationKey).to.equal(Buffer.from(`veendlender:${secrets.veend}`).toString('base64'));
      expect(res.body.permissions).to.include('REPAYMENT_LOAN');
      expect(res.body.roles[0]).to.include({ name: 'SERVICE_LENDING' });

      const followUp = await request(app)
        .get(`${API}/userdetails`)
        .set('Authorization', `Basic ${res.body.base64EncodedAuthenticationKey}`)
        .set('Fineract-Platform-TenantId', 'alpha');
      expect(followUp.status).to.equal(200);
      expect(followUp.body.username).to.equal('veendlender');
    });

    it('refuses wrong credentials (401), missing fields (400) and another tenant (403)', async function () {
      const wrong = await request(app).post(`${API}/authentication`).send({ username: 'veendlender', password: 'nope' });
      expect([wrong.status, wrong.body.userMessageGlobalisationCode]).to.deep.equal([401, 'error.msg.not.authenticated']);
      const missing = await request(app).post(`${API}/authentication`).send({ username: 'veendlender' });
      expect(missing.status).to.equal(400);
      expect(missing.body.errors[0].userMessageGlobalisationCode).to.equal('validation.msg.authentication.password.cannot.be.blank');
      const other = await request(app).post(`${API}/authentication`).set('Fineract-Platform-TenantId', 'beta').send({ username: 'veendlender', password: secrets.veend });
      expect(other.status).to.equal(403);
    });

    it('allows Basic only for allow-listed usernames from allow-listed IPs', async function () {
      // OAuth2-only client (no Basic username): its id and secret do not work as Basic.
      expect((await request(app).get(`${API}/userdetails`).set('Authorization', basic('lending', secrets.lending))).status).to.equal(401);
      // Basic client calling from outside its allow-list.
      expect((await request(app).post(`${API}/authentication`).send({ username: 'faraway', password: secrets.faraway })).status).to.equal(401);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('route table: 401 and 403 on every route', function () {
    const routes: Array<{ resource: string; scope: string; spec: RouteSpec }> = FINERACT_RESOURCES.flatMap((r) =>
      (r.routes ?? []).map((spec) => ({ resource: r.path, scope: r.scope ?? 'tenant', spec }))
    );
    const url = (resource: string, path: string) => `${API}${resource}${path === '/' ? '' : path.replace(/:[A-Za-z]+/g, 'alpha')}`;
    const call = (method: string, u: string) => (request(app) as unknown as Record<string, (u: string) => request.Test>)[method](u);

    it('every production resource declares its routes (no bare routers)', function () {
      for (const resource of FINERACT_RESOURCES) {
        expect(resource.router, resource.path).to.equal(undefined);
        expect(resource.routes?.length, resource.path).to.be.greaterThan(0);
      }
    });

    it('401 without credentials, except public routes', async function () {
      for (const { resource, spec } of routes) {
        const res = await call(spec.method, url(resource, spec.path));
        const label = `${spec.method.toUpperCase()} ${resource}${spec.path} (${describeAccess(spec.access)})`;
        if (spec.access === 'public') expect(res.status, label).to.not.equal(401);
        else expect(res.status, label).to.equal(401);
      }
    });

    it('403 for a tenant caller without the permission, and for tenant callers on platform-admin routes', async function () {
      const t = await token('bare'); // alpha client, no roles
      for (const { resource, spec } of routes) {
        if (spec.access === 'public' || spec.access === 'authenticated') continue;
        const res = await call(spec.method, url(resource, spec.path)).set('Authorization', `Bearer ${t}`);
        expect(res.status, `${spec.method.toUpperCase()} ${resource}${spec.path}`).to.equal(403);
      }
    });

    it('403 for platform callers on tenant routes', async function () {
      const t = await token('ops');
      for (const { resource, scope, spec } of routes) {
        if (scope !== 'tenant') continue;
        const res = await call(spec.method, url(resource, spec.path)).set('Authorization', `Bearer ${t}`);
        expect(res.status, `${spec.method.toUpperCase()} ${resource}${spec.path}`).to.equal(403);
      }
    });

    it('lets authorised callers through', async function () {
      const ops = await token('ops');
      for (const { resource, spec } of routes.filter((r) => r.spec.access === 'platformAdmin' && r.spec.method === 'get')) {
        const res = await call(spec.method, url(resource, spec.path)).set('Authorization', `Bearer ${ops}`);
        expect(res.status, `${resource}${spec.path}`).to.be.oneOf([200, 404]);
      }
    });
  });
});
