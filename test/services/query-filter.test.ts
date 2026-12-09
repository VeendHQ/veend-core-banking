import { expect } from 'chai';
import mongoose from 'mongoose';
import express from 'express';
import { toSafeFilter, UnsafeFilterError } from '../../src/services/query/filter.js';

// The parser Express applies to req.query in this app (Express 4: the extended `qs` parser).
const parseQuery = express().get('query parser fn') as (str: string) => Record<string, unknown>;

describe('#Query filter (generated list endpoints)', function () {
  it('keeps field: plain value pairs', function () {
    const id = new mongoose.Types.ObjectId();
    const at = new Date('2026-12-09T00:00:00Z');
    expect(toSafeFilter({ name: 'femi', age: 3, active: true, gone: null, 'owner.name': 'x', _id: id, createdAt: at }))
      .to.deep.equal({ name: 'femi', age: 3, active: true, gone: null, 'owner.name': 'x', _id: id, createdAt: at });
  });

  it('gives an empty filter for undefined or null', function () {
    expect(toSafeFilter(undefined)).to.deep.equal({});
    expect(toSafeFilter(null)).to.deep.equal({});
  });

  it('returns a copy, not the input', function () {
    const input = { name: 'femi' };
    const out = toSafeFilter(input);
    expect(out).to.not.equal(input);
  });

  const refused: Array<[string, unknown]> = [
    ['an operator value', { name: { $ne: null } }],
    ['a regex operator', { name: { $regex: '.*' } }],
    ['a top-level $where', { $where: 'sleep(1000) || true' }],
    ['a top-level $or', { $or: [{ name: 'a' }, { name: 'b' }] }],
    ['an $expr', { $expr: { $gt: ['$a', '$b'] } }],
    ['a nested plain object', { owner: { name: 'x' } }],
    ['an array value', { name: ['a', 'b'] }],
    ['a dotted path into an operator', { 'name.$ne': 'x' }],
    ['a __proto__ key', JSON.parse('{"__proto__": {"polluted": true}}')],
    ['a constructor path', { 'constructor.prototype': 'x' }],
    ['a NaN value', { age: NaN }],
    ['an invalid date', { createdAt: new Date('nope') }],
    ['a fake ObjectId from JSON', JSON.parse('{"_id": {"_bsontype": "ObjectId", "toHexString": "x"}}')],
    ['an array filter', [{ name: 'x' }]],
    ['a string filter', 'name=femi']
  ];
  for (const [label, input] of refused) {
    it(`refuses ${label}`, function () {
      expect(() => toSafeFilter(input)).to.throw(UnsafeFilterError);
    });
  }

  it('refuses the object Express builds from ?name[$ne]=x', function () {
    const parsed = parseQuery('name[$ne]=nobody&limit=2');
    expect(parsed).to.deep.equal({ name: { $ne: 'nobody' }, limit: '2' });
    expect(() => toSafeFilter(parsed)).to.throw(UnsafeFilterError, /"name"/);
  });

  it('accepts the object Express builds from an ordinary query string', function () {
    expect(toSafeFilter(parseQuery('name=femi&limit=2&sort=-name&select=name,age'))).to.deep.equal({
      name: 'femi',
      limit: '2',
      sort: '-name',
      select: 'name,age'
    });
  });

  it('names the offending field in the error', function () {
    try {
      toSafeFilter({ ok: 1, bad: { $gt: 0 } });
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).to.be.instanceOf(UnsafeFilterError);
      expect((err as UnsafeFilterError).field).to.equal('bad');
    }
  });
});
