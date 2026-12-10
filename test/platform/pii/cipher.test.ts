/**
 * Client PII protection (Clients FR-CLI-02; security-tenancy §4): AES-256-GCM per tenant, deterministic
 * sealing, HMAC lookup hashes, tenant and field binding, key rotation and the production key check.
 */

import { expect } from 'chai';
import config from '../../../src/config/index.js';
import {
  assertPiiKeyConfigured,
  openPii,
  PiiError,
  piiHash,
  piiLookupHashes,
  sealedUnderCurrentKey,
  sealPii
} from '../../../src/platform/pii/index.js';

describe('platform/pii cipher (FR-CLI-02)', function () {
  const saved = { ...config.pii };
  const savedEnv = config.env;
  afterEach(function () {
    Object.assign(config.pii, saved);
    if (!saved.previousMasterKey) delete config.pii.previousMasterKey;
    if (!saved.masterKey) delete config.pii.masterKey;
    (config as { env: string }).env = savedEnv;
  });

  it('seals and opens a value; the sealed bytes never contain it', function () {
    const s = sealPii('alpha', 'bvn', '222 1234 5678');
    expect(Buffer.from(s.sealed, 'base64').toString('latin1')).to.not.contain('22212345678');
    expect(openPii('alpha', 'bvn', s.sealed)).to.equal('22212345678');
    expect(s.hash).to.match(/^[0-9a-f]{64}$/).and.equal(piiHash('alpha', 'bvn', '22212345678'));
  });

  it('is deterministic per tenant and field, so retries match and lookups work', function () {
    expect(sealPii('alpha', 'bvn', '22212345678')).to.deep.equal(sealPii('alpha', 'bvn', '22212345678'));
    expect(sealPii('alpha', 'bvn', '22212345678').sealed).to.not.equal(sealPii('alpha', 'bvn', '22212345679').sealed);
    expect(piiHash('alpha', 'bvn', '22212345678')).to.not.equal(piiHash('beta', 'bvn', '22212345678'));
    expect(piiHash('alpha', 'bvn', '22212345678')).to.not.equal(piiHash('alpha', 'nin', '22212345678'));
  });

  it('binds a sealed value to its tenant and field', function () {
    const s = sealPii('alpha', 'bvn', '22212345678');
    expect(() => openPii('beta', 'bvn', s.sealed)).to.throw(PiiError);
    expect(() => openPii('alpha', 'nin', s.sealed)).to.throw(PiiError);
    const tampered = Buffer.from(s.sealed, 'base64');
    tampered[tampered.length - 1] ^= 1;
    expect(() => openPii('alpha', 'bvn', tampered)).to.throw(PiiError);
    expect(() => openPii('alpha', 'bvn', Buffer.from('nope'))).to.throw(PiiError, /Not a sealed/);
  });

  it('opens values sealed under the previous key and looks them up by both hashes during a rotation', function () {
    config.pii.masterKey = 'a'.repeat(40);
    const old = sealPii('alpha', 'bvn', '22212345678');
    const oldHash = piiHash('alpha', 'bvn', '22212345678');
    config.pii.masterKey = 'b'.repeat(40);
    expect(() => openPii('alpha', 'bvn', old.sealed)).to.throw(PiiError, /not configured/);
    config.pii.previousMasterKey = 'a'.repeat(40);
    expect(openPii('alpha', 'bvn', old.sealed)).to.equal('22212345678');
    expect(sealedUnderCurrentKey(old.sealed)).to.equal(false);
    expect(sealedUnderCurrentKey(sealPii('alpha', 'bvn', '22212345678').sealed)).to.equal(true);
    expect(piiLookupHashes('alpha', 'bvn', '22212345678')).to.deep.equal([piiHash('alpha', 'bvn', '22212345678'), oldHash]);
  });

  it('refuses to run in production without a master key', function () {
    (config as { env: string }).env = 'production';
    delete config.pii.masterKey;
    expect(() => assertPiiKeyConfigured()).to.throw(PiiError, /PII_MASTER_KEY/);
    expect(() => sealPii('alpha', 'bvn', '22212345678')).to.throw(PiiError);
    config.pii.masterKey = 'c'.repeat(40);
    expect(() => assertPiiKeyConfigured()).to.not.throw();
  });
});
