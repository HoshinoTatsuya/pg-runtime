import type { SQL } from 'drizzle-orm';
import type { PoolClient } from 'pg';

import type { DrizzleSessionSource } from './drizzle-session-source.type';

/**
 * A transaction inside whose work the code runs (AsyncLocalStorage).
 * `ended` means the work returned: a continuation that outlived it (a timer, a forgotten
 * await) no longer counts as nested.
 */
export interface TransactionFrame {
  readonly pool: object;
  /** The drizzle transaction of this work: the nested SAVEPOINT/RELEASE/ROLLBACK TO go through it. */
  readonly transaction: { execute(query: SQL): PromiseLike<unknown> };
  readonly client: PoolClient;
  /** What the session of a nested savepoint is built from: the database's dialect, schema, logger and cache. */
  readonly source: DrizzleSessionSource;
  /** Nesting depth: 0 is the outer transaction; the savepoint is `sp${depth + 1}`. */
  readonly depth: number;
  /** The outer transaction runs with `transactionPooler`: the pooler guard sits on its connection. */
  readonly transactionPooler: boolean;
  ended: boolean;
}
