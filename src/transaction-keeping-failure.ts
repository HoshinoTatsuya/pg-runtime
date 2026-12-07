import type { PoolClient } from 'pg';

import { abortableDelay } from './abortable-delay';
import { activeFrame } from './active-frame';
import { appSettingNames } from './app-setting-names';
import { beginCommand } from './begin-command';
import { NESTED_TRANSACTION } from './constants/nested-transaction.constant';
import { SESSION_BASELINE } from './constants/session-baseline.constant';
import { TRANSACTION_DEFAULTS } from './constants/transaction-defaults.constant';
import { TRANSACTION_STAGE } from './constants/transaction-stage.constant';
import { isPool } from './is-pool';
import { isRetryable } from './is-retryable';
import { localSettings } from './local-settings';
import { NestedTransactionError } from './nested-transaction.error';
import { notifyObserver } from './notify-observer';
import { resolveRetry } from './resolve-retry';
import { retryDelayMs } from './retry-delay-ms';
import { runAttempt } from './run-attempt';
import { runSavepoint } from './run-savepoint';
import { sessionSourceOf } from './session-source-of';
import { timeoutMs } from './timeout-ms';
import { TransactionRetryAbortedError } from './transaction-retry-aborted.error';
import type { AttemptFailure } from './types/attempt-failure.type';
import type { PoolDatabase } from './types/pool-database.type';
import type { TransactionHandle } from './types/transaction-handle.type';
import type { TransactionOf } from './types/transaction-of.type';
import type { TransactionOptions } from './types/transaction-options.type';

/**
 * A transaction on a separate pool connection, after which the ORIGINAL failure
 * is thrown, and the connection is returned to the pool healthy or destroyed.
 *
 * drizzle-orm 0.45 `db.transaction` on node-postgres has four defects that drizzle-orm 1.0 fixes,
 * checked against a real database (`drizzle-own-transaction.db.spec.ts`; the README's table):
 *  - BEGIN runs BEFORE the try block: when it fails, the connection never returns
 *    to the pool, and ten such failures hang all database access;
 *  - a COMMIT failure on a broken connection is replaced by a ROLLBACK failure,
 *    so the incident analysis starts from a false cause;
 *  - a connection on which the rollback failed is returned to the pool as healthy;
 *  - a server-side session break while the work is waiting is an `'error'` event without a
 *    listener, i.e. a process crash.
 * Here the break is `TransactionConnectionLostError` with the server's cause (not the crash of 0.45
 * and not the "not queryable" failure of the work's next query on 1.0). On top of that, on both
 * lines: a COMMIT the server answered with ROLLBACK is a failure (`CommitRolledBackError`, with
 * the query that aborted the transaction in `cause`), not a success with an empty database; a
 * break after sending COMMIT is `CommitOutcomeUnknownError` (it may have committed), not "it
 * failed"; a nested call on the same pool is refused at once instead of waiting for a second
 * connection.
 *
 * The work gets a Drizzle transaction over the session of this connection: a nested
 * `tx.transaction(...)` becomes a savepoint, not BEGIN/COMMIT inside the
 * outer transaction. The dialect (0.45: `casing`), relational config (0.45 `schema`, 1.0
 * `relations`: `tx.query.*`, including
 * in a nested one), logger and cache are taken from the caller's database, the same way
 * drizzle's `db.transaction` takes them. Calling `transactionKeepingFailure` inside the
 * work of a transaction of the same pool is refused with `NestedTransactionError` (it would wait for
 * a second connection while the outer one holds the first) or, with `nested: savepoint`, becomes
 * a savepoint.
 *
 * As the second argument the work gets the transaction's connection itself, for raw
 * SQL with `$1…$n` (`client.query(text, params)`) in THE SAME transaction (this is how code
 * moved from TypeORM `DataSource.transaction` writes raw SQL next to
 * Drizzle). Controlling the transaction through it (BEGIN/COMMIT/ROLLBACK) is not allowed;
 * `release()` and a query after the transaction ends are a `TransactionClientMisuseError`.
 *
 * `options.signal` stops retries: a new attempt does not start, the pause
 * between attempts and waiting for a pool connection are interrupted. Cancellation does not
 * interrupt work that is already running: the work listens to the signal itself.
 *
 * The transaction type (`Tx`) is inferred from the caller's work: a project declares
 * its own (for example, `AppTransaction`), and it is not compared with the package's
 * Drizzle class (why: see `PoolDatabase`). The `TransactionHandle` constraint
 * keeps the main thing: a root client instead of a transaction does not compile.
 */
export async function transactionKeepingFailure<
  T,
  Db extends PoolDatabase = PoolDatabase,
  Tx extends TransactionHandle = TransactionOf<Db>,
>(db: Db, work: (tx: Tx, client: PoolClient) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
  // `drizzle({ client: pool })` puts the pool into `$client`; `null`/`undefined` is the same refusal, not a TypeError.
  const pool = (db as { $client?: unknown } | null | undefined)?.$client;
  if (!isPool(pool)) {
    throw new Error(
      'transactionKeepingFailure: the database must be over a pg pool (drizzle({ client: pool }))',
    );
  }
  const nested = options.nested ?? NESTED_TRANSACTION.refuse;
  if (!Object.values(NESTED_TRANSACTION).includes(nested)) {
    throw new Error(`transactionKeepingFailure: nested — ${Object.values(NESTED_TRANSACTION).join(' | ')}`);
  }
  const outer = activeFrame(pool);
  if (outer !== undefined) {
    if (nested === NESTED_TRANSACTION.refuse) {
      throw new NestedTransactionError();
    }
    return runSavepoint(outer, work, options);
  }
  if (options.transactionPooler === true && options.resetSession === true) {
    throw new Error(
      'transactionKeepingFailure: resetSession behind a pooler in transaction mode is pointless: the cleanup would go ' +
        'to a foreign server connection; the pooler does the cleanup itself (server_reset_query)',
    );
  }
  if (options.sessionBaseline !== undefined) {
    if (options.resetSession !== true) {
      throw new Error(
        'transactionKeepingFailure: sessionBaseline only together with resetSession (it is the baseline of the session cleanup)',
      );
    }
    if (!Object.values(SESSION_BASELINE).includes(options.sessionBaseline)) {
      throw new Error(
        `transactionKeepingFailure: sessionBaseline — ${Object.values(SESSION_BASELINE).join(' | ')}`,
      );
    }
  }
  if (options.sessionStateCheck !== undefined && options.transactionPooler !== true) {
    throw new Error(
      'transactionKeepingFailure: sessionStateCheck only together with transactionPooler (it checks the pooler server connection)',
    );
  }
  const begin = beginCommand(options);
  const settings = localSettings(options);
  const appSettings = appSettingNames(options);
  const retry = resolveRetry(options.retry);
  const rollbackTimeoutMs =
    timeoutMs('rollbackTimeoutMs', options.rollbackTimeoutMs) ?? TRANSACTION_DEFAULTS.ROLLBACK_TIMEOUT_MS;
  const source = sessionSourceOf(db, pool);
  for (let attempt = 1; ; attempt += 1) {
    const failure: AttemptFailure = { stage: TRANSACTION_STAGE.begin, error: undefined };
    try {
      return await runAttempt({
        pool,
        source,
        begin,
        settings,
        appSettings,
        work,
        options,
        rollbackTimeoutMs,
        failure,
      });
    } catch (error) {
      // A failure after cancellation is not retried: the caller has already left.
      let willRetry = false;
      let thrown: unknown = error;
      try {
        willRetry =
          attempt < retry.attempts &&
          options.signal?.aborted !== true &&
          isRetryable(failure.error ?? error, failure.stage, retry);
      } catch (callbackFailure) {
        // `retry.when` threw (`TransactionCallbackError`): no retry, its failure is thrown.
        thrown = callbackFailure;
      }
      notifyObserver(options.observer?.attemptFailed, { attempt, stage: failure.stage, error, willRetry });
      if (!willRetry) {
        throw thrown;
      }
      try {
        await abortableDelay(retryDelayMs(attempt, retry.backoffMs, Math.random), options.signal);
      } catch (reason) {
        throw new TransactionRetryAbortedError(reason, error);
      }
    }
  }
}
