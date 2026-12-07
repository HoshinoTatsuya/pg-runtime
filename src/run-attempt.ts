import type { PoolClient } from 'pg';

import { commitFailure } from './commit-failure';
import { CommitRolledBackError } from './commit-rolled-back.error';
import { connectAbortable } from './connect-abortable';
import { APP_SETTINGS_RESET_SQL } from './constants/app-settings-reset.constant';
import { COMMIT_PROBE } from './constants/commit-probe.constant';
import { IN_FAILED_TRANSACTION } from './constants/in-failed-transaction.constant';
import { NO_ACTIVE_TRANSACTION } from './constants/no-active-transaction.constant';
import { SESSION_BASELINE } from './constants/session-baseline.constant';
import { SESSION_PROBE_SQL } from './constants/session-probe.constant';
import { SESSION_RESET_SQL } from './constants/session-reset.constant';
import { SQLSTATE_PATTERN } from './constants/sqlstate-pattern.constant';
import { TRANSACTION_COMMAND } from './constants/transaction-command.constant';
import { TRANSACTION_STAGE } from './constants/transaction-stage.constant';
import { drizzleTransaction } from './drizzle-transaction';
import { guardedClient } from './guarded-client';
import { ManualTransactionControlError } from './manual-transaction-control.error';
import { notifyObserver } from './notify-observer';
import { ownQueryError } from './own-query-error';
import { queryWithCeiling } from './query-with-ceiling';
import { removeWorkListeners } from './remove-work-listeners';
import { sessionLeak } from './session-leak';
import { sessionResetSql } from './session-reset-sql';
import { SESSION_RESETS } from './session-resets';
import { sessionStateOf } from './session-state-of';
import { toError } from './to-error';
import { trackedQuery } from './tracked-query';
import { TransactionCallbackError } from './transaction-callback.error';
import { TransactionConnectionLostError } from './transaction-connection-lost.error';
import { TRANSACTION_CONTEXT } from './transaction-context';
import type { AttemptInput } from './types/attempt-input.type';
import type { SessionState } from './types/session-state.type';
import type { TransactionFrame } from './types/transaction-frame.type';
import type { TransactionHandle } from './types/transaction-handle.type';
import type { TransactionStage } from './types/transaction-stage.type';

/**
 * One transaction attempt on its own pool connection.
 *
 * The `'error'` handler is attached right after checkout: pg-pool removes its own, and a
 * server-side session break without an active query (idle_in_transaction timeout,
 * pg_terminate_backend, restart, failover, RST) would be `emit('error')` without a
 * listener, i.e. a process crash. The break is remembered: the connection is destroyed,
 * and `TransactionConnectionLostError` with the server's cause is thrown, not the "not
 * queryable" of the work's next query. The handler is removed right before
 * `release`, and the pool attaches its own at the same moment.
 *
 * Behind a pooler in transaction mode (`transactionPooler`), the server connection
 * state is checked: a snapshot in the same message as BEGIN and in the same message as
 * COMMIT/ROLLBACK (the pooler holds the server connection until ready after the whole
 * message). A difference is a `SessionStateLeakError`. Not checked when the
 * transaction was already gone at the end (the work ended it itself, COMMIT failed):
 * the pooler could have sent the query to another server connection.
 */
export async function runAttempt<T, Tx extends TransactionHandle>(input: AttemptInput<T, Tx>): Promise<T> {
  const { pool, source, begin, settings, appSettings, work, options, rollbackTimeoutMs, failure } = input;
  const wrap = options.wrapFailure ?? ((_stage: TransactionStage, error: unknown) => error);
  failure.stage = TRANSACTION_STAGE.begin;
  const waitStarted = performance.now();
  let client: PoolClient;
  try {
    client = await connectAbortable(pool, options.signal);
  } catch (error) {
    failure.error = error;
    throw error;
  }
  notifyObserver(options.observer?.connectionAcquired, { waitMs: performance.now() - waitStarted });
  let broken: Error | undefined;
  let lost: { readonly stage: TransactionStage; readonly error: Error } | undefined;
  // We closed the socket (ROLLBACK ceiling): the following "Connection terminated" is
  // our own action, not a break by the server.
  let destroying = false;
  const onError = (error: Error): void => {
    if (destroying) {
      return;
    }
    lost ??= { stage: failure.stage, error };
    broken ??= error;
  };
  client.on('error', onError);
  const markDestroying = (): void => {
    destroying = true;
  };
  // The transaction has already ended (COMMIT answered, including with ROLLBACK; the work
  // ended it itself): a ROLLBACK after it would only give the 25P01 warning.
  let ended = false;
  // The work has returned (with success or failure): its queries from now on are foreign. Such a query
  // would go into the connection's queue AFTER our COMMIT, i.e. outside the
  // transaction, and after release into the transaction of the connection's next owner.
  let workReturned = false;
  // The server error that aborted the transaction, if the work caught it and COMMIT answers ROLLBACK:
  // the last failure with a SQLSTATE other than 25P02, which every query after the abort gets.
  let abortCause: Error | undefined;
  const onQueryError = (error: unknown): void => {
    const code = (error as { code?: unknown } | null)?.code;
    if (
      error instanceof Error &&
      typeof code === 'string' &&
      SQLSTATE_PATTERN.test(code) &&
      code !== IN_FAILED_TRANSACTION
    ) {
      abortCause = error;
    }
  };
  const guarded = guardedClient(client, () => workReturned, options.transactionPooler === true, onQueryError);
  // Server connection state at the start of the transaction (only behind a pooler).
  let before: SessionState | undefined;
  // Session cleanup query (`resetSession`): to the defaults, a shared one;
  // to the state after connect, the connection's own, from the snapshot of its first transaction.
  let reset: string | undefined;
  if (options.resetSession === true) {
    reset =
      options.sessionBaseline === SESSION_BASELINE.defaults ? SESSION_RESET_SQL : SESSION_RESETS.get(client);
  }

  try {
    const checking = options.transactionPooler === true && options.sessionStateCheck !== false;
    // The connection's first transaction with cleanup to the state after connect: the snapshot
    // goes in the same message as BEGIN, before the work, and uses the same query as the check
    // behind a pooler (one source of "what counts as session state").
    const baseline = !checking && options.resetSession === true && reset === undefined;
    let snapshot: unknown;
    if (checking || baseline) {
      const answer = (await client.query(`${begin}; ${SESSION_PROBE_SQL}`)) as unknown as ReadonlyArray<{
        rows?: unknown[];
      }>;
      snapshot = answer[1]?.rows?.[0];
    } else {
      await client.query(begin);
    }
    // BEGIN succeeded, the transaction is running: a later failure (parsing the snapshot, a baseline
    // the cleanup cannot restore, settings) is rolled back with ROLLBACK on a healthy
    // connection and is not counted as a BEGIN failure, which would destroy the connection and
    // be retried as a connection break (`connection-before-work`).
    failure.stage = TRANSACTION_STAGE.work;
    if (checking) {
      before = sessionStateOf(snapshot);
    } else if (baseline) {
      reset = sessionResetSql(sessionStateOf(snapshot));
      SESSION_RESETS.set(client, reset);
    }
    if (settings.length > 0) {
      // All settings in ONE query: one query per setting made three timeouts
      // cost three round trips to the database and halved throughput
      // (measured in the README, "Limits").
      await client.query(
        `SELECT ${settings.map((_, i) => `set_config($${2 * i + 1}, $${2 * i + 2}, true)`).join(', ')}`,
        settings.flat(),
      );
    }
    // Like drizzle's `db.transaction`: a session over the connection with the database's dialect,
    // relational config and options (`drizzleTransaction`, the same on drizzle-orm 0.45 and 1.0).
    // The session is built on the GUARDED connection: `tx.*` is the main path of the work's
    // queries, and guarding only the raw client did not cover it.
    const transaction = drizzleTransaction(guarded, source, 0);
    const frame: TransactionFrame = {
      pool,
      transaction,
      client: guarded,
      source,
      depth: 0,
      transactionPooler: options.transactionPooler === true,
      ended: false,
    };
    let result: T;
    try {
      result = await TRANSACTION_CONTEXT.run([...(TRANSACTION_CONTEXT.getStore() ?? []), frame], () =>
        work(transaction as unknown as Tx, guarded),
      );
    } finally {
      workReturned = true;
      frame.ended = true;
    }
    if (lost !== undefined) {
      // The work returned success without noticing the break: there is nothing to send COMMIT to.
      throw new TransactionConnectionLostError(lost.stage, lost.error);
    }
    if (appSettings.length > 0) {
      // Resetting own settings (`resetAppSettings`) is the package's own query on the
      // connection, not on the guarded one: the pooler filter would reject `set_config(…, false)`.
      // Before COMMIT and in the same transaction: behind a pooler this is the same server connection.
      try {
        await client.query(APP_SETTINGS_RESET_SQL, [appSettings]);
      } catch (error) {
        // The work caught a query failure and returned success: the transaction is aborted, COMMIT
        // will answer ROLLBACK (`CommitRolledBackError`), and ROLLBACK removes the work's session
        // values itself.
        if ((error as { code?: unknown }).code !== IN_FAILED_TRANSACTION) {
          throw error;
        }
      }
    }
    failure.stage = TRANSACTION_STAGE.commit;
    let outsideTransaction = false;
    const onNotice = (notice: { code?: string | undefined }): void => {
      if (notice.code === NO_ACTIVE_TRANSACTION) {
        outsideTransaction = true;
      }
    };
    client.on('notice', onNotice);
    let committed: { command: string };
    // Response of the check after COMMIT (behind a pooler): a row or a check failure.
    let probe: { readonly result: unknown } | { readonly error: Error } | undefined;
    try {
      if (before === undefined) {
        committed = await client.query(TRANSACTION_COMMAND.commit);
      } else {
        const completed: string[] = [];
        try {
          const answer = await trackedQuery(
            client,
            `${TRANSACTION_COMMAND.commit}; ${SESSION_PROBE_SQL}`,
            completed,
          );
          committed = (answer as ReadonlyArray<{ command: string }>)[0] as { command: string };
          probe = { result: answer };
        } catch (error) {
          // No COMMIT tag: COMMIT itself failed; with the tag, the check after it failed.
          if (completed.length === 0) {
            throw error;
          }
          committed = { command: (completed[0] as string).split(' ')[0] as string };
          probe = { error: toError(error) };
        }
      }
    } finally {
      client.off('notice', onNotice);
    }
    ended = true;
    let ending: Error | undefined;
    if (outsideTransaction) {
      ending = new ManualTransactionControlError();
    } else if (committed.command === TRANSACTION_COMMAND.rollback) {
      ending = new CommitRolledBackError(abortCause);
    }
    if (before !== undefined && probe !== undefined && !outsideTransaction) {
      const leak = sessionLeak(before, probe, ending === undefined, ending);
      if (leak !== undefined) {
        throw leak;
      }
    }
    if (ending !== undefined) {
      throw ending;
    }
    return result;
  } catch (caught) {
    // A refusal of the package's query hook sent through `tx` arrives wrapped in drizzle's
    // DrizzleQueryError: from here on (ROLLBACK classification, retry, wrapFailure, the caller) it is
    // the package's own error, drizzle's one stays in its `queryError`.
    const error = ownQueryError(caught);
    let thrown: unknown = error;
    if (failure.stage === TRANSACTION_STAGE.begin) {
      // The transaction did not start: there is nothing to send ROLLBACK to. BEGIN almost never
      // fails because of the query: a break, a timeout, a server restart (class 08/57),
      // so the connection is always destroyed rather than handed to the next owner.
      broken ??= toError(error);
    } else if (!ended) {
      // The check after ROLLBACK, when the work failed: the transaction is still open, and the
      // pooler holds the server connection. After a COMMIT failure the transaction is already
      // gone: ROLLBACK could have gone to another server connection.
      const probing = before !== undefined && failure.stage === TRANSACTION_STAGE.work;
      // After a COMMIT failure the same message reads `client_min_messages`: without it the
      // absence of warning 25P01 cannot prove that COMMIT never reached the server (`COMMIT_PROBE`).
      const afterCommit = failure.stage === TRANSACTION_STAGE.commit;
      const completed: string[] = [];
      let rollbackSql: string = TRANSACTION_COMMAND.rollback;
      if (probing) {
        rollbackSql = `${TRANSACTION_COMMAND.rollback}; ${SESSION_PROBE_SQL}`;
      } else if (afterCommit) {
        rollbackSql = COMMIT_PROBE.sql;
      }
      const rollback = await queryWithCeiling(
        client,
        rollbackSql,
        rollbackTimeoutMs,
        markDestroying,
        probing || afterCommit ? completed : undefined,
      );
      // ROLLBACK succeeded, the query after it failed: the connection is healthy.
      const probeFailed = !rollback.ok && (probing || afterCommit) && completed.length > 0;
      if (!rollback.ok && !probeFailed) {
        broken ??= rollback.error;
      }
      if (failure.stage === TRANSACTION_STAGE.commit) {
        thrown = commitFailure(error, rollback);
      } else if (lost !== undefined && !(error instanceof TransactionConnectionLostError)) {
        thrown = new TransactionConnectionLostError(lost.stage, lost.error, error);
      } else if (
        rollback.ok &&
        rollback.notices.includes(NO_ACTIVE_TRANSACTION) &&
        !(error instanceof ManualTransactionControlError)
      ) {
        // The work ended the transaction itself (COMMIT/ROLLBACK) and then failed:
        // the part before its COMMIT could have been committed separately. What is thrown is not its
        // failure (retrying it would duplicate what was committed) but manual control.
        thrown = new ManualTransactionControlError(error);
      }
      // The work ended the transaction itself (ROLLBACK answered 25P01): there is nothing to compare with,
      // the query could have gone to another server connection.
      if (
        before !== undefined &&
        probing &&
        (probeFailed || (rollback.ok && !rollback.notices.includes(NO_ACTIVE_TRANSACTION)))
      ) {
        thrown =
          sessionLeak(
            before,
            rollback.ok ? { result: rollback.result } : { error: rollback.error },
            false,
            thrown,
          ) ?? thrown;
      }
    }
    failure.error = thrown;
    let wrapped: unknown;
    try {
      wrapped = wrap(failure.stage, thrown);
    } catch (callbackError) {
      wrapped = new TransactionCallbackError('wrapFailure', callbackError, thrown);
    }
    throw wrapped;
  } finally {
    workReturned = true;
    // No snapshot taken (BEGIN failure or failure on the snapshot): the connection is already being destroyed.
    if (broken === undefined && reset !== undefined) {
      const outcome = await queryWithCeiling(client, reset, rollbackTimeoutMs, markDestroying);
      if (!outcome.ok) {
        broken = outcome.error;
      }
    }
    removeWorkListeners(guarded);
    client.off('error', onError);
    // With an error, the pool destroys the connection instead of handing it to the next owner.
    client.release(broken);
    if (broken !== undefined) {
      notifyObserver(options.observer?.connectionDestroyed, { stage: failure.stage, error: broken });
    }
  }
}
