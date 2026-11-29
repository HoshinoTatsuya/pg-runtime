/**
 * `transactionKeepingFailure` was called inside the work of another transaction of the same
 * pool. The outer call holds a connection, the inner one would wait for a second: with `max`
 * parallel outer calls the pool stalls forever. Thrown BEFORE touching the
 * pool. For a nested transaction use the outer `tx.transaction(...)` or the option
 * `nested: NESTED_TRANSACTION.savepoint`; for an independent one, a call outside the work.
 * The same refusal: `withSessionAdvisoryLock` inside the work of a transaction of the same
 * pool: it needs a second connection too.
 */
export class NestedTransactionError extends Error {
  public override readonly name = 'NestedTransactionError';

  /** `message`: a custom text for a call that needs its own connection (`withSessionAdvisoryLock`). */
  public constructor(
    message: string = 'transactionKeepingFailure inside the work of a transaction of the same pool: the inner call would wait for a second ' +
      'connection while the outer one holds the first, a pool deadlock. For a nested transaction use ' +
      'tx.transaction(...) or the option nested: NESTED_TRANSACTION.savepoint; for an independent one, a call outside the work',
  ) {
    super(message);
  }
}
