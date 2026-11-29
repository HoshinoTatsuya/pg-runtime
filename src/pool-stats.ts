import { isPool } from './is-pool';
import { poolOf } from './pool-of';
import type { PoolDatabase } from './types/pool-database.type';
import type { PoolStats } from './types/pool-stats.type';

/**
 * A pool snapshot for metrics: total, idle, checked out, waiting for a connection. Growth of
 * `waiting` with a small `inUse` is impossible: with `inUse === total` and growing
 * `waiting` the limit is set by the pool, not the database.
 */
export function poolStats(target: PoolDatabase | object): PoolStats {
  const pool = poolOf(target);
  if (!isPool(pool)) {
    throw new Error('poolStats: expected a pg pool or a drizzle database over one');
  }
  return {
    total: pool.totalCount,
    idle: pool.idleCount,
    inUse: pool.totalCount - pool.idleCount,
    waiting: pool.waitingCount,
  };
}
