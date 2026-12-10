/**
 * S11: capability boundaries at lint time (eslint-rules/boundaries.js; hand-off N8, ADR-011).
 * Acceptance (roadmap P0): a handler importing another capability's internals fails lint.
 * The run-time half is test/platform/capabilities/boundaries.test.ts.
 */

import { expect } from 'chai';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import config, { boundariesPlugin, boundaryRules } from '../../../eslint.config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** The rule ids reported for `code` placed at `file` (relative to the repo root). */
function lint(file: string, code: string): string[] {
  const linter = new Linter({ configType: 'flat', cwd: root });
  const messages = linter.verify(
    code,
    [
      {
        files: ['**/*.ts'],
        languageOptions: { parser: tsParser as Linter.Parser },
        plugins: { boundaries: boundariesPlugin as never },
        rules: boundaryRules as Linter.RulesRecord
      }
    ],
    path.join(root, file)
  );
  return messages.map((m) => m.ruleId ?? m.message);
}

const HANDLER = 'src/capabilities/lending/commands/make-repayment.ts';

describe('lint: capability boundaries (S11)', function () {
  it("fails a handler that imports another capability's internals (acceptance)", function () {
    expect(lint(HANDLER, "import { savingsRepo } from '../../deposits/repository.js';")).to.deep.equal([
      'boundaries/contracts-only'
    ]);
    expect(lint(HANDLER, "import { savingsRepo } from '@/capabilities/deposits/repository.js';")).to.deep.equal([
      'boundaries/contracts-only'
    ]);
  });

  it("allows another capability's contract.ts and the capability's own files", function () {
    expect(lint(HANDLER, "import type { DepositEvents } from '../../deposits/contract.js';")).to.deep.equal([]);
    expect(lint(HANDLER, "import { loanRepo } from '../repository.js';")).to.deep.equal([]);
    expect(lint(HANDLER, "import { schedule } from '../engine/schedule.js';")).to.deep.equal([]);
  });

  it('reaches the kernel only through each area contract', function () {
    expect(lint(HANDLER, "import { post } from '../../../kernel/ledger/contract.js';")).to.deep.equal([]);
    expect(lint(HANDLER, "import { post } from '../../../kernel/ledger/posting-service.js';")).to.deep.equal([
      'boundaries/contracts-only'
    ]);
    // Between kernel areas too.
    expect(lint('src/kernel/account/statements.ts', "import { post } from '../ledger/posting-service.js';")).to.deep.equal([
      'boundaries/contracts-only'
    ]);
    expect(lint('src/kernel/account/statements.ts', "import { post } from '../ledger/contract.js';")).to.deep.equal([]);
  });

  it('checks type-only imports, re-exports and dynamic imports alike', function () {
    expect(lint(HANDLER, "import type { Savings } from '../../deposits/model.js';")).to.have.length(1);
    expect(lint(HANDLER, "export { savingsRepo } from '../../deposits/repository.js';")).to.have.length(1);
    expect(lint(HANDLER, "export * from '../../deposits/repository.js';")).to.have.length(1);
    expect(lint(HANDLER, "const m = await import('../../deposits/repository.js');")).to.have.length(1);
  });

  it('lets layers depend downwards only', function () {
    expect(lint('src/platform/commands/bus.ts', "import { x } from '../../kernel/ledger/contract.js';")).to.deep.equal([
      'boundaries/downward-only'
    ]);
    expect(lint('src/platform/commands/bus.ts', "import { x } from '../../api/fineract/router.js';")).to.deep.equal([
      'boundaries/downward-only'
    ]);
    expect(lint('src/kernel/ledger/posting.ts', "import { x } from '../../capabilities/lending/contract.js';")).to.deep.equal([
      'boundaries/downward-only'
    ]);
    expect(lint(HANDLER, "import { route } from '../../../api/fineract/route.js';")).to.deep.equal(['boundaries/downward-only']);
    // Downwards is fine.
    expect(lint(HANDLER, "import { withTenantTx } from '../../../platform/tx/index.js';")).to.deep.equal([]);
    expect(lint('src/kernel/ledger/posting.ts', "import { Money } from '../../platform/money/index.js';")).to.deep.equal([]);
  });

  it('lets the API, adapters and jobs use contracts only', function () {
    const api = 'src/api/fineract/loans.ts';
    expect(lint(api, "import { makeRepayment } from '../../capabilities/lending/contract.js';")).to.deep.equal([]);
    expect(lint(api, "import { makeRepayment } from '../../capabilities/lending/commands/make-repayment.js';")).to.deep.equal([
      'boundaries/contracts-only'
    ]);
    expect(lint('src/jobs/cob.ts', "import { accrue } from '../kernel/account/engine.js';")).to.deep.equal(['boundaries/contracts-only']);
    expect(lint('src/adapters/nibss/client.ts', "import { x } from '../../api/fineract/router.js';")).to.deep.equal([]);
  });

  it('ignores packages and code outside the layered folders', function () {
    expect(lint(HANDLER, "import { z } from 'zod'; import log from '../../../services/logger/index.js';")).to.deep.equal([]);
    expect(lint('src/services/queue/clock.ts', "import { x } from '../../platform/business-date/index.js';")).to.deep.equal([]);
    expect(lint('test/platform/x.test.ts', "import { x } from '../../src/capabilities/deposits/repository.js';")).to.deep.equal([]);
  });

  it('keeps withCapability to platform and kernel code (G0 review)', function () {
    const tx = '../../../platform/tx/index.js';
    expect(lint(HANDLER, `import { withCapability } from '${tx}';`)).to.deep.equal(['boundaries/capability-switch']);
    expect(lint(HANDLER, `import { withCapability as as_ } from '${tx}';`)).to.deep.equal(['boundaries/capability-switch']);
    expect(lint(HANDLER, `import * as t from '${tx}'; await t.withCapability('deposits', f);`)).to.deep.equal([
      'boundaries/capability-switch'
    ]);
    expect(lint(HANDLER, `import * as t from '${tx}'; await t['withCapability']('deposits', f);`)).to.deep.equal([
      'boundaries/capability-switch'
    ]);
    expect(lint(HANDLER, `const { withCapability } = await import('${tx}');`)).to.deep.equal(['boundaries/capability-switch']);
    expect(lint('src/api/fineract/loans.ts', "export { withCapability } from '../../platform/tx/index.js';")).to.deep.equal([
      'boundaries/capability-switch'
    ]);
    expect(lint('src/services/x.ts', "import { withCapability } from '../platform/tx/index.js';")).to.deep.equal([
      'boundaries/capability-switch'
    ]);
    // The bus and kernel code may switch; tests are not checked.
    expect(lint('src/platform/commands/bus.ts', "import { withCapability } from '../tx/index.js';")).to.deep.equal([]);
    expect(lint('src/kernel/ledger/posting.ts', `import { withCapability } from '../../platform/tx/index.js';`)).to.deep.equal([]);
    expect(lint('test/platform/x.test.ts', "import { withCapability } from '../../src/platform/tx/index.js';")).to.deep.equal([]);
    // Other uses of the platform tx module stay fine.
    expect(lint(HANDLER, `import { withTenantTx, currentCapability } from '${tx}';`)).to.deep.equal([]);
  });

  it('lets capability code build readers for its own capability only, and channel code not at all (P2)', function () {
    const tx = '../../../platform/tx/index.js';
    const lending = 'src/capabilities/lending/contract.ts';
    expect(lint(lending, `import { capabilityReader } from '../../platform/tx/index.js'; export const r = capabilityReader('lending');`)).to.deep.equal([]);
    expect(lint(lending, `import { capabilityReader } from '../../platform/tx/index.js'; export const r = capabilityReader('deposits');`)).to.deep.equal([
      'boundaries/capability-switch'
    ]);
    expect(lint(lending, `import { capabilityReader } from '../../platform/tx/index.js'; const c = 'lending'; export const r = capabilityReader(c);`)).to.deep.equal([
      'boundaries/capability-switch'
    ]);
    expect(lint(lending, `import { capabilityReader as cr } from '../../platform/tx/index.js'; export const r = cr('deposits');`)).to.deep.equal([
      'boundaries/capability-switch'
    ]);
    expect(lint(lending, `import { capabilityReader } from '../../platform/tx/index.js'; export const f = capabilityReader;`)).to.deep.equal([
      'boundaries/capability-switch'
    ]);
    expect(lint(HANDLER, `import * as t from '${tx}'; export const r = t.capabilityReader('deposits');`)).to.deep.equal(['boundaries/capability-switch']);
    expect(lint('src/api/fineract/loans.ts', "import { capabilityReader } from '../../platform/tx/index.js';")).to.deep.equal([
      'boundaries/capability-switch'
    ]);
    expect(lint('src/kernel/read.ts', "import { capabilityReader } from '../platform/tx/index.js'; export const r = capabilityReader('kernel');")).to.deep.equal([]);
  });

  it('is on for src/** in eslint.config.js', function () {
    const src = (config as Array<{ files?: string[]; rules?: Record<string, unknown> }>).find((c) =>
      c.files?.includes('src/**/*.ts')
    );
    expect(src?.rules).to.include({
      'boundaries/contracts-only': 'error',
      'boundaries/downward-only': 'error',
      'boundaries/capability-switch': 'error'
    });
  });
});
