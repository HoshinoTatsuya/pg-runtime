import { NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';
import type { PoolClient } from 'pg';

import type { DrizzleSessionSource } from './types/drizzle-session-source.type';
import type { DrizzleTransactionClass } from './types/drizzle-transaction-class.type';

/**
 * A drizzle transaction over one connection, built the way drizzle's own `db.transaction` builds
 * it: a session over the connection with the database's dialect, relational config and options,
 * and a transaction with the same relational config (a nested `tx.transaction` inherits it).
 * `depth` is drizzle's `nestedIndex`: the next savepoint is `sp${depth + 1}`.
 *
 * The one adapter between the supported lines. Both take the session as
 * `new NodePgSession(client, dialect, schema | relations, options)`; the transaction takes
 * `(dialect, session, schema | relations, nestedIndex)` in 0.45 and additionally `parseRqbJson`
 * in 1.0, where drizzle's own `db.transaction` passes `false` (0.45 ignores the fifth argument).
 * The shape of the relational argument is taken from the installed constructor (`DrizzleRelational`).
 */
export function drizzleTransaction(client: PoolClient, source: DrizzleSessionSource, depth: number) {
  const { dialect, relational, options } = source;
  const Transaction: DrizzleTransactionClass = NodePgTransaction;
  return new Transaction(
    dialect,
    new NodePgSession(client, dialect, relational, options),
    relational,
    depth,
    false,
  );
}
