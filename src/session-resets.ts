import type { PoolClient } from 'pg';

/**
 * Session cleanup with the `connect` baseline, per pool connection: the snapshot
 * of the state after connect is taken once per connection (the first transaction
 * with `resetSession`), and the cleanup query is built from it at the same time. When the connection
 * is destroyed, the entry goes away with it.
 */
export const SESSION_RESETS = new WeakMap<PoolClient, string>();
