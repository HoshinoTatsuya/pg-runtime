/**
 * A COMMIT the server answered with the ROLLBACK tag: the transaction was aborted by a failed
 * query that the work caught and then returned "success". NOTHING was written;
 * the work's result must not be returned to the caller.
 */
export class CommitRolledBackError extends Error {
  public override readonly name = 'CommitRolledBackError';

  public constructor() {
    super(
      'COMMIT answered ROLLBACK: the transaction was aborted by a failed query that the work caught; nothing was written',
    );
  }
}
