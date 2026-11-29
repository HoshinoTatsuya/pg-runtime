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
  // Specs for drizzle-orm 0.45 only are `*.drizzle-045.*` here; specs for 1.0 only live in
  // test-deps/drizzle-1/specs and run in jest.drizzle-1.config.js.
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }] },
  // README examples import the package by name, like a consumer (src/examples.db.spec.ts).
  moduleNameMapper: { '^@hoshinotatsuya/pg-runtime$': '<rootDir>/src/index.ts' },
  maxWorkers: 2,
  clearMocks: true,
  restoreMocks: true,
};
