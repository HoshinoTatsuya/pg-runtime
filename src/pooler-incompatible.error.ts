/**
 * A query or setting that breaks behind a pooler in transaction mode
 * (PgBouncer, Odyssey): session state (`SET` without LOCAL, `LISTEN`,
 * a session advisory lock, a WITH HOLD cursor) stays on the server connection
 * that the next transaction of another client gets, and a named
 * prepared statement stays on a connection the next query will not
 * reach. Thrown BEFORE sending to the database; what exactly is in `problems`.
 */
export class PoolerIncompatibleError extends Error {
  public override readonly name = 'PoolerIncompatibleError';

  public constructor(public readonly problems: readonly string[]) {
    super(`incompatible with a pooler in transaction mode: ${problems.join('; ')}`);
  }
}
