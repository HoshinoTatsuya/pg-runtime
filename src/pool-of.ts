import { isPool } from './is-pool';

/**
 * The pool from a "pg pool or drizzle over one" argument (`drizzle({ client: pool })` puts the pool into
 * `$client`). `null`/`undefined` and anything without a pool give `undefined`, not a
 * TypeError reading `$client`: the caller refuses with its own clear text.
 */
export function poolOf(target: unknown): unknown {
  return isPool(target) ? target : (target as { $client?: unknown } | null | undefined)?.$client;
}
