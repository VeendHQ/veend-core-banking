/**
 * G0 security review (2026-12-09): TRUST_PROXY never trusts every hop, so a caller cannot choose req.ip
 * and pass the client IP allow-list (src/platform/iam/clients.ts) or the per-IP rate limit.
 */

import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { parseTrustProxy } from '../../../src/config/trust-proxy.js';
import { ipAllowed } from '../../../src/platform/iam/clients.js';

function appWith(raw: string) {
  const app = express();
  const setting = parseTrustProxy(raw);
  if (setting !== false) app.set('trust proxy', setting);
  return app.get('/', (req, res) => {
    res.json({ ip: req.ip });
  });
}

describe('config/trust-proxy (G0 review)', function () {
  it('parses no, yes, hop counts and proxy addresses', function () {
    for (const v of ['', 'no', 'false', '0', undefined]) expect(parseTrustProxy(v), String(v)).to.equal(false);
    expect(parseTrustProxy('yes')).to.equal(1);
    expect(parseTrustProxy('true')).to.equal(1);
    expect(parseTrustProxy('2')).to.equal(2);
    expect(parseTrustProxy('loopback, 10.0.0.0/8, fd00::/8, 192.168.1.10')).to.deep.equal(['loopback', '10.0.0.0/8', 'fd00::/8', '192.168.1.10']);
    for (const bad of ['all', '*', '10.0.0.0/33', '10.0.0.0/8/1', 'example.com']) {
      expect(() => parseTrustProxy(bad), bad).to.throw(RangeError);
    }
  });

  it('ignores a spoofed X-Forwarded-For without a trusted proxy', async function () {
    const res = await request(appWith('no')).get('/').set('X-Forwarded-For', '10.1.2.3');
    expect(res.body.ip).to.not.equal('10.1.2.3');
  });

  it('with one hop (yes), takes the address the load balancer appended, not what the caller wrote', async function () {
    // The caller sends "10.1.2.3"; the load balancer appends the address it saw, 203.0.113.9.
    const res = await request(appWith('yes')).get('/').set('X-Forwarded-For', '10.1.2.3, 203.0.113.9');
    expect(res.body.ip).to.equal('203.0.113.9');
    expect(ipAllowed(res.body.ip, ['10.0.0.0/8'])).to.equal(false);
  });

  it('with a proxy list, trusts only those proxies', async function () {
    const trusted = await request(appWith('loopback')).get('/').set('X-Forwarded-For', '10.1.2.3, 203.0.113.9');
    expect(trusted.body.ip).to.equal('203.0.113.9');
    const untrusted = await request(appWith('10.0.0.0/8')).get('/').set('X-Forwarded-For', '10.1.2.3');
    expect(untrusted.body.ip).to.not.equal('10.1.2.3');
  });
});
