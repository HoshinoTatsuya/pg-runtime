import type { PoolClient } from 'pg';

import { acquireAdvisoryLock } from './acquire-advisory-lock';
import { advisoryLockKeySql } from './advisory-lock-key-sql';
import { lockWaitSettings } from './lock-wait-settings';
import { transactionKeepingFailure } from './transaction-keeping-failure';
import type { AdvisoryLockKey } from './types/advisory-lock-key.type';
import type { AdvisoryXactLockOptions } from './types/advisory-xact-lock-options.type';
import type { PoolDatabase } from './types/pool-database.type';
import type { TransactionHandle } from './types/transaction-handle.type';
import type { TransactionOf } from './types/transaction-of.type';

/**
 * Work in a transaction under a transaction advisory lock (`pg_advisory_xact_lock`):
 * the lock is taken by the first statement and released by the end of the transaction, also on a
 * break, without an explicit unlock. If the lock is busy longer than `timeoutMs`,
 * `AdvisoryLockTimeoutError`, the work does not start. The other options are the options of
 * `transactionKeepingFailure` (a retry also retries taking the lock).
 */
export async function withAdvisoryLock<
  T,
  Db extends PoolDatabase = PoolDatabase,
  Tx extends TransactionHandle = TransactionOf<Db>,
>(
  db: Db,
  key: AdvisoryLockKey,
  work: (tx: Tx, client: PoolClient) => Promise<T>,
  options: AdvisoryXactLockOptions,
): Promise<T> {
  const lockKey = advisoryLockKeySql(key);
  const wait = lockWaitSettings(options);
  const { timeoutMs: _timeoutMs, pollMs: _pollMs, ...transactionOptions } = options;
  return transactionKeepingFailure<T, Db, Tx>(
    db,
    async (tx, client) => {
      await acquireAdvisoryLock(
        client,
        'pg_try_advisory_xact_lock',
        lockKey,
        wait.timeoutMs,
        wait.pollMs,
        options.signal,
        // The socket was closed on a polling query: the transaction will see the break on ROLLBACK
        // and destroy the connection itself.
        () => undefined,
      );
      return work(tx, client);
    },
    transactionOptions,
  );
}
