/**
 * G0 security review (2026-12-09): compiled builds refuse to start without an explicit NODE_ENV, so a
 * forgotten variable cannot switch on anonymous MCP or the throwaway token key in a deployment.
 */

import { expect } from 'chai';
import { pathToFileURL } from 'node:url';
import { assertNodeEnvExplicit, BootConfigError, runningCompiled } from '../../../src/config/boot.js';

describe('platform/config boot guard (G0 review)', () => {
  it('tells compiled code from the TypeScript sources', () => {
    expect(runningCompiled(pathToFileURL('/srv/app/dist/config/boot.js').href)).to.equal(true);
    expect(runningCompiled(pathToFileURL('/srv/app/src/config/boot.ts').href)).to.equal(false);
    expect(runningCompiled(pathToFileURL('/srv/distribution/src/config/boot.ts').href)).to.equal(false);
    expect(runningCompiled()).to.equal(false);
  });

  it('refuses compiled code with NODE_ENV unset or blank', () => {
    for (const nodeEnv of [undefined, '', '  ']) {
      expect(() => assertNodeEnvExplicit({ nodeEnv, compiled: true })).to.throw(BootConfigError, /NODE_ENV is not set/);
    }
  });

  it('accepts compiled code with NODE_ENV set, and the sources without it', () => {
    expect(() => assertNodeEnvExplicit({ nodeEnv: 'production', compiled: true })).not.to.throw();
    expect(() => assertNodeEnvExplicit({ nodeEnv: 'development', compiled: true })).not.to.throw();
    expect(() => assertNodeEnvExplicit({ nodeEnv: undefined, compiled: false })).not.to.throw();
  });
});
