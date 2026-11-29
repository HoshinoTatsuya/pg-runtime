import type { ISOLATION_LEVEL } from '../constants/isolation-level.constant';
import type { NestedTransaction } from './nested-transaction.type';
import type { RetryOptions } from './retry-options.type';
import type { SessionBaseline } from './session-baseline.type';
import type { TransactionObserver } from './transaction-observer.type';
import type { TransactionStage } from './transaction-stage.type';

export interface TransactionOptions {
  /**
   * What to turn a failure into before throwing it. By default, the original
   * error as is. A project that expects failures in the shape of TypeORM
   * `QueryFailedError` passes its own factory here.
   */
  readonly wrapFailure?: (stage: TransactionStage, error: unknown) => unknown;
  /** Isolation level (default: the server's level, usually READ COMMITTED). */
  readonly isolationLevel?: (typeof ISOLATION_LEVEL)[keyof typeof ISOLATION_LEVEL];
  /** `READ ONLY`: a write in the transaction is refused by the server. */
  readonly readOnly?: boolean;
  /**
   * `DEFERRABLE`. Takes effect only in SERIALIZABLE READ ONLY; in other modes
   * Postgres accepts it silently and does not apply it (checked on 17: `BEGIN
   * DEFERRABLE` under READ COMMITTED gives no error). Deliberately not checked
   * before BEGIN: the level and mode may come from the server's or role's
   * `default_transaction_*`, and then the same `BEGIN DEFERRABLE` takes effect.
   */
  readonly deferrable?: boolean;
  /** Transaction ceilings (`SET LOCAL` via set_config), ms; integers > 0 and ≤ POSTGRES_LIMIT.MAX_TIMEOUT_MS. */
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
  /**
   * Transaction idle ceiling: work stuck on an external call inside the
   * transaction would hold the pool connection and row locks indefinitely;
   * the server aborts the session, and the connection is destroyed.
   */
  readonly idleInTransactionTimeoutMs?: number;
  /**
   * Retry of the WHOLE transaction: by default on 40001 (serialization_failure) and
   * 40P01 (deadlock_detected); reasons are `retry.on` (`RETRY_REASON`) and
   * `retry.when`. Off until set: the work must be idempotent
   * (a retry runs it again in full). The pause between attempts is
   * `backoffMs × 2^attempt` with a random addition (full jitter).
   */
  readonly retry?: RetryOptions;
  /**
   * Cancellation (pod SIGTERM, request deadline): a cancelled call does not take
   * a connection and does not send BEGIN; waiting for a free pool connection and the pause
   * between retries are interrupted, and `signal.reason` is thrown. A running attempt is not
   * interrupted: work that needs that listens to the same signal itself.
   */
  readonly signal?: AbortSignal;
  /**
   * Own transaction settings (`set_config(name, value, true)`) in the same
   * query as the timeouts: an RLS context (`{ 'app.tenant_id': id }`) without
   * an extra round trip to the database. Transaction-only: the next owner of the
   * connection (and a neighbour behind the pooler) does not get them.
   */
  readonly localSettings?: Readonly<Record<string, string>>;
  /**
   * Own settings (`prefix.name`) that are reset to the session default at the end
   * of the work, before COMMIT (`set_config(name, NULL, false)`
   * — like `RESET`: the value from `ALTER ROLE/DATABASE … SET` or the startup packet).
   * For a wrapper library that sets its own setting per transaction: the work could
   * have left it at session level past the pooler's text filter (`EXECUTE` in DO,
   * a function), and the `transactionPooler` check does not see own settings; without the reset
   * the value would go to a neighbour. The reset is sent by the package itself, past the filter: from the work
   * the same form is still a `PoolerIncompatibleError`. A setting that does not
   * exist in the session is not declared. If the work caught a failure and the transaction is aborted,
   * the reset is skipped (ROLLBACK removes its session values itself). Deferred
   * triggers (`DEFERRABLE INITIALLY DEFERRED`) see the already reset value at COMMIT.
   * Under a savepoint: refused, since a reset in the middle of the outer transaction
   * would remove its settings.
   */
  readonly resetAppSettings?: readonly string[];
  /**
   * A call inside the work of another transaction of the same pool: refused by default
   * (`NestedTransactionError`); `NESTED_TRANSACTION.savepoint` makes it a
   * savepoint in the outer transaction. Under a savepoint, transaction-level options
   * (isolation, mode, timeouts, own settings, retry) are refused:
   * they belong to the outer transaction.
   */
  readonly nested?: NestedTransaction;
  /**
   * Ceiling for ROLLBACK and session cleanup, ms (default
   * `TRANSACTION_DEFAULTS.ROLLBACK_TIMEOUT_MS`): a "silent" connection
   * is destroyed by it instead of holding a pool slot until the TCP timeout.
   */
  readonly rollbackTimeoutMs?: number;
  /**
   * Clean up the work's session state before returning the connection to the pool
   * (`SET` without LOCAL, `LISTEN`, session advisory locks, temporary tables,
   * WITH HOLD cursors) in one query after the transaction ends. Without the option it
   * goes to the next owner of the connection. If it fails, the connection is
   * destroyed. Which state to return to: `sessionBaseline` (by default the
   * state after connect).
   */
  readonly resetSession?: boolean;
  /**
   * Baseline for `resetSession` (`SESSION_BASELINE`):
   *  - `connect` (default): back to the state the connection had when it entered
   *    its first transaction with `resetSession`: what `pool.on('connect')` set
   *    (`SET search_path`, `SET TIME ZONE`, `SET ROLE`, `LISTEN`) stays,
   *    and what the work changed is rolled back. The snapshot is taken once per connection,
   *    in the same message as BEGIN (no extra round trip to the database). If the
   *    connection already has a temporary object, a WITH HOLD cursor or a
   *    session advisory lock after connect: refused, since cleanup would remove them irreversibly;
   *  - `defaults`: back to the session defaults (`RESET ALL`): the session startup
   *    parameters and `ALTER ROLE/DATABASE … SET` stay, what was set on
   *    connect is lost.
   * Without `resetSession`: refused.
   */
  readonly sessionBaseline?: SessionBaseline;
  /**
   * The connection goes through a pooler in transaction mode (PgBouncer, Odyssey). Two lines of defence:
   *  - before sending: work queries with session state (`SET` without LOCAL,
   *    `RESET`, `LISTEN`, `PREPARE`/`DEALLOCATE`, `DISCARD`, `LOAD`, a WITH
   *    HOLD cursor, temporary objects without ON COMMIT DROP, a session advisory lock,
   *    `set_config` with `is_local` not proven to be true, including
   *    a `$n` parameter with the value false) and named prepared
   *    statements are refused with `PoolerIncompatibleError`. Based on the query text;
   *  - after the transaction: the state of the server connection (session settings,
   *    role, temporary objects, WITH HOLD cursors, prepared statements,
   *    LISTEN, session advisory locks) is compared with the snapshot at the start;
   *    a difference is a `SessionStateLeakError`. Does not depend on the text: it catches a DO block,
   *    a function, `EXECUTE`. The first query of the transaction is the snapshot, so the server
   *    rejects `SET TRANSACTION ISOLATION LEVEL`/`SNAPSHOT` in the work:
   *    set the isolation level with the `isolationLevel` option.
   * `assertPoolerCompatible` checks the pool settings at startup.
   */
  readonly transactionPooler?: boolean;
  /**
   * Server connection state check under `transactionPooler` (on by default).
   * `false` leaves only the text filter: the check costs about
   * 0.5 ms of server work for each of the two snapshots (measured in the README), and for
   * a hot path that may be decided in its favour. Without `transactionPooler`: refused,
   * there is nothing to check.
   */
  readonly sessionStateCheck?: boolean;
  /**
   * Observing the pool and attempts, for metrics. Not called under a savepoint
   * (`nested: savepoint`): it has no connection or attempts of its own;
   * the observer of the outer transaction sees them.
   */
  readonly observer?: TransactionObserver;
}
