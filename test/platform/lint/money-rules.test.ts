/**
 * N1: the money lint rules (eslint-rules/money.js) report exactly the lines marked "expect:" in the
 * fixtures. S2 acceptance: "Lint fails on `amount * 1`".
 */

import { expect } from 'chai';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import { moneyPlugin, moneyRules } from '../../../eslint.config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const fixtures = path.join(root, 'test/platform/lint/fixtures');

function expectedLines(file: string): Array<{ line: number; rule: string }> {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .flatMap((text, i) => {
      const m = /\/\/ expect: (\S+)/.exec(text);
      return m ? [{ line: i + 1, rule: m[1] }] : [];
    });
}

async function reported(file: string): Promise<Array<{ line: number; rule: string }>> {
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ['**/*.ts'],
        languageOptions: {
          parser: tsParser,
          parserOptions: { project: './tsconfig.test.json', tsconfigRootDir: root }
        },
        plugins: { money: moneyPlugin },
        rules: moneyRules
      }
    ]
  });
  const [result] = await eslint.lintFiles([file]);
  const fatal = result.messages.filter((m) => m.fatal);
  if (fatal.length) throw new Error(fatal.map((m) => m.message).join('\n'));
  return result.messages.map((m) => ({ line: m.line, rule: m.ruleId ?? '' }));
}

describe('lint: money rules (N1)', function () {
  this.timeout(60_000);

  for (const fixture of ['money-coercion.fixture.ts', 'number-money.fixture.ts']) {
    it(`reports exactly the marked lines in ${fixture}`, async function () {
      const file = path.join(fixtures, fixture);
      const got = (await reported(file)).sort((x, y) => x.line - y.line);
      // A line may be reported by both rules or twice by one; compare the set of (line, rule).
      const unique = [...new Map(got.map((g) => [`${g.line}:${g.rule}`, g])).values()];
      expect(unique).to.deep.equal(expectedLines(file));
    });
  }
});
