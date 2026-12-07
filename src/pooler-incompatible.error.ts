import type { DrizzleQueryError } from 'drizzle-orm';

/**
 * A query or setting that breaks behind a pooler in transaction mode
 * (PgBouncer, Odyssey): session state (`SET` without LOCAL, `LISTEN`,
 * a session advisory lock, a WITH HOLD cursor) stays on the server connection
 * that the next transaction of another client gets, and a named
 * prepared statement stays on a connection the next query will not
 * reach. Thrown BEFORE sending to the database; what exactly is in `problems`.
 *
 * Refused inside a query sent through `tx`, it still reaches the caller of the package's functions as
 * itself; drizzle's `DrizzleQueryError` that wrapped it (the statement text in `query`, its `params`)
 * is in `queryError`, a non-enumerable property (its `cause` is this error).
 */
export class PoolerIncompatibleError extends Error {
  public override readonly name = 'PoolerIncompatibleError';
  /** drizzle's `DrizzleQueryError` around this error, when the statement went through `tx`. */
  declare public readonly queryError?: DrizzleQueryError;

  public constructor(public readonly problems: readonly string[]) {
    super(`incompatible with a pooler in transaction mode: ${problems.join('; ')}`);
  }
}
