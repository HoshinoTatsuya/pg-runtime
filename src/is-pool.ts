import type { Pool } from 'pg';

/**
 * A pg pool, by shape (`connect`, `totalCount`, `idleCount`), not
 * `instanceof Pool`: with two copies of pg in a monorepo (the package and the service)
 * the pool class is different, and an honest pool would be rejected. A client (`Client`) does not have
 * the pool shape: it has no counters.
 */
export function isPool(value: unknown): value is Pool {
  const candidate = value as { connect?: unknown; totalCount?: unknown; idleCount?: unknown } | null;
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof candidate.connect === 'function' &&
    typeof candidate.totalCount === 'number' &&
    typeof candidate.idleCount === 'number'
  );
}
