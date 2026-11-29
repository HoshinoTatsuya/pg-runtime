import type { SessionStateChange } from './types/session-state-change.type';

/**
 * Behind a pooler in transaction mode (`transactionPooler`), the transaction left
 * state on the server connection that outlives it (`changes`), or
 * the check of that state did not run (`verified: false`, the cause is
 * `probeError`). The next pooler client gets this server connection
 * as is: a foreign `search_path`, role, temporary table, lock.
 *
 * The check does not depend on query text: it catches what the text filter does not
 * see (a DO block, a function, `EXECUTE`). Thrown AFTER the transaction ends:
 * `committed` means the work was committed by our COMMIT (a retry would duplicate it; retry
 * never retries this error). The transaction's own failure (of the work,
 * `CommitRolledBackError`, `ManualTransactionControlError`) is in `cause`.
 */
export class SessionStateLeakError extends Error {
  public override readonly name = 'SessionStateLeakError';

  public readonly verified: boolean;

  public constructor(
    public readonly changes: readonly SessionStateChange[],
    public readonly committed: boolean,
    public readonly probeError: Error | undefined,
    cause: unknown,
  ) {
    const what =
      probeError === undefined
        ? `the transaction changed the server connection state: ${changes
            .map(({ kind, item, change }) => `${change === 'appeared' ? '+' : '−'} ${kind}: ${item}`)
            .join('; ')}`
        : `the server connection state after the transaction was not checked: ${probeError.message}`;
    super(
      `behind a pooler in transaction mode ${what}; the next pooler client gets it` +
        (committed ? ' (the work is committed)' : ' (the work is not committed)'),
      cause === undefined ? undefined : { cause },
    );
    this.verified = probeError === undefined;
  }
}
