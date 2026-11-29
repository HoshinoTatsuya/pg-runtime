import { safeText } from './safe-text';
import type { TransactionStage } from './types/transaction-stage.type';

/**
 * The transaction's connection was broken before COMMIT: the server aborted the session
 * (idle_in_transaction_session_timeout, pg_terminate_backend, restart,
 * failover) or the socket broke. The transaction is not committed: the server
 * rolls it back together with the session; the connection is destroyed. The cause of the break is in
 * `cause`, the failure of the work's query that followed it ("not queryable") is
 * in `workError`.
 */
export class TransactionConnectionLostError extends Error {
  public override readonly name: string = 'TransactionConnectionLostError';

  public constructor(
    public readonly stage: TransactionStage,
    cause: unknown,
    public readonly workError?: unknown,
  ) {
    super(`transaction connection broken at stage ${stage}, nothing committed: ` + `${safeText(cause)}`, {
      cause,
    });
  }
}
