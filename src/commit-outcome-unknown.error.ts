import { safeText } from './safe-text';

/**
 * COMMIT was sent, but there is no answer: the connection broke while the server was executing it
 * or answering. The transaction MAY have committed: retrying the work may duplicate
 * the write, and a "not written" message may be a lie. The caller must check the
 * outcome from the data (an idempotency key, reading what was written) or retry
 * idempotent work. The original failure is in `cause`.
 */
export class CommitOutcomeUnknownError extends Error {
  public override readonly name = 'CommitOutcomeUnknownError';

  public constructor(cause: unknown) {
    super(
      'COMMIT outcome unknown: the connection broke after COMMIT was sent; the transaction may have ' +
        `committed (${safeText(cause)})`,
      { cause },
    );
  }
}
