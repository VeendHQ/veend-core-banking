/**
 * The kernel API is frozen since G3 (ADR-011, "Kernel API freeze"): what each `src/kernel/<area>/contract.ts` publishes
 * must match the checked-in report `docs/api/kernel-api.md`. A deliberate change regenerates the report
 * (`npm run kernel-api`), bumps its version and adds a changelog line, in the same change.
 */

import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import { kernelApiReport, REPORT_PATH, surfaceOf } from '../../../scripts/kernel-api.js';

describe('kernel API freeze (G3)', function () {
  this.timeout(120000);

  it('publishes exactly the surface in docs/api/kernel-api.md', function () {
    const checkedIn = readFileSync(REPORT_PATH, 'utf8');
    const generated = kernelApiReport();
    expect(
      surfaceOf(generated) === surfaceOf(checkedIn),
      'The kernel API differs from docs/api/kernel-api.md. A breaking change needs an ADR amendment, an additive one the kernel owners\' review; ' +
        'run `npm run kernel-api`, bump the report\'s version and add a changelog line.'
    ).to.equal(true);
  });

  it('leaks no kernel type the contracts do not export', function () {
    expect(surfaceOf(readFileSync(REPORT_PATH, 'utf8'))).to.match(/## Referenced but not exported\n\n[^\n]*\n\nNone\.\n$/);
  });

  it('records a version and a changelog line for it', function () {
    const report = readFileSync(REPORT_PATH, 'utf8');
    const version = /\*\*Version:\*\* (\d+\.\d+\.\d+)/.exec(report)?.[1];
    expect(version, 'the report states its version').to.match(/^\d+\.\d+\.\d+$/);
    expect(report, 'the changelog has a line for the current version').to.include(`| ${version} |`);
  });
});
