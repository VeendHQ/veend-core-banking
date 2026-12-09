/**
 * G10: financial routes are never cached. G11: no x-tag payload "encryption" on financial routes.
 * Runs against the real router; .env.test sets NO_CACHE=no, so the framework's GET cache is active.
 */

import { expect } from 'chai';
import request from 'supertest';
import type { Server } from 'http';
import type { Router } from 'express';
import { createTestServer } from '../helpers.js';
import { FINERACT_API_PATH, isFineractPath } from '../../src/api/fineract/paths.js';

describe('hardening G10/G11: Fineract routes', function () {
  let server: Server;
  let base: string;

  before(async function () {
    const t = await createTestServer();
    server = t.server;
    base = `http://127.0.0.1:${t.port}`;
  });

  after(function (done) {
    server.closeAllConnections();
    server.close(() => done());
  });

  it('recognises paths under /fineract-provider only', function () {
    expect(isFineractPath('/fineract-provider')).to.equal(true);
    expect(isFineractPath('/fineract-provider/api/v1/loans/1?associations=all')).to.equal(true);
    expect(isFineractPath('/FINERACT-PROVIDER/api/v1/clients')).to.equal(true);
    expect(isFineractPath('/fineract-providerx/api')).to.equal(false);
    expect(isFineractPath('/health')).to.equal(false);
    expect(isFineractPath(undefined)).to.equal(false);
  });

  describe('G10: no caching', function () {
    it('sends Cache-Control: no-store on Fineract routes even when the GET cache is on', async function () {
      const res = await request(base).get(`${FINERACT_API_PATH}/loans/1`);
      expect(res.headers['cache-control']).to.contain('no-store');
    });

    it('still lets the framework cache other GET routes (contrast)', async function () {
      const res = await request(base).get('/');
      expect(res.headers['cache-control']).to.match(/^private, max-age=/);
    });

    it('skips the Redis response cache for Fineract paths', async function () {
      const router = (await (await import('../../src/routes/index.js')).default) as Router & {
        _APICache: (req: unknown, res: unknown, next: () => void) => void;
      };
      const fineractReq: Record<string, unknown> = { method: 'GET', originalUrl: `${FINERACT_API_PATH}/loans/1`, url: '/x' };
      let nextCalled = false;
      router._APICache(fineractReq, { set: () => undefined }, () => (nextCalled = true));
      expect(nextCalled).to.equal(true);
      expect(fineractReq.cache).to.equal(undefined);
      expect(fineractReq.cacheKey).to.equal(undefined);
    });
  });

  describe('G11: no x-tag scheme', function () {
    it('does not demand an x-tag on Fineract POSTs', async function () {
      const res = await request(base).post(`${FINERACT_API_PATH}/clients`).send({ firstname: 'A' });
      expect(res.status).to.not.equal(400);
      expect(JSON.stringify(res.body)).to.not.match(/x-tag/i);
    });

    it('does not decrypt or re-encrypt a "secure" body on Fineract POSTs', async function () {
      const res = await request(base)
        .post(`${FINERACT_API_PATH}/clients`)
        .set('x-tag', 'Zm9v')
        .send({ secure: true, secureData: 'deadbeef', truth: 'x' });
      expect(res.status).to.not.equal(400);
      expect(res.headers['x-tag']).to.equal(undefined);
    });

    it('still applies the legacy scheme to framework routes (contrast)', async function () {
      const res = await request(base).post('/not-a-fineract-route').send({});
      expect(res.status).to.equal(400);
      expect(JSON.stringify(res.body)).to.match(/x-tag/);
    });
  });
});
