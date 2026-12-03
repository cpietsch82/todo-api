// eslint.config.mjs
import { defineConfig } from 'eslint/config';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

// import paths: ../ only for env.ts and package.json (outside of src), @/ for everything else; the old aliases are gone
/** @type {import('eslint').Linter.RuleEntry} */
const importPathRule = ['error', {
  patterns: [
    {
      regex: '^\\.\\./(?!(\\.\\./)*(env|package\\.json)$)',
      message: 'Import from outside the own folder via @/ (only env and package.json stay relative).',
    },
    {
      group: ['@modules/*', '@utils/*', '@middleware/*', '@db/*'],
      message: 'Old alias: use @/modules, @/utils, @/middleware or @/db.',
    },
  ],
}];

export default defineConfig(
  // ignored directories (replaces .eslintignore)
  {
    ignores: ['dist/', 'node_modules/', '**/*.d.ts'],
  },

  // base rules for all files except the tests (they only check the import paths, see below)
  { ...js.configs.recommended, ignores: ['src/**/*.test.ts'] },

  // root config files: no project-based parsing
  {
    files: ['*.config.ts', '*.config.js'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parser: tseslint.parser,
      globals: { ...globals.node },
      // no parserOptions.project here
    },
  },
  // TypeScript source files with full type checking
  {
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.test.ts'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parser: tseslint.parser,
      globals: {
        ...globals.node,  // process, require, __dirname etc.
      },
      parserOptions: {
        project: './tsconfig.json', // enables type-aware rules
      },
    },
    rules: {
      // adjust as needed:
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': 'error',
      '@typescript-eslint/explicit-function-return-type': 'off',

      // no-namespace: forbid namespaces, but allow declare blocks
      '@typescript-eslint/no-namespace': ['error', {
        allowDeclarations: true,   // allowed: declare namespace Foo { ... }
        allowDefinitionFiles: true, // allows namespaces in .d.ts files
      }],

      'no-restricted-imports': importPathRule,
    },
  },
  // test files under src: only the import rule, without type checking; the plugin is registered so that their
  // eslint-disable comments for @typescript-eslint rules stay valid
  {
    files: ['src/**/*.test.ts'],
    plugins: { '@typescript-eslint': tseslint.plugin },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    languageOptions: {
      parser: tseslint.parser,
      globals: { ...globals.node },
    },
    rules: {
      'no-restricted-imports': importPathRule,
    },
  },
);