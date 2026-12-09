/**
 * N11 log-capture test: no secrets or personal data reach the logs or the request log, and no request
 * or response bodies are logged at info level. On the Fineract API no body is kept at all.
 */

import { expect } from 'chai';
import sinon from 'sinon';
import request from 'supertest';
import winston from 'winston';
import { Writable } from 'node:stream';
import log from '../../src/services/logger/index.js';
import queue from '../../src/services/queue/index.js';
import { REDACTED } from '../../src/platform/logging/redact.js';
import { createTestServer } from '../helpers.js';

const SECRETS = {
  password: 's3cr3t-pass-N11',
  bvn: '22211133344',
  nin: '70011122233',
  mobileNo: '08031234567',
  emailAddress: 'ada.n11@example.com',
  firstname: 'Adaeze-N11',
  authorization: 'Basic c2VjcmV0LU4xMQ==',
  queryToken: 'qtoken-N11'
};

describe('hardening N11: logs carry no secrets or personal data', function () {
  let lines: string[];
  let capture: winston.transport;
  let jobs: Array<{ name: string; data: Record<string, unknown> }>;
  let server: Awaited<ReturnType<typeof createTestServer>>;

  before(async function () {
    server = await createTestServer();
  });

  after(async function () {
    server.server.closeAllConnections();
    await new Promise<void>((resolve) => server.server.close(() => resolve()));
  });

  beforeEach(function () {
    lines = [];
    capture = new winston.transports.Stream({
      stream: new Writable({
        write(chunk, _enc, cb) {
          lines.push(chunk.toString());
          cb();
        }
      }),
      format: winston.format.json()
    });
    log.add(capture);
    jobs = [];
    sinon.stub(queue, 'create').callsFake(((name: string, data: Record<string, unknown>) => {
      jobs.push({ name, data });
      return { save: () => Promise.resolve() };
    }) as never);
  });

  afterEach(function () {
    log.remove(capture);
    sinon.restore();
  });

  function expectNoSecrets(text: string): void {
    for (const [field, value] of Object.entries(SECRETS)) {
      expect(text, `${field} leaked`).to.not.include(value);
    }
  }

  const body = {
    firstname: SECRETS.firstname,
    bvn: SECRETS.bvn,
    nin: SECRETS.nin,
    mobileNo: SECRETS.mobileNo,
    emailAddress: SECRETS.emailAddress,
    password: SECRETS.password,
    officeId: 1,
    name: 'kept'
  };

  it('keeps no body for a Fineract API request, and redacts its URL and headers', async function () {
    await request(server.app)
      .post(`/fineract-provider/api/v1/clients?access_token=${SECRETS.queryToken}&tenantIdentifier=default`)
      .set('Authorization', SECRETS.authorization)
      .send(body);

    const requestLog = jobs.find((j) => j.name === 'logRequest');
    expect(requestLog, 'a request log job').to.exist;
    expect(requestLog!.data.body).to.equal(undefined);
    expect(String(requestLog!.data.url)).to.include('tenantIdentifier=default');
    expectNoSecrets(JSON.stringify(jobs));
    expectNoSecrets(lines.join('\n'));
  });

  it('redacts secrets and personal data from the request log elsewhere, keeping other fields', async function () {
    await request(server.app).post('/n11-not-a-route').send(body);

    const requestLog = jobs.find((j) => j.name === 'logRequest');
    expect(requestLog!.data.body).to.deep.equal({
      firstname: REDACTED,
      bvn: REDACTED,
      nin: REDACTED,
      mobileNo: REDACTED,
      emailAddress: REDACTED,
      password: REDACTED,
      officeId: 1,
      name: 'kept'
    });
    expectNoSecrets(JSON.stringify(jobs));
    expectNoSecrets(lines.join('\n'));
  });

  it('logs no request or response body at info level', async function () {
    await request(server.app).post('/n11-not-a-route').send({ name: 'kept-out-of-info' });
    const info = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.level === 'info');
    expect(info.length).to.be.greaterThan(0);
    for (const entry of info) {
      expect(entry).to.not.have.property('body');
      expect(entry).to.not.have.property('data');
      expect(JSON.stringify(entry)).to.not.include('kept-out-of-info');
    }
  });

  it('redacts whatever a caller passes to the logger (backstop)', function () {
    log.info('caller passed an object', { user: { password: SECRETS.password, bvn: SECRETS.bvn }, mobileNo: SECRETS.mobileNo });
    log.warn('validation failed', { data: [{ path: 'emailAddress', value: SECRETS.emailAddress, msg: 'invalid' }] });
    const httpError = Object.assign(new Error('Request failed with status code 500'), {
      config: { url: 'http://upstream/x', headers: { Authorization: SECRETS.authorization }, data: { nin: SECRETS.nin } }
    });
    log.error(httpError);
    log.error('upstream call failed', { err: httpError });
    expect(lines.length).to.equal(4);
    expect(lines[2]).to.include('Request failed with status code 500'); // log.error(err) keeps the message
    expectNoSecrets(lines.join('\n'));
    expect(lines.join('\n')).to.include(REDACTED);
  });
});
