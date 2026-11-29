import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { npmVersion } from 'drizzle-orm/version';

import { DRIZZLE_LINE } from '../../../src/testing/drizzle-line';

/**
 * The 1.0 run really loads drizzle-orm 1.0: the version of test-deps/drizzle-1, not the root
 * 0.45 (a mapping that silently fell back to the root copy would make the second run a repeat
 * of the first). The 0.45 counterpart is src/drizzle-line.drizzle-045.spec.ts.
 */
it('drizzle-orm of this run is the one test-deps/drizzle-1 declares', () => {
  const declared = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as {
    devDependencies: Record<string, string>;
  };
  expect(npmVersion).toBe(declared.devDependencies['drizzle-orm']);
  expect(DRIZZLE_LINE).toBe('1');
});
