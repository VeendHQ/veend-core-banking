/** User passwords (P1 /users): the policy, hashing with idempotency-stable salts, and redaction. */

import { expect } from 'chai';
import { hashPassword, passwordPolicyIssue, redactSecrets, REDACTED, verifyPassword } from '../../../src/platform/iam/passwords.js';

describe('platform/iam passwords (P1)', function () {
  const source = { tenantKey: 'alpha', username: 'ada', caller: 'SERVICE:admin' };

  it('accepts strong passwords and names Fineract’s code for the rest', function () {
    expect(passwordPolicyIssue('Correct-Horse-9-battery', 'ada')).to.equal(undefined);
    for (const weak of ['Short-1a', 'alllowercase-123', 'ALLUPPERCASE-123', 'NoDigits-Here!', 'NoSymbols12345', 'x'.repeat(101) + 'A1-']) {
      expect(passwordPolicyIssue(weak, 'ada'), weak).to.deep.include({ code: 'validation.msg.user.password.does.not.match.regexp' });
    }
    expect(passwordPolicyIssue('My-Horse-Is-99', 'horse')).to.not.equal(undefined);
  });

  it('hashes with argon2id; the same Idempotency-Key gives the same hash, none gives a fresh salt', async function () {
    const keyed = { ...source, idempotencyKey: 'k-1' };
    const a = await hashPassword('Correct-Horse-9-battery', keyed);
    expect(a).to.match(/^\$argon2id\$/);
    expect(await hashPassword('Correct-Horse-9-battery', keyed)).to.equal(a);
    expect(await hashPassword('Correct-Horse-9-battery', { ...keyed, idempotencyKey: 'k-2' })).to.not.equal(a);
    expect(await hashPassword('Correct-Horse-9-battery', source)).to.not.equal(await hashPassword('Correct-Horse-9-battery', source));
    expect(await verifyPassword('Correct-Horse-9-battery', a)).to.equal(true);
    expect(await verifyPassword('Wrong-Horse-9-battery', a)).to.equal(false);
    expect(await verifyPassword('anything', 'not a hash')).to.equal(false);
  });

  it('redacts secret fields at any depth and leaves the rest', function () {
    expect(redactSecrets({ username: 'ada', passwordHash: '$argon2id$...', nested: [{ passwordHash: 'x' }], none: { passwordHash: null } })).to.deep.equal({
      username: 'ada',
      passwordHash: REDACTED,
      nested: [{ passwordHash: REDACTED }],
      none: { passwordHash: null }
    });
  });
});
