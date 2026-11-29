import type { NodePgSessionOptions } from 'drizzle-orm/node-postgres';
import type { PgDialect } from 'drizzle-orm/pg-core';

import type { DrizzleSessionSource } from './types/drizzle-session-source.type';
import type { PoolDatabase } from './types/pool-database.type';

/**
 * The caller's database session (`db._.session`), by shape, not `instanceof`: with
 * two copies of drizzle-orm in a monorepo the database classes are different. Without it
 * (the database was not built by `drizzle(...)`), the default dialect and no schema:
 * then there is no `tx.query.*`, and accessing it is a TypeError, not silence.
 */
export function drizzleSessionOf(db: PoolDatabase): DrizzleSessionSource | undefined {
  const session = (db as { _?: { session?: unknown } })._?.session as
    | { dialect?: unknown; schema?: unknown; options?: unknown }
    | undefined;
  const dialect = session?.dialect as { sqlToQuery?: unknown } | undefined;
  if (typeof dialect?.sqlToQuery !== 'function') {
    return undefined;
  }
  return {
    dialect: dialect as PgDialect,
    schema: session?.schema as DrizzleSessionSource['schema'],
    options: (session?.options ?? {}) as NodePgSessionOptions,
  };
}
