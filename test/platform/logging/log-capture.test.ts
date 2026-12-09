/**
 * S12 acceptance (roadmap P0 "Observability"): no secrets in a log-capture test.
 *
 * Captures every line the application logger writes, exactly as it goes out (the JSON line), while real
 * flows run with real secrets: OAuth2 tokens, Fineract Basic sign-in, bearer calls, refused and forged
 * credentials, and the kinds of log calls code makes around outbound calls and errors. Not one secret
 * may appear in the output.
 */

import { expect } from 'chai';
import express from 'express';
import { Writable } from 'node:stream';
import request from 'supertest';
import winston from 'winston';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { createClient, invalidateClientCaches } from '../../../src/platform/iam/clients.js';
import { invalidateGrants } from '../../../src/platform/iam/permissions.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import log, { logFormat } from '../../../src/services/logger/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';

const API = '/fineract-provider/api/v1';
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

describe('logging: no secrets in captured logs (S12)', function () {
  const app = express().use(express.json()).use('/fineract-provider', createFineractRouter());
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(...chunk.toString().split('\n').filter(Boolean));
      done();
    }
  });
  // No format of its own: it receives the line the logger's format produced, as every transport does.
  const capture = new winston.transports.Stream({ stream: sink, level: 'debug' });
  const secrets: string[] = [];
  let clientSecret = '';
  let token = '';

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    invalidateClientCaches();
    invalidateGrants();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    clientSecret = (
      await createClient({
        clientId: 'lending',
        name: 'Lending',
        tenantKey: 'alpha',
        roles: ['SERVICE_LENDING'],
        basicUsername: 'veendlender',
        ipAllowlist: ['127.0.0.1/32', '::1/128']
      })
    ).secret;
    log.add(capture);
  });

  after(async function () {
    log.remove(capture);
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  it('runs sign-in, token and refusal flows, and logs none of their secrets (acceptance)', async function () {
    const issued = await request(app)
      .post('/fineract-provider/oauth2/token')
      .set('Authorization', basic('lending', clientSecret))
      .type('form')
      .send({ grant_type: 'client_credentials' });
    expect(issued.status).to.equal(200);
    token = issued.body.access_token as string;

    const wrongSecret = 'Wrong-Client-Secret-7f3a9c';
    const wrongPassword = 'Wrong-Password-c81d44';
    const forged = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmb3JnZWQifQ.Zm9yZ2VkLXNpZ25hdHVyZQ';
    secrets.push(clientSecret, token, wrongSecret, wrongPassword, forged);
    secrets.push(basic('lending', clientSecret).slice('Basic '.length), basic('veendlender', wrongPassword).slice('Basic '.length));

    const refused = await request(app)
      .post('/fineract-provider/oauth2/token')
      .type('form')
      .send({ grant_type: 'client_credentials', client_id: 'lending', client_secret: wrongSecret });
    expect(refused.status).to.equal(401);

    const signIn = await request(app).post(`${API}/authentication`).send({ username: 'veendlender', password: clientSecret });
    expect(signIn.status).to.equal(200);
    const badSignIn = await request(app).post(`${API}/authentication`).send({ username: 'veendlender', password: wrongPassword });
    expect(badSignIn.status).to.equal(401);
    const badBasic = await request(app).get(`${API}/businessdate`).set('Authorization', basic('veendlender', wrongPassword));
    expect(badBasic.status).to.equal(401);

    expect((await request(app).get(`${API}/businessdate`).set('Authorization', `Bearer ${token}`)).status).to.equal(200);
    expect((await request(app).get(`${API}/businessdate`).set('Authorization', `Bearer ${forged}`)).status).to.equal(401);
    expect((await request(app).get(`${API}/nothing-here?access_token=${token}`).set('Authorization', `Bearer ${token}`)).status).to.equal(404);

    // What code logs around outbound calls and failures.
    log.info('Calling the bureau', {
      url: 'https://bureau.example/api',
      headers: { Authorization: `Bearer ${token}`, 'x-api-key': clientSecret },
      body: { bvn: '22233344455', password: wrongPassword, client_secret: clientSecret }
    });
    log.warn('Retrying webhook', { attempt: 2, err: Object.assign(new Error('timeout'), { config: { headers: { authorization: basic('a', clientSecret) } } }) });
    log.error(Object.assign(new Error('Upstream refused'), { response: { headers: { 'set-cookie': `session=${token}` } } }));
    secrets.push('22233344455');

    const output = lines.join('\n');
    expect(lines.length).to.be.greaterThan(5);
    for (const secret of secrets) {
      expect(output.includes(secret), `a secret (${secret.slice(0, 6)}...) reached the log`).to.equal(false);
    }
    expect(output).to.include('[REDACTED]');
  });

  it('writes each entry as one JSON object with service, level, timestamp and profile', function () {
    for (const line of lines) {
      const entry = JSON.parse(line) as Record<string, unknown>;
      expect(entry).to.include.keys('service', 'level', 'message', 'timestamp', 'profile');
      expect(entry.service).to.equal('fineract-mod');
      expect(Number.isNaN(Date.parse(String(entry.timestamp)))).to.equal(false);
    }
  });

  it('redacts before any transport, whatever the transport formats', function () {
    const out: string[] = [];
    const logger = winston.createLogger({
      format: logFormat,
      transports: [
        new winston.transports.Stream({
          stream: new Writable({
            write(chunk: Buffer, _e, done) {
              out.push(chunk.toString());
              done();
            }
          }),
          format: winston.format.simple()
        })
      ]
    });
    logger.info('pretty output', { password: 'hunter2-secret', nested: { authorization: 'Basic c2VjcmV0' } });
    expect(out.join('')).to.not.match(/hunter2-secret|c2VjcmV0/);
  });
});
