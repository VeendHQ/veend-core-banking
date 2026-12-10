/**
 * S5 acceptance: error bodies and status codes match Fineract for 400/403/404/409 (roadmap P0 "S5"),
 * through the real middleware chain; actuator probes at Fineract's paths.
 */

import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createFineractRouter, route, FINERACT_MAX_BODY_BYTES } from '../../../src/api/fineract/router.js';
import { fineractErrorHandler, RESOURCE_LOCAL } from '../../../src/api/fineract/error-handler.js';
import { domainRuleViolation, notFound } from '../../../src/api/fineract/errors.js';
import { FineractRequest } from '../../../src/api/fineract/validation.js';
import { commandProcessingResult } from '../../../src/api/fineract/serializers.js';
import { TxConflictError, TxTimeoutError } from '../../../src/platform/tx/errors.js';
import { createTestServer } from '../../helpers.js';
import routerPromise from '../../../src/routes/index.js';

const ERROR_KEYS = ['developerMessage', 'httpStatusCode', 'defaultUserMessage', 'userMessageGlobalisationCode'];

/** A stand-in resource that fails the way later slices will. */
function probeResource() {
  const router = express.Router();
  router.post(
    '/',
    route(async (req, res) => {
      const body = new FineractRequest(req.body as Record<string, unknown>);
      const date = body.date('transactionDate');
      const value = body.decimal('transactionAmount');
      body.parameter('probe', 'note', (req.body as { note?: unknown }).note).notBlank();
      body.throwIfErrors();
      res.json(commandProcessingResult({ resourceId: 1, changes: { transactionDate: date, transactionAmount: value } }));
    })
  );
  router.get(
    '/:id',
    route(async (req) => {
      throw notFound('error.msg.probe.id.invalid', `Probe with identifier ${req.params.id} does not exist`, Number(req.params.id));
    })
  );
  router.post(
    '/:id',
    route(async (req) => {
      if (req.query.command === 'close') throw domainRuleViolation('error.msg.probe.already.closed', 'The probe is already closed.');
      if (req.query.command === 'lock') throw new TxConflictError('LOCK_TIMEOUT', 'lock timeout');
      if (req.query.command === 'slow') throw new TxTimeoutError('statement timeout');
      if (req.query.command === 'zod') {
        z.object({ name: z.string().max(3) }).parse(req.body);
      }
      throw new Error('database password is hunter2');
    })
  );
  router.put('/:id', (req, res, next) => {
    res.locals[RESOURCE_LOCAL] = 'probe';
    try {
      z.object({ officeId: z.number().int().positive() }).parse(req.body);
      res.json({});
    } catch (err) {
      next(err);
    }
  });
  return router;
}

function app(readinessUp = true) {
  const a = express();
  a.use(express.json({ limit: '50mb' }));
  a.use(
    '/fineract-provider',
    createFineractRouter({
      // Error-shape probes: no tenant needed (tenant resolution has its own suite, test/platform/tenancy).
      resources: [{ path: '/probes', router: probeResource(), scope: 'platform' }],
      actuator: { readiness: async () => ({ ready: readinessUp }) }
    })
  );
  a.use('/fineract-provider', fineractErrorHandler);
  return a;
}

function expectFineractError(body: Record<string, unknown>, status: number, code: string): void {
  expect(body).to.include.keys(ERROR_KEYS);
  expect(body.httpStatusCode).to.equal(String(status));
  expect(body.userMessageGlobalisationCode).to.equal(code);
}

describe('api/fineract: router (S5 acceptance)', function () {
  describe('errors in Fineract shape', function () {
    it('400: validation errors, all collected', async function () {
      const res = await request(app()).post('/fineract-provider/api/v1/probes').send({ transactionDate: '28 October 2026', transactionAmount: 'x' });
      expect(res.status).to.equal(400);
      expectFineractError(res.body, 400, 'validation.msg.validation.errors.exist');
      expect(res.body.errors.map((e: { userMessageGlobalisationCode: string }) => e.userMessageGlobalisationCode)).to.deep.equal([
        'validation.msg.missing.dateFormat.parameter',
        'validation.msg.missing.locale.parameter',
        'validation.msg.probe.note.cannot.be.blank'
      ]);
    });

    it('200: a valid write returns CommandProcessingResult with parsed values', async function () {
      const res = await request(app())
        .post('/fineract-provider/api/v1/probes')
        .send({ dateFormat: 'dd MMMM yyyy', locale: 'en', transactionDate: '28 October 2026', transactionAmount: '15,500', note: 'ok' });
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ resourceId: 1, changes: { transactionDate: '2026-10-28', transactionAmount: '15500' } });
    });

    it('400: zod errors from a route become Fineract parameter errors for its resource', async function () {
      const res = await request(app()).put('/fineract-provider/api/v1/probes/1').send({ officeId: 0 });
      expect(res.status).to.equal(400);
      expect(res.body.errors[0]).to.deep.include({
        parameterName: 'officeId',
        userMessageGlobalisationCode: 'validation.msg.probe.officeId.not.greater.than.zero'
      });
    });

    it('400: malformed JSON', async function () {
      const res = await request(app()).post('/fineract-provider/api/v1/probes').set('Content-Type', 'application/json').send('{"a":');
      expect(res.status).to.equal(400);
      expectFineractError(res.body, 400, 'error.msg.invalid.request.body');
    });

    it('403: business-rule violation', async function () {
      const res = await request(app()).post('/fineract-provider/api/v1/probes/1?command=close').send({});
      expect(res.status).to.equal(403);
      expectFineractError(res.body, 403, 'validation.msg.domain.rule.violation');
      expect(res.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.probe.already.closed');
    });

    it('404: unknown id, unknown resource, out-of-scope resource, outside /api/v1', async function () {
      const a = app();
      const byId = await request(a).get('/fineract-provider/api/v1/probes/7');
      expect(byId.status).to.equal(404);
      expectFineractError(byId.body, 404, 'error.msg.resource.not.found');
      expect(byId.body.errors[0]).to.deep.include({ userMessageGlobalisationCode: 'error.msg.probe.id.invalid', parameterName: 'id' });

      for (const path of ['/fineract-provider/api/v1/nothing', '/fineract-provider/api/v1/groups', '/fineract-provider/somewhere']) {
        const res = await request(a).get(path);
        expect(res.status, path).to.equal(404);
        expectFineractError(res.body, 404, 'error.msg.resource.not.found');
      }
    });

    it('409: lock conflict, retryable', async function () {
      const res = await request(app()).post('/fineract-provider/api/v1/probes/1?command=lock').send({});
      expect(res.status).to.equal(409);
      expectFineractError(res.body, 409, 'error.msg.platform.service.unknown.conflict');
    });

    it('503: statement timeout', async function () {
      const res = await request(app()).post('/fineract-provider/api/v1/probes/1?command=slow').send({});
      expect(res.status).to.equal(503);
      expectFineractError(res.body, 503, 'error.msg.platform.service.unavailable');
    });

    it('500: unexpected errors reveal nothing', async function () {
      const res = await request(app()).post('/fineract-provider/api/v1/probes/1?command=boom').send({});
      expect(res.status).to.equal(500);
      expectFineractError(res.body, 500, 'error.msg.platform.server.side.error');
      expect(JSON.stringify(res.body)).to.not.include('hunter2');
    });

    it('413: body above the limit', async function () {
      const res = await request(app())
        .post('/fineract-provider/api/v1/probes')
        .send({ note: 'x'.repeat(FINERACT_MAX_BODY_BYTES) });
      expect(res.status).to.equal(413);
      expectFineractError(res.body, 413, 'error.msg.request.body.too.large');
    });
  });

  describe('actuator', function () {
    it('reports UP with probe groups, liveness and readiness', async function () {
      const a = app(true);
      expect((await request(a).get('/fineract-provider/actuator/health')).body).to.deep.equal({ status: 'UP', groups: ['liveness', 'readiness'] });
      const live = await request(a).get('/fineract-provider/actuator/health/liveness');
      expect([live.status, live.body]).to.deep.equal([200, { status: 'UP' }]);
      const ready = await request(a).get('/fineract-provider/actuator/health/readiness');
      expect([ready.status, ready.body]).to.deep.equal([200, { status: 'UP' }]);
    });

    it('reports DOWN and OUT_OF_SERVICE with 503 when not ready; liveness stays UP', async function () {
      const a = app(false);
      const health = await request(a).get('/fineract-provider/actuator/health');
      expect([health.status, health.body.status]).to.deep.equal([503, 'DOWN']);
      const ready = await request(a).get('/fineract-provider/actuator/health/readiness');
      expect([ready.status, ready.body]).to.deep.equal([503, { status: 'OUT_OF_SERVICE' }]);
      expect((await request(a).get('/fineract-provider/actuator/health/liveness')).status).to.equal(200);
    });
  });

  describe('mounted in the application', function () {
    let server: Awaited<ReturnType<typeof createTestServer>>;
    /** The application as src/app.ts builds it: the router alone, with its own body parsing. */
    let appLikeProduction: express.Express;

    before(async function () {
      server = await createTestServer();
      appLikeProduction = express();
      appLikeProduction.use('/', (await routerPromise) as express.Router);
    });

    after(async function () {
      server.server.closeAllConnections();
      await new Promise<void>((resolve) => server.server.close(() => resolve()));
    });

    it('serves the actuator against the real database', async function () {
      const res = await request(server.app).get('/fineract-provider/actuator/health/readiness');
      expect([res.status, res.body]).to.deep.equal([200, { status: 'UP' }]);
    });

    it('answers unknown Fineract paths with a Fineract 404, never the framework shape', async function () {
      // Fineract's /surveys: a resource Fineract-Mod does not serve.
      const res = await request(server.app).get('/fineract-provider/api/v1/surveys');
      expect(res.status).to.equal(404);
      expectFineractError(res.body, 404, 'error.msg.resource.not.found');
      expect(res.body).to.not.have.property('status');
    });

    it('needs no x-tag for POST, and answers malformed JSON in Fineract shape', async function () {
      const res = await request(appLikeProduction)
        .post('/fineract-provider/api/v1/loans/1/transactions?command=repayment')
        .set('Content-Type', 'application/json')
        .send('{"transactionAmount":');
      expect(res.status).to.equal(400);
      expectFineractError(res.body, 400, 'error.msg.invalid.request.body');
    });

    it('accepts bodies above the framework 9,999-byte limit', async function () {
      const res = await request(server.app)
        .post('/fineract-provider/api/v1/surveys')
        .send({ note: 'x'.repeat(20000) });
      expect(res.status).to.equal(404); // no /surveys route: the body got through to routing
    });

    it('sends Cache-Control no-store and echoes a client X-Request-Id', async function () {
      const res = await request(server.app).get('/fineract-provider/actuator/health/liveness').set('X-Request-Id', 'veend-7f3a:42');
      expect(res.headers['cache-control']).to.include('no-store');
      expect(res.headers['x-request-id']).to.equal('veend-7f3a:42');
      const bad = await request(server.app).get('/fineract-provider/actuator/health/liveness').set('X-Request-Id', 'bad id with spaces');
      expect(bad.headers['x-request-id']).to.not.equal('bad id with spaces');
    });
  });
});
