import tseslint from '@typescript-eslint/eslint-plugin';

export default [
  { ignores: ['dist/', 'node_modules/'] },
  ...tseslint.configs['flat/recommended-type-checked'].map((config) => ({
    ...config,
    files: ['src/**/*.ts'],
  })),
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // Fastify hooks and handlers without a callback must be async.
      '@typescript-eslint/require-await': 'off',
    },
  },
];
