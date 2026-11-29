import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

import { drizzleSessionOf } from './drizzle-session-of';
import type { DrizzleSessionSource } from './types/drizzle-session-source.type';

/**
 * What the transaction is built from: the caller's drizzle session, or, when the database was
 * not built by `drizzle(...)` (only `$client`), the session of a fresh `drizzle({ client: pool })`:
 * the defaults of the INSTALLED drizzle-orm line (0.45: a dialect without `casing` and no schema;
 * 1.0: a dialect with the node-postgres codecs and empty relations), not defaults written here
 * for one of the lines.
 *
 * If even a fresh drizzle database has no recognisable session, the installed drizzle-orm has a
 * shape this package does not know: that is an error, not a transaction without the caller's schema.
 */
export function sessionSourceOf(db: unknown, pool: Pool): DrizzleSessionSource {
  const source = drizzleSessionOf(db) ?? drizzleSessionOf(drizzle({ client: pool }));
  if (source === undefined) {
    throw new Error(
      'transactionKeepingFailure: the installed drizzle-orm has no session at db._.session; supported lines: 0.45, 1.0',
    );
  }
  return source;
}
