import { deepFreeze } from '../deep-freeze';

/**
 * What to do with `transactionKeepingFailure` called INSIDE the work of another
 * transaction of the same pool. The outer call holds a connection, the inner one would wait for
 * a second: with `max` parallel outer calls this is a pool deadlock
 * (`connectionTimeoutMillis` defaults to 0, wait forever).
 */
export const NESTED_TRANSACTION = {
  /** Default: refused with `NestedTransactionError` before touching the pool. */
  refuse: 'refuse',
  /** A savepoint in the outer transaction (`SAVEPOINT`): rolling back the nested one does not touch the outer one. */
  savepoint: 'savepoint',
} as const;

deepFreeze(NESTED_TRANSACTION);
