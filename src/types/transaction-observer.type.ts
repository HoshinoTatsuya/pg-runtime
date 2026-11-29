import type { TransactionStage } from './transaction-stage.type';

/**
 * Observing the pool and attempts, for metrics (a histogram of connection waits,
 * counters of destroyed connections and retries). "The database is slow"
 * and "the pool is small" are indistinguishable without this. An observer failure does not break the transaction:
 * it is swallowed.
 */
export interface TransactionObserver {
  /** A pool connection was obtained; `waitMs` is how long it took (pool queue + connection setup). */
  readonly connectionAcquired?: (event: { readonly waitMs: number }) => void;
  /** The connection was destroyed instead of returned to the pool: a break, a failed rollback, a server break. */
  readonly connectionDestroyed?: (event: { readonly stage: TransactionStage; readonly error: Error }) => void;
  /** The attempt failed; `willRetry` tells whether there will be a next one. */
  readonly attemptFailed?: (event: {
    readonly attempt: number;
    readonly stage: TransactionStage;
    readonly error: unknown;
    readonly willRetry: boolean;
  }) => void;
}
