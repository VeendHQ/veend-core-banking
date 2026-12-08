/**
 * Proves the banking lint restrictions in eslint.config.js fire (hand-off §3).
 */

import { expect } from 'chai';
import { Linter } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import { bankingRestrictedSyntax } from '../../../eslint.config.js';

function lint(code: string): string[] {
  const linter = new Linter({ configType: 'flat' });
  const messages = linter.verify(code, [
    {
      files: ['**/*.ts'],
      languageOptions: { parser: tsParser as Linter.Parser },
      rules: { 'no-restricted-syntax': ['error', ...bankingRestrictedSyntax] }
    }
  ], 'src/platform/example.ts');
  return messages.map((m) => m.message);
}

describe('lint: banking restrictions', function () {
  it('bans Model.sync() (G1)', function () {
    expect(lint('await Loan.sync({ alter: true });')).to.have.length(1);
    expect(lint('sequelize.sync();')[0]).to.match(/Model\.sync\(\) is banned/);
  });

  it('does not flag unrelated calls', function () {
    expect(lint('fs.readFileSync(p); syncNow(); obj.synchronise();')).to.deep.equal([]);
  });
});
