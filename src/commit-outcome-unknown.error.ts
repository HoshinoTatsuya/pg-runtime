import { safeText } from './safe-text';

/**
 * COMMIT was sent, but its answer did not arrive: the connection broke while the server was
 * executing it or answering, or the client stopped waiting (pg's `query_timeout`). The transaction
 * MAY have committed: retrying the work may duplicate the write, and a "not written" message may
 * be a lie. The caller must check the outcome: from the data (an idempotency key, reading what was
 * written), from `pg_xact_status()` of a transaction id the work recorded with
 * `pg_current_xact_id()`, or by retrying idempotent work. The original failure is in `cause`;
 * `detail`, when present, says why the package could not tell the outcome itself.
 */
export class CommitOutcomeUnknownError extends Error {
  public override readonly name = 'CommitOutcomeUnknownError';

  public readonly detail: string | undefined;

  public constructor(cause: unknown, detail?: string) {
    super(
      'COMMIT outcome unknown: COMMIT was sent and its answer did not arrive (the connection broke or the ' +
        'client timed out); the transaction may have committed' +
        `${detail === undefined ? '' : `; ${detail}`} (${safeText(cause)})`,
      { cause },
    );
    this.detail = detail;
  }
}
