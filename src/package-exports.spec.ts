import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The exports map is the API boundary: a dist file outside it is unavailable to a consumer.
 * Every entry leads to an existing source module, typesVersions mirrors
 * the subpaths for moduleResolution node10 (it does not read exports), and the root entry
 * matches main/types for those who read only them.
 */
const ROOT = join(__dirname, '..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  main: string;
  types: string;
  exports: Record<string, string | Conditions | { import: Conditions; require: Conditions }>;
  typesVersions?: Record<string, Record<string, string[]>>;
};
const SUBPATHS: readonly string[] = [];

interface Conditions {
  types: string;
  default: string;
}

/** Entry conditions: a single set (`types`/`default`) or separate ones for import (`.d.mts`) and require (`.d.ts`). */
const conditionsOf = (target: unknown): Conditions[] => {
  if (typeof target !== 'object' || target === null) {
    throw new Error(`entry without conditions: ${String(target)}`);
  }
  const record = target as Record<string, Conditions>;
  return 'import' in record
    ? [record['import'] as Conditions, record['require'] as Conditions]
    : [target as Conditions];
};

describe('the package exports map', () => {
  it('the entries are exactly the root, the declared subpaths and package.json', () => {
    expect(Object.keys(manifest.exports).sort()).toEqual(
      ['.', './package.json', ...SUBPATHS.map((name) => `./${name}`)].sort(),
    );
  });

  it('every entry leads to an existing source module; the root matches main/types', () => {
    const targets = Object.entries(manifest.exports).filter(([key]) => key !== './package.json');
    for (const [, target] of targets) {
      for (const conditions of conditionsOf(target)) {
        expect(conditions.types.replace(/\.d\.m?ts$/, '')).toBe(conditions.default.replace(/\.js$/, ''));
        expect(
          existsSync(join(ROOT, conditions.default.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts'))),
        ).toBe(true);
      }
    }
    const root = conditionsOf(manifest.exports['.']);
    expect(root[root.length - 1]).toEqual({ types: manifest.types, default: manifest.main });
    expect(targets.length).toBe(1 + SUBPATHS.length);
  });

  it('an ESM consumer gets its own .d.mts declarations by the import condition, CJS gets .d.ts by require', () => {
    // The package is "type": "commonjs": without .d.mts an ESM consumer read .d.ts, drizzle from
    // them resolved to .d.cts, while in the consumer it resolved to .d.ts, and withTenant(tx) gave
    // TS2345. The .d.mts files themselves are built by scripts/emit-esm-types.cjs; whether they reach
    // the consumer is checked by scripts/consumer-matrix.sh.
    const targets = Object.entries(manifest.exports).filter(([key]) => key !== './package.json');
    const split = targets.filter(
      ([, target]) =>
        typeof target === 'object' && target !== null && 'import' in target && 'require' in target,
    );
    expect(split.map(([key]) => key)).toEqual(targets.map(([key]) => key));
    for (const [, target] of split) {
      const [esm, cjs] = conditionsOf(target);
      expect(esm?.types).toMatch(/\.d\.mts$/);
      expect(cjs?.types).toMatch(/[^m]\.d\.ts$/);
      expect(esm?.default).toBe(cjs?.default);
    }
  });

  it('typesVersions mirrors the subpaths', () => {
    const mirrored = manifest.typesVersions?.['*'] ?? {};
    expect(Object.keys(mirrored).sort()).toEqual([...SUBPATHS].sort());
    for (const name of SUBPATHS) {
      const conditions = conditionsOf(manifest.exports[`./${name}`]);
      expect(mirrored[name]).toEqual([conditions[conditions.length - 1]?.types]);
    }
  });
});
