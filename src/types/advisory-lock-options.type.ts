export interface AdvisoryLockOptions {
  /** Lock wait ceiling, ms (integer > 0): longer means `AdvisoryLockTimeoutError`, the work does not start. */
  readonly timeoutMs: number;
  /** Lock polling interval, ms; default `TRANSACTION_DEFAULTS.ADVISORY_LOCK_POLL_MS`. */
  readonly pollMs?: number;
  /** Interrupts waiting for a connection and for the lock (`signal.reason` is thrown). */
  readonly signal?: AbortSignal;
  /**
   * The connection goes through a pooler in transaction mode. `withSessionAdvisoryLock`
   * behind it is refused with `PoolerIncompatibleError` before connecting: a session lock
   * would stay on the pooler server connection forever (the unlock goes to another
   * server connection). For `withAdvisoryLock` it is the transaction guard
   * (`TransactionOptions.transactionPooler`).
   */
  readonly transactionPooler?: boolean;
}
