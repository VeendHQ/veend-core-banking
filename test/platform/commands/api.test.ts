/**
 * S8 over HTTP: command routes answer with the stored bytes and `x-served-from-cache`, and bus errors
 * come back in Fineract's shape (ADR-012; api-design §2 "Idempotency").
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { commandRoute, SERVED_FROM_CACHE_HEADER } from '../../../src/api/fineract/commands.js';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { CommandBus } from '../../../src/platform/commands/index.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';
import { createWidgetTable, principal, widgetRegistry, type Probe } from './fixtures.js';

const API = '/fineract-provider/api/v1';

describe('api/fineract command routes (S8)', function () {
  const probe: Probe = { runs: 0 };
  const registry = widgetRegistry(probe);
  const bus = new CommandBus(registry);

  /** Stand-in authenticator: `X-Test-Permissions` lists the caller's permissions, `X-Test-Via` its sign-in. */
  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({ permissions: permissions.split(',').filter(Boolean), via: req.get('X-Test-Via') === 'BASIC' ? 'BASIC' : 'BEARER' });
    }
    next();
  }

  const app = express()
    .use(express.json())
    .use(
      '/fineract-provider',
      createFineractRouter({
        authenticator: testAuthenticator,
        resources: [
          {
            path: '/widgets',
            routes: [
              commandRoute({ method: 'post', path: '/', command: 'CREATE_WIDGET', registry, bus }),
              commandRoute({ method: 'post', path: '/:widget/payments', command: 'PAY_WIDGET', registry, bus, input: (req) => ({ ...req.body, widget: req.params.widget }) })
            ]
          }
        ]
      })
    );

  const post = (path: string, body: object, headers: Record<string, string> = {}) => {
    let r = request(app).post(`${API}${path}`).set('X-Test-Permissions', 'ALL_FUNCTIONS');
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    return r.send(body);
  };

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    await createWidgetTable(getPool());
  });

  beforeEach(function () {
    probe.runs = 0;
    probe.gate = undefined;
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  it('answers a command with its CommandProcessingResult', async function () {
    const res = await post('/widgets', { name: 'h-one' });
    expect(res.status).to.equal(200);
    expect(res.headers['content-type']).to.match(/^application\/json/);
    expect(res.headers[SERVED_FROM_CACHE_HEADER]).to.equal(undefined);
    expect(res.body).to.have.keys('resourceId', 'changes');
  });

  it('100 concurrent identical requests: one run, 100 identical responses, 99 served from cache (acceptance)', async function () {
    this.timeout(60_000);
    probe.gate = new Promise((r) => setTimeout(r, 50));
    const responses = await Promise.all(Array.from({ length: 100 }, () => post('/widgets', { name: 'h-100' }, { 'Idempotency-Key': 'h-100' })));
    expect(probe.runs).to.equal(1);
    expect(responses.map((r) => r.status)).to.deep.equal(Array(100).fill(200));
    expect(new Set(responses.map((r) => r.text)).size).to.equal(1);
    expect(responses.filter((r) => r.headers[SERVED_FROM_CACHE_HEADER] === 'true')).to.have.length(99);

    const later = await post('/widgets', { name: 'h-100' }, { 'Idempotency-Key': 'h-100' });
    expect(later.headers[SERVED_FROM_CACHE_HEADER]).to.equal('true');
    expect(later.text).to.equal(responses[0].text);
    expect(probe.runs).to.equal(1);
  });

  it('answers 409 when a key is reused for a different body', async function () {
    await post('/widgets', { name: 'h-a' }, { 'Idempotency-Key': 'h-reuse' });
    const res = await post('/widgets', { name: 'h-b' }, { 'Idempotency-Key': 'h-reuse' });
    expect(res.status).to.equal(409);
    expect(res.body).to.include({ httpStatusCode: '409', userMessageGlobalisationCode: 'error.msg.idempotency.key.reused' });
  });

  it('answers 400 for invalid input and for a missing or malformed key, naming the parameter', async function () {
    const invalid = await post('/widgets', { name: '' });
    expect(invalid.status).to.equal(400);
    expect(invalid.body.userMessageGlobalisationCode).to.equal('validation.msg.validation.errors.exist');
    expect(invalid.body.errors[0]).to.include({ parameterName: 'name' });
    expect(invalid.body.errors[0].userMessageGlobalisationCode).to.match(/^validation\.msg\.widget\.name\./);

    const missing = await post('/widgets/w1/payments', { amount: 10 });
    expect(missing.status).to.equal(400);
    expect(missing.body.errors[0]).to.include({ parameterName: 'Idempotency-Key', userMessageGlobalisationCode: 'error.msg.idempotency.key.required' });

    const malformed = await post('/widgets', { name: 'h-x' }, { 'Idempotency-Key': 'has space' });
    expect(malformed.status).to.equal(400);
    expect(malformed.body.errors[0]).to.include({ parameterName: 'Idempotency-Key', userMessageGlobalisationCode: 'error.msg.idempotency.key.invalid' });
  });

  it('derives a key for Basic callers: a duplicate repayment is replayed', async function () {
    const basic = { 'X-Test-Via': 'BASIC' };
    const first = await post('/widgets/w9/payments', { amount: 75 }, basic);
    const dup = await post('/widgets/w9/payments', { amount: 75 }, basic);
    expect(first.status).to.equal(200);
    expect(dup.headers[SERVED_FROM_CACHE_HEADER]).to.equal('true');
    expect(dup.text).to.equal(first.text);
    expect(probe.runs).to.equal(1);
  });

  it('answers 403 at the route when the permission is missing', async function () {
    const res = await request(app).post(`${API}/widgets`).set('X-Test-Permissions', 'READ_CLIENT').send({ name: 'h-no' });
    expect(res.status).to.equal(403);
    expect(res.body.errors[0].defaultUserMessage).to.equal('User has no authority to: CREATE_CLIENT');
    expect(probe.runs).to.equal(0);
  });

  it('answers 403 domain rule violation over a transaction limit', async function () {
    const { rows } = await getPool().query<{ id: string }>("INSERT INTO t_alpha.role (name) VALUES ('CAPPED') RETURNING id");
    await getPool().query(
      "INSERT INTO t_alpha.transaction_limit (role_id, permission_code, currency, per_txn_max) VALUES ($1, 'REPAYMENT_LOAN', 'NGN', 100)",
      [rows[0].id]
    );
    const capped = express()
      .use(express.json())
      .use(
        '/fineract-provider',
        createFineractRouter({
          authenticator: (req, _res, next) => {
            req.principal = principal({ actorId: 'capped', roles: [{ id: Number(rows[0].id), name: 'CAPPED', description: null }] });
            next();
          },
          resources: [{ path: '/widgets', routes: [commandRoute({ method: 'post', path: '/:widget/payments', command: 'PAY_WIDGET', registry, bus, input: (req) => ({ ...req.body, widget: req.params.widget }) })] }]
        })
      );
    const res = await request(capped).post(`${API}/widgets/w1/payments`).set('Idempotency-Key', 'cap-1').send({ amount: 150 });
    expect(res.status).to.equal(403);
    expect(res.body.userMessageGlobalisationCode).to.equal('validation.msg.domain.rule.violation');
    expect(res.body.errors[0]).to.include({
      userMessageGlobalisationCode: 'error.msg.transaction.limit.exceeded',
      defaultUserMessage: 'The amount exceeds the per-transaction limit of 100 NGN for REPAYMENT_LOAN.'
    });
    expect(res.body.errors[0].args).to.deep.equal([{ value: '100' }, { value: 'NGN' }]);
  });
});
