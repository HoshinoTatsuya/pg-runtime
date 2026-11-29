/**
 * The full suite runs ONLY through `pnpm test` (jest-groups: groups of
 * ≤300 tests, ≤2 workers, sequentially). Direct `jest` is for one or two
 * files, and also with --maxWorkers=2.
 */
/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/*.spec.ts'],
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }] },
  // README examples import the package by name, like a consumer (src/examples.db.spec.ts).
  moduleNameMapper: { '^@hoshinotatsuya/pg-runtime$': '<rootDir>/src/index.ts' },
  maxWorkers: 2,
  clearMocks: true,
  restoreMocks: true,
};
