import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import { fileURLToPath } from 'url';
import path from 'path';
import moneyPlugin from './eslint-rules/money.js';
import boundariesPlugin, { boundaryRules } from './eslint-rules/boundaries.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Banking non-negotiables enforced as syntax restrictions on src/** (engineering hand-off §3).
 * Exported so test/platform/lint tests can prove each restriction fires.
 */
export { moneyPlugin, boundariesPlugin, boundaryRules };

/** N1 money rules (eslint-rules/money.js); typed, so they run where projectService is on. */
export const moneyRules = {
  'money/no-coercion': 'error',
  'money/no-number-money': 'error'
};

export const bankingRestrictedSyntax = [
  {
    // G1 / ADR-002: schemas change only through versioned migrations in db/migrations.
    selector: "CallExpression[callee.property.name='sync']",
    message: 'Model.sync() is banned (G1). Change the schema with a migration in db/migrations.'
  }
];

export default [
  {
    ignores: ['node_modules/', 'coverage/', 'template/', 'views/', 'docs/', 'dist/', '**/*.js', 'test/platform/lint/fixtures/']
  },
  {
    files: ['src/**/*.d.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module'
      },
      globals: {}
    },
    plugins: { '@typescript-eslint': tsPlugin },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': 'off',
      'no-console': 'off'
    }
  },
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        projectService: {
          allowDefaultProject: ['src/types/express.d.ts']
        },
        tsconfigRootDir: __dirname
      },
      globals: {}
    },
    plugins: { '@typescript-eslint': tsPlugin, money: moneyPlugin, boundaries: boundariesPlugin },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-console': 'off',
      'no-restricted-syntax': ['error', ...bankingRestrictedSyntax],
      ...moneyRules,
      // N8 / ADR-011 (S11): contract.ts only across kernel areas and capabilities; layers downwards only.
      ...boundaryRules
    }
  },
  {
    // The framework's own folders (boilerplate that predates Fineract-Mod) type loosely. Those style rules
    // are warnings there so CI can gate on errors; the banking, money and boundary rules stay errors.
    // New Fineract-Mod code (platform, kernel, capabilities, api, jobs, config) gets no such allowance.
    files: ['src/services/**/*.ts', 'src/mcp/**/*.ts', 'src/controllers/**/*.ts', 'src/models/**/*.ts', 'src/routes/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-this-alias': 'warn',
      '@typescript-eslint/no-unsafe-function-type': 'warn',
      '@typescript-eslint/ban-ts-comment': 'warn',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }]
    }
  },
  {
    files: ['test/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        project: './tsconfig.test.json',
        tsconfigRootDir: __dirname
      },
      globals: {}
    },
    plugins: { '@typescript-eslint': tsPlugin },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-console': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-expressions': 'off',
      '@typescript-eslint/ban-ts-comment': ['error', { 'ts-nocheck': 'allow-with-description' }]
    }
  },
  {
    // test/globals.d.ts pulls in the chai augmentation the only way a global .d.ts can.
    files: ['test/**/*.d.ts'],
    rules: { '@typescript-eslint/triple-slash-reference': 'off' }
  }
];
