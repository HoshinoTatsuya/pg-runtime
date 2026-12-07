/**
 * A COMMIT the server answered with the ROLLBACK tag: the transaction was aborted by a failed
 * query that the work caught and then returned "success". NOTHING was written;
 * the work's result must not be returned to the caller.
 *
 * `cause` is the query failure that aborted the transaction, when the package saw it: the last
 * server error (one with a SQLSTATE) of a query sent through the work's `tx` or connection, other
 * than `25P02` ("current transaction is aborted"), which only follows the abort. A failure inside a
 * savepoint that was rolled back comes before it and is not the cause. `undefined` when no such
 * query went through the package (a callback-style `client.query(text, callback)`, or an own `query`
 * put on the connection by the caller).
 */
export class CommitRolledBackError extends Error {
  public override readonly name = 'CommitRolledBackError';

  public constructor(cause?: Error) {
    super(
      'COMMIT answered ROLLBACK: the transaction was aborted by a failed query that the work caught; nothing was written',
      cause === undefined ? undefined : { cause },
    );
  }
}
