/**
 * G0 security review (2026-12-09), finding 3: unauthenticated callers cannot make the server hash
 * without limit. Failures are counted per IP; over budget, or with too many hashes running, attempts
 * get 429 before any hashing; if the failure store cannot answer, attempts are refused (fail closed).
 */

import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { createClient, invalidateClientCaches } from '../../../src/platform/iam/clients.js';
import { invalidateGrants } from '../../../src/platform/iam/permissions.js';
import {
  AuthThrottle,
  AuthThrottledError,
  MemoryFailureStore,
  RedisFailureStore,
  authThrottle,
  type FailureStore,
  type ThrottleLimits
} from '../../../src/platform/iam/throttle.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';

const LIMITS: ThrottleLimits = { failureLimit: 3, windowMs: 60_000, maxConcurrent: 2, storeTimeoutMs: 200 };

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

describe('platform/iam throttle (unit)', function () {
  it('refuses an address over its failure budget before hashing', async function () {
    const throttle = new AuthThrottle(new MemoryFailureStore(), LIMITS);
    let hashes = 0;
    const wrong = async () => {
      hashes += 1;
      return false;
    };
    for (let i = 0; i < 3; i++) expect(await throttle.verify('10.0.0.1', wrong)).to.equal(false);
    const err = await rejection(throttle.verify('10.0.0.1', wrong));
    expect(err).to.be.instanceOf(AuthThrottledError);
    expect((err as AuthThrottledError).reason).to.equal('FAILURES');
    expect((err as AuthThrottledError).retryAfterSeconds).to.equal(60);
    expect(hashes).to.equal(3);
    // Other addresses are not affected; successes do not count.
    expect(await throttle.verify('10.0.0.2', async () => true)).to.equal(true);
    for (let i = 0; i < 10; i++) await throttle.verify('10.0.0.3', async () => true);
    expect(await throttle.verify('10.0.0.3', async () => true)).to.equal(true);
  });

  it('opens a new window when the old one ends', async function () {
    let now = 1_000_000;
    const throttle = new AuthThrottle(new MemoryFailureStore(() => now), LIMITS);
    for (let i = 0; i < 3; i++) await throttle.verify('10.0.0.1', async () => false);
    await rejection(throttle.verify('10.0.0.1', async () => false));
    now += 60_001;
    expect(await throttle.verify('10.0.0.1', async () => true)).to.equal(true);
  });

  it('caps the hashes running at once', async function () {
    const throttle = new AuthThrottle(new MemoryFailureStore(), LIMITS);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async () => {
      await gate;
      return true;
    };
    const running = [throttle.verify('a', slow), throttle.verify('b', slow)];
    const err = await rejection(throttle.verify('c', slow));
    expect((err as AuthThrottledError).reason).to.equal('CONCURRENCY');
    release();
    expect(await Promise.all(running)).to.deep.equal([true, true]);
    expect(await throttle.verify('c', async () => true)).to.equal(true);
  });

  it('fails closed when the failure store errors or does not answer in time', async function () {
    let hashes = 0;
    const verify = async () => {
      hashes += 1;
      return true;
    };
    const broken: FailureStore = {
      count: async () => {
        throw new Error('ECONNREFUSED');
      },
      increment: async () => undefined
    };
    const hanging: FailureStore = { count: () => new Promise(() => undefined), increment: async () => undefined };
    for (const store of [broken, hanging]) {
      const err = await rejection(new AuthThrottle(store, LIMITS).verify('10.0.0.1', verify));
      expect((err as AuthThrottledError).reason).to.equal('STORE_UNAVAILABLE');
    }
    expect(hashes).to.equal(0);
  });

  it('keeps counts in Redis with a window set on the first failure', async function () {
    const data = new Map<string, number>();
    const expiries: Array<[string, number]> = [];
    const redis = {
      get: async (k: string) => (data.has(k) ? String(data.get(k)) : null),
      incr: async (k: string) => {
        data.set(k, (data.get(k) ?? 0) + 1);
        return data.get(k)!;
      },
      pExpire: async (k: string, ms: number) => {
        expiries.push([k, ms]);
        return true;
      }
    };
    const store = new RedisFailureStore(redis);
    await store.increment('10.0.0.1', 60_000);
    await store.increment('10.0.0.1', 60_000);
    expect(await store.count('10.0.0.1')).to.equal(2);
    expect(await store.count('10.0.0.9')).to.equal(0);
    expect(expiries).to.deep.equal([['fineract-mod:auth-failures:10.0.0.1', 60_000]]);
  });
});

describe('platform/iam throttle over HTTP (G0 review)', function () {
  const app = express().use(express.json()).use('/fineract-provider', createFineractRouter());
  const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  let secret = '';
  let previous: ThrottleLimits;

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    invalidateClientCaches();
    invalidateGrants();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    secret = (
      await createClient({
        clientId: 'veend',
        name: 'veend-tenant',
        tenantKey: 'alpha',
        roles: ['SERVICE_LENDING'],
        basicUsername: 'veendlender',
        ipAllowlist: ['127.0.0.1/32', '::1/128']
      })
    ).secret;
  });

  beforeEach(function () {
    invalidateClientCaches();
    authThrottle.useStore(new MemoryFailureStore());
    previous = authThrottle.setLimits(LIMITS);
  });

  afterEach(function () {
    authThrottle.setLimits(previous);
    authThrottle.useStore(new MemoryFailureStore());
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  it('answers 429 with Retry-After on the token endpoint, in OAuth2 shape, once the address is over budget', async function () {
    const attempt = (s: string) =>
      request(app).post('/fineract-provider/oauth2/token').type('form').send({ grant_type: 'client_credentials', client_id: 'veend', client_secret: s });
    for (let i = 0; i < 3; i++) expect((await attempt('fmcs_wrong')).status).to.equal(401);
    const refused = await attempt(secret);
    expect(refused.status).to.equal(429);
    expect(refused.headers['retry-after']).to.equal('60');
    expect(refused.body).to.deep.equal({ error: 'invalid_request', error_description: 'Too many authentication attempts. Try again later.' });
  });

  it('answers 429 in Fineract shape for compat Basic and POST /authentication', async function () {
    const api = '/fineract-provider/api/v1';
    for (let i = 0; i < 3; i++) {
      expect((await request(app).get(`${api}/businessdate`).set('Authorization', basic('veendlender', 'wrong'))).status).to.equal(401);
    }
    const basicRes = await request(app).get(`${api}/businessdate`).set('Authorization', basic('veendlender', secret));
    expect(basicRes.status).to.equal(429);
    expect(basicRes.body.userMessageGlobalisationCode).to.equal('error.msg.rate.limit.exceeded');
    expect(basicRes.headers['retry-after']).to.equal('60');
    const signIn = await request(app).post(`${api}/authentication`).send({ username: 'veendlender', password: secret });
    expect(signIn.status).to.equal(429);
  });

  it('does not throttle a caller whose secret was verified in the last minute, nor bearer tokens', async function () {
    const api = '/fineract-provider/api/v1';
    expect((await request(app).get(`${api}/businessdate`).set('Authorization', basic('veendlender', secret))).status).to.equal(200);
    const token = (
      await request(app).post('/fineract-provider/oauth2/token').type('form').send({ grant_type: 'client_credentials', client_id: 'veend', client_secret: secret })
    ).body.access_token as string;
    for (let i = 0; i < 3; i++) await request(app).get(`${api}/businessdate`).set('Authorization', basic('nobody', 'wrong'));
    expect((await request(app).get(`${api}/businessdate`).set('Authorization', basic('veendlender', secret))).status).to.equal(200);
    expect((await request(app).get(`${api}/businessdate`).set('Authorization', `Bearer ${token}`)).status).to.equal(200);
  });

  it('refuses when the failure store is down (fail closed)', async function () {
    authThrottle.useStore({
      count: async () => {
        throw new Error('ECONNREFUSED');
      },
      increment: async () => undefined
    });
    const res = await request(app)
      .post('/fineract-provider/oauth2/token')
      .type('form')
      .send({ grant_type: 'client_credentials', client_id: 'veend', client_secret: secret });
    expect(res.status).to.equal(429);
  });
});
