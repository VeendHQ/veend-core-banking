/**
 * G15: the route loader mounts the numerically highest version of each route at '/'.
 */

import { expect } from 'chai';
import { latestVersionModules, parseRouteFile, type RouteFile } from '../../src/services/routing/versions.js';

const parse = (files: string[]): RouteFile[] => files.map(parseRouteFile).filter((f): f is RouteFile => f !== null);

describe('hardening G15: route versions', function () {
  it('parses versioned, unversioned and non-route files', function () {
    expect(parseRouteFile('users.ts')).to.deep.equal({ name: 'users', module: 'users' });
    expect(parseRouteFile('users.v12.js')).to.deep.equal({ name: 'users', version: 12, module: 'users.v12' });
    expect(parseRouteFile('users.d.ts')).to.equal(null);
    expect(parseRouteFile('users.v0.ts')).to.equal(null);
    expect(parseRouteFile('users.vx.ts')).to.equal(null);
    expect(parseRouteFile('users.ts.map')).to.equal(null);
  });

  it('picks the highest version when versions have gaps', function () {
    expect(latestVersionModules(parse(['users.v1.ts', 'users.v3.ts'])).get('users')).to.equal('users.v3');
  });

  it('compares versions as numbers, not text (v10 > v9 > v2)', function () {
    const latest = latestVersionModules(parse(['loans.v2.ts', 'loans.v10.ts', 'loans.v9.ts', 'loans.v1.ts']));
    expect(latest.get('loans')).to.equal('loans.v10');
  });

  it('handles several routes independently and ignores unversioned files', function () {
    const latest = latestVersionModules(parse(['a.v1.ts', 'b.v4.ts', 'b.v2.ts', 'health.ts']));
    expect([...latest.entries()].sort()).to.deep.equal([
      ['a', 'a.v1'],
      ['b', 'b.v4']
    ]);
  });
});
