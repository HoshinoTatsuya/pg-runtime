/**
 * The work ended the transaction itself (`COMMIT`/`ROLLBACK` through `tx.execute` or the
 * raw client): our COMMIT or ROLLBACK arrived already outside the transaction (the server
 * answered with the 25P01 warning). Part of the changes may have been committed
 * separately from the rest: the work's result must not be returned to the caller, and
 * retrying it even less so (a retry would duplicate what was committed). If the work failed after
 * its own COMMIT, its failure is in `cause`.
 */
export class ManualTransactionControlError extends Error {
  public override readonly name = 'ManualTransactionControlError';

  public constructor(cause?: unknown) {
    super(
      'the work ended the transaction itself (COMMIT/ROLLBACK inside the work): the changes may have been committed partially; do not control the transaction inside the work',
      cause === undefined ? undefined : { cause },
    );
  }
}
