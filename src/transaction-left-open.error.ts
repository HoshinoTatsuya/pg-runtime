import { safeText } from './safe-text';

/**
 * The `withSessionAdvisoryLock` work returned (with success or failure), leaving an open
 * transaction on the lock connection: `BEGIN` without `COMMIT`/`ROLLBACK` or a
 * transaction aborted by a failed query. Its changes are NOT committed:
 * the connection is destroyed, the server rolled the transaction back and released the lock together with the
 * session. Without this, the connection would go to the pool "idle in
 * transaction", and the next owner would write inside a foreign transaction.
 * The work's own failure, if any, is in `cause`.
 */
export class TransactionLeftOpenError extends Error {
  public override readonly name = 'TransactionLeftOpenError';

  public constructor(
    public readonly lock: string,
    workError?: unknown,
  ) {
    super(
      `the work under session advisory lock ${lock} left a transaction open: its changes are not ` +
        'committed; the connection is destroyed, the server rolled the transaction back and released the lock together with the session' +
        (workError === undefined ? '' : ` (work failure: ${safeText(workError)})`),
      workError === undefined ? undefined : { cause: workError },
    );
  }
}
