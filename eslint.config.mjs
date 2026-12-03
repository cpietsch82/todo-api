// eslint.config.mjs
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

// Importpfade: ../ nur für env.ts und package.json (außerhalb von src), sonst @/; die alten Aliase gibt es nicht mehr
const importPathRule = ['error', {
  patterns: [
    {
      regex: '^\\.\\./(?!(\\.\\./)*(env|package\\.json)$)',
      message: 'Außerhalb des eigenen Ordners über @/ importieren (nur env und package.json bleiben relativ).',
    },
    {
      group: ['@modules/*', '@utils/*', '@middleware/*', '@db/*'],
      message: 'Alte Aliase: @/modules, @/utils, @/middleware, @/db verwenden.',
    },
  ],
}];

export default tseslint.config(
  // Ignorierte Verzeichnisse (ersetzt .eslintignore)
  {
    ignores: ['dist/', 'node_modules/', '**/*.d.ts'],
  },

  // Basis-Regeln für alle Dateien außer den Tests (die prüfen nur die Importpfade, siehe unten)
  { ...js.configs.recommended, ignores: ['src/**/*.test.ts'] },

  // ✅ Root-Config-Dateien: kein project-basiertes Parsen
  {
    files: ['*.config.ts', '*.config.js'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parser: tseslint.parser,
      globals: { ...globals.node },
      // kein parserOptions.project hier
    },
  },
  // TypeScript-Quelldateien mit vollem Typecheck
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
        project: './tsconfig.json', // aktiviert typbasierte Regeln
      },
    },
    rules: {
      // Anpassen nach Bedarf:
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': 'error',
      '@typescript-eslint/explicit-function-return-type': 'off',

      // no-namespace: Namespaces verbieten, aber declare-Blöcke erlauben
      '@typescript-eslint/no-namespace': ['error', {
        allowDeclarations: true,   // erlaubt: declare namespace Foo { ... }
        allowDefinitionFiles: true, // erlaubt Namespaces in .d.ts-Dateien
      }],

      'no-restricted-imports': importPathRule,
    },
  },
  // Testdateien unter src: nur die Importregel, ohne Typecheck; das Plugin ist registriert, damit ihre
  // eslint-disable-Kommentare für @typescript-eslint-Regeln gültig bleiben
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