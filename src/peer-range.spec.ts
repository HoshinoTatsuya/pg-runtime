import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The package builds drizzle's transaction from drizzle's internals (`db._.session`, the positional
 * `NodePgSession` / `NodePgTransaction` constructors), which have changed between release candidates
 * (1.0 added a fifth constructor argument). So the drizzle-orm 1.0 peer range admits only the release
 * candidate the suite runs on: a wider range would promise compatibility with constructors nobody has
 * run. Moving to the next one means running the suite on it and moving the range here with it.
 */
const ROOT = join(__dirname, '..');
const read = (path: string): Record<string, Record<string, string> | undefined> =>
  JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as Record<string, Record<string, string> | undefined>;

/** `1.0.0-rc.6` → `1.0.0-rc.7`: the first version the suite has not run. */
const nextReleaseCandidate = (version: string): string => {
  const match = /^(\d+\.\d+\.\d+-rc\.)(\d+)$/.exec(version);
  if (match === null) {
    throw new Error(`not a release candidate: ${version}`);
  }
  return `${match[1]}${Number(match[2]) + 1}`;
};

describe('the drizzle-orm peer range', () => {
  const peer = read('package.json').peerDependencies?.['drizzle-orm'];
  const line045 = read('package.json').devDependencies?.['drizzle-orm'];
  const line1 = read('test-deps/drizzle-1/package.json').devDependencies?.['drizzle-orm'];

  it('the suite runs on one 0.45 and one 1.0 release (the versions the range is checked against)', () => {
    expect([line045, line1]).toEqual([
      expect.stringMatching(/^0\.45\.\d+$/),
      expect.stringMatching(/^1\.0\.0-rc\.\d+$/),
    ]);
  });

  it('admits 0.45 from the tested patch and, on 1.0, only the tested release candidate', () => {
    expect(peer).toBe(`>=${line045} <0.46 || >=${line1} <${nextReleaseCandidate(line1 as string)}`);
  });
});
