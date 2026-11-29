import type { Pool, PoolClient } from 'pg';

import { acquireAdvisoryLock } from './acquire-advisory-lock';
import { activeFrame } from './active-frame';
import { advisoryLockKeySql } from './advisory-lock-key-sql';
import { AdvisoryLockLostError } from './advisory-lock-lost.error';
import { connectAbortable } from './connect-abortable';
import { TRANSACTION_DEFAULTS } from './constants/transaction-defaults.constant';
import { guardedClient } from './guarded-client';
import { isPool } from './is-pool';
import { lockWaitSettings } from './lock-wait-settings';
import { NestedTransactionError } from './nested-transaction.error';
import { openTransaction } from './open-transaction';
import { poolOf } from './pool-of';
import { PoolerIncompatibleError } from './pooler-incompatible.error';
import { queryWithCeiling } from './query-with-ceiling';
import { removeWorkListeners } from './remove-work-listeners';
import { toError } from './to-error';
import { TransactionLeftOpenError } from './transaction-left-open.error';
import type { AdvisoryLockKey } from './types/advisory-lock-key.type';
import type { AdvisoryLockOptions } from './types/advisory-lock-options.type';
import type { PoolDatabase } from './types/pool-database.type';

/**
 * Work under a session advisory lock (`pg_advisory_lock`) on a separate
 * pool connection: the work runs OUTSIDE a transaction (a long process with its own
 * transactions), and this connection holds the lock. After the work, `pg_advisory_unlock`
 * with the `TRANSACTION_DEFAULTS.ROLLBACK_TIMEOUT_MS` ceiling; if it fails, does not answer
 * or answers "not held", the connection is destroyed, and the server releases the lock
 * together with the session: a connection holding a foreign lock never returns to the pool.
 *
 * The work runs outside a package transaction and must close its own transactions:
 * after the work, a separate parameterless query checks whether a transaction was left
 * open (`BEGIN` without `COMMIT`/`ROLLBACK`, aborted by a failure). If one was,
 * the connection is destroyed (the server rolls it back and releases the lock), and
 * `TransactionLeftOpenError` is thrown; otherwise the connection would go to the pool "idle in
 * transaction", and the next owner would write into a foreign transaction. A session
 * break that arrives before the work returns is `AdvisoryLockLostError`: the server released
 * the lock in the middle of the work, and another session could have taken it.
 *
 * The work gets the lock's connection, for queries in the same session; `release()`
 * and `end()` through it are a `TransactionClientMisuseError` (the connection with the lock would go
 * to the pool or be closed past it), and so is a query after the work returns.
 * The database is drizzle over a pool or a pg pool itself.
 *
 * Inside the work of a transaction of the same pool: `NestedTransactionError` before touching
 * the pool: the call would wait for a second connection while the transaction holds the first (with
 * `max` such calls the pool stalls forever). A transaction-level lock is `withAdvisoryLock`.
 *
 * Behind a pooler in transaction mode, a session lock does not work (it stays on the
 * server connection that another client will get); use `withAdvisoryLock` there;
 * `transactionPooler: true` is refused before connecting.
 */
export async function withSessionAdvisoryLock<T>(
  db: PoolDatabase | Pool,
  key: AdvisoryLockKey,
  work: (client: PoolClient) => Promise<T>,
  options: AdvisoryLockOptions,
): Promise<T> {
  const pool = poolOf(db);
  if (!isPool(pool)) {
    throw new Error(
      'withSessionAdvisoryLock: the database must be a pg pool or drizzle over one (drizzle({ client: pool }))',
    );
  }
  if (options.transactionPooler === true) {
    throw new PoolerIncompatibleError([
      'a session advisory lock behind a pooler in transaction mode stays on the pooler server connection ' +
        '(the unlock goes to another server connection); use withAdvisoryLock',
    ]);
  }
  if (activeFrame(pool) !== undefined) {
    throw new NestedTransactionError(
      'withSessionAdvisoryLock inside the work of a transaction of the same pool: the call would wait for a second connection while ' +
        'the transaction holds the first, a pool deadlock. A lock for this transaction is withAdvisoryLock ' +
        '(pg_advisory_xact_lock); a session lock is a call outside the transaction work',
    );
  }
  const lockKey = advisoryLockKeySql(key);
  const wait = lockWaitSettings(options);
  const client = await connectAbortable(pool, options.signal);
  let broken: Error | undefined;
  // We closed the socket (query ceiling): the following "Connection terminated" is
  // our own action, the cause is already recorded.
  let destroying = false;
  // A session break while the connection is checked out: without a listener, a process crash.
  const onError = (error: Error): void => {
    if (!destroying) {
      broken ??= error;
    }
  };
  client.on('error', onError);
  const markDestroying = (): void => {
    destroying = true;
  };
  let workReturned = false;
  let guarded: PoolClient | undefined;
  try {
    await acquireAdvisoryLock(
      client,
      'pg_try_advisory_lock',
      lockKey,
      wait.timeoutMs,
      wait.pollMs,
      options.signal,
      (reason) => {
        markDestroying();
        broken ??= toError(reason);
      },
    );
    let settled: { readonly value: T } | { readonly error: unknown };
    guarded = guardedClient(client, () => workReturned, false);
    try {
      settled = { value: await work(guarded) };
    } catch (error) {
      settled = { error };
    }
    workReturned = true;
    const workError = 'error' in settled ? settled.error : undefined;
    if (broken !== undefined) {
      // The break arrived BEFORE the work returned: the server released the lock in the middle of the work, and
      // another session could have taken it; mutual exclusion is violated.
      throw new AdvisoryLockLostError(lockKey.label, broken, workError);
    }
    const open = await openTransaction(client, markDestroying);
    if (open.state === 'open') {
      broken = new TransactionLeftOpenError(lockKey.label, workError);
      throw broken;
    }
    if (open.state === 'failed') {
      // The server answered, but not the question: "could not determine" is a refusal.
      broken = open.error;
      throw open.error;
    }
    if (open.state === 'unreachable') {
      // The connection broke after the work (or the network froze): the server releases the lock
      // together with the session; the outcome of the work is its own.
      broken = open.error;
    } else {
      const unlock = await queryWithCeiling(
        client,
        `SELECT pg_advisory_unlock(${lockKey.expression}) AS released`,
        TRANSACTION_DEFAULTS.ROLLBACK_TIMEOUT_MS,
        markDestroying,
        undefined,
        [lockKey.value],
      );
      if (!unlock.ok) {
        broken = unlock.error;
      } else if ((unlock.result as { rows?: Array<{ released?: unknown }> }).rows?.[0]?.released !== true) {
        broken = new Error(
          `advisory lock ${lockKey.label} was not held by this session at the end of the work`,
        );
      }
    }
    if ('error' in settled) {
      throw settled.error;
    }
    return settled.value;
  } finally {
    workReturned = true;
    if (guarded !== undefined) {
      removeWorkListeners(guarded);
    }
    client.off('error', onError);
    client.release(broken);
  }
}
