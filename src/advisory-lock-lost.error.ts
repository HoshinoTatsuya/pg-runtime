import { TRANSACTION_STAGE } from './constants/transaction-stage.constant';
import { safeText } from './safe-text';
import { TransactionConnectionLostError } from './transaction-connection-lost.error';

/**
 * The `withSessionAdvisoryLock` session was broken while the work was running
 * (`pg_terminate_backend`, restart, failover, socket break): the server released the lock
 * together with the session, and another session could have taken it BEFORE the work ended;
 * mutual exclusion is violated. What the work committed in its own
 * transactions is committed; the work's result is not returned to the caller.
 * The stage is `work`, the cause of the break is in `cause`, the work's failure, if any, is in
 * `workError`. A subclass of `TransactionConnectionLostError`: handling based on it
 * keeps working.
 */
export class AdvisoryLockLostError extends TransactionConnectionLostError {
  public override readonly name: string = 'AdvisoryLockLostError';

  public constructor(
    public readonly lock: string,
    cause: unknown,
    workError?: unknown,
  ) {
    super(TRANSACTION_STAGE.work, cause, workError);
    this.message =
      `advisory lock ${lock} session was broken during the work: the server released the lock, and another session could ` +
      `have taken it before the work ended; mutual exclusion is violated (${safeText(cause)})`;
  }
}
