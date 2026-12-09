import { expect } from 'chai';
import mongoose from 'mongoose';
import { isSensitiveKey, loggableBody, redact, redactUrl, REDACTED } from '../../../src/platform/logging/redact.js';

describe('platform/logging: redact', function () {
  it('recognises secrets and personal data by key name, in any spelling', function () {
    for (const key of [
      'password', 'repeatPassword', 'new_password', 'Authorization', 'cookie', 'set-cookie', 'x-api-key', 'clientSecret',
      'access_token', 'refreshToken', 'bvn', 'clientBvn', 'NIN', 'accountNumber', 'account_no', 'cardNumber', 'cvv', 'pin',
      'mobileNo', 'phone', 'emailAddress', 'email', 'dateOfBirth', 'firstname', 'lastname', 'middlename', 'fullname',
      'displayName', 'addressLine1', 'secureData', 'truth', 'x-tag'
    ]) {
      expect(isSensitiveKey(key), key).to.equal(true);
    }
    for (const key of ['name', 'amount', 'principal', 'officeId', 'loanId', 'status', 'tokenType', 'dateFormat', 'locale', 'description', 'running']) {
      expect(isSensitiveKey(key), key).to.equal(false);
    }
  });

  it('redacts nested objects and arrays, leaving other fields alone', function () {
    const out = redact({
      officeId: 1,
      client: { firstname: 'Ada', bvn: '22222222222', mobileNo: '0803', addresses: [{ addressLine1: '1 Main St', city: 'Lagos' }] },
      headers: { authorization: 'Bearer abc', 'content-type': 'application/json' }
    });
    expect(out).to.deep.equal({
      officeId: 1,
      client: { firstname: REDACTED, bvn: REDACTED, mobileNo: REDACTED, addresses: [{ addressLine1: REDACTED, city: 'Lagos' }] },
      headers: { authorization: REDACTED, 'content-type': 'application/json' }
    });
  });

  it('redacts the value of a validation error that names a sensitive field', function () {
    const errors = [
      { location: 'body', msg: 'too short', path: 'password', value: 'hunter2' },
      { location: 'body', msg: 'required', path: 'name', value: '' },
      { code: 'invalid_string', path: ['client', 'emailAddress'], value: 'a@b.c' }
    ];
    expect(redact(errors)).to.deep.equal([
      { location: 'body', msg: 'too short', path: 'password', value: REDACTED },
      { location: 'body', msg: 'required', path: 'name', value: '' },
      { code: 'invalid_string', path: ['client', 'emailAddress'], value: REDACTED }
    ]);
  });

  it('does not change the input', function () {
    const input = { password: 'x', nested: { bvn: '1' } };
    redact(input);
    expect(input).to.deep.equal({ password: 'x', nested: { bvn: '1' } });
  });

  it('handles cycles, depth, long arrays, buffers, errors and non-plain objects', function () {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(redact(cyclic)).to.deep.equal({ a: 1, self: '[Circular]' });

    let deep: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < 12; i++) deep = { next: deep };
    expect(JSON.stringify(redact(deep))).to.include('[Truncated]');

    const long = redact(Array.from({ length: 60 }, (_, i) => i)) as unknown[];
    expect(long).to.have.length(51);
    expect(long[50]).to.equal('[10 more]');

    expect(redact({ file: Buffer.from('abc') })).to.deep.equal({ file: '[Buffer 3 bytes]' });

    const err = Object.assign(new Error('boom'), { config: { headers: { Authorization: 'Bearer abc' } } });
    const e = redact({ err }) as { err: { message: string; config: { headers: { Authorization: string } } } };
    expect(e.err.message).to.equal('boom');
    expect(e.err.config.headers.Authorization).to.equal(REDACTED);

    class Socketish {
      secret = 'internal';
    }
    expect(redact({ s: new Socketish() })).to.deep.equal({ s: '[Socketish]' });

    const id = new mongoose.Types.ObjectId();
    expect(redact({ _id: id })).to.deep.equal({ _id: id.toHexString() });
  });

  it('redacts sensitive query-string values', function () {
    expect(redactUrl('http://h/x?username=a&password=secret&locale=en')).to.equal(
      'http://h/x?username=a&password=%5BREDACTED%5D&locale=en'
    );
    expect(redactUrl('/x?access_token=abc&user%5Bemail%5D=a%40b.c#top')).to.equal(
      '/x?access_token=%5BREDACTED%5D&user%5Bemail%5D=%5BREDACTED%5D#top'
    );
    expect(redactUrl('/x?name=a')).to.equal('/x?name=a');
    expect(redactUrl('/x')).to.equal('/x');
  });

  it('keeps no body for the Fineract API and a redacted body elsewhere', function () {
    expect(loggableBody({ firstname: 'Ada', officeId: 1 }, true)).to.equal(undefined);
    expect(loggableBody({ firstname: 'Ada', officeId: 1 }, false)).to.deep.equal({ firstname: REDACTED, officeId: 1 });
    expect(loggableBody({}, false)).to.equal(undefined);
    expect(loggableBody('password=x', false)).to.equal('[text 10 chars]');
    expect(loggableBody(Buffer.from('abcd'), false)).to.equal('[Buffer 4 bytes]');
  });
});
