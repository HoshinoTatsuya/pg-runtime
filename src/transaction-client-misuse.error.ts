import type { DrizzleQueryError } from 'drizzle-orm';

import { CLIENT_MISUSE } from './constants/client-misuse.constant';
import type { ClientMisuse } from './types/client-misuse.type';

const MESSAGE: Record<ClientMisuse, string> = {
  [CLIENT_MISUSE.release]:
    'client.release() inside the work: the connection would return to the pool in the middle of the transaction, and the next caller would write into it; the package returns the connection (transactionKeepingFailure, withSessionAdvisoryLock)',
  [CLIENT_MISUSE.afterEnd]:
    'a query through the transaction connection after the transaction ended: the connection is already in the pool and may belong to another caller',
  [CLIENT_MISUSE.end]:
    'client.end() inside the work: the connection would be closed in the middle of the transaction (or the lock session) past the pool, and the COMMIT outcome would read as unknown; the package closes and returns the connection',
};

/**
 * The work handled the transaction's connection in a way that would give it to a foreign
 * caller. Thrown BEFORE touching the pool and the database: the connection stays
 * with the transaction.
 *
 * A query after the end sent through `tx` inside a call of the package's functions still reaches
 * their caller as this error; drizzle's `DrizzleQueryError` that wrapped it is in `queryError`, a
 * non-enumerable property (its `cause` is this error).
 */
export class TransactionClientMisuseError extends Error {
  public override readonly name = 'TransactionClientMisuseError';
  /** drizzle's `DrizzleQueryError` around this error, when the query went through `tx`. */
  declare public readonly queryError?: DrizzleQueryError;

  public constructor(public readonly misuse: ClientMisuse) {
    super(MESSAGE[misuse]);
  }
}
