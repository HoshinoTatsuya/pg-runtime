import type { NodePgSessionOptions } from 'drizzle-orm/node-postgres';
import type { PgDialect } from 'drizzle-orm/pg-core';

import type { DrizzleRelational } from './types/drizzle-relational.type';
import type { DrizzleSessionSource } from './types/drizzle-session-source.type';

/**
 * The database session (`db._.session`) of a drizzle database, by shape, not `instanceof`: with
 * two copies of drizzle-orm in a monorepo the database classes are different. `undefined` when
 * the object was not built by drizzle's `drizzle(...)`.
 *
 * The relational config is the one place where the two supported lines differ in shape:
 * drizzle-orm 0.45 keeps the relational schema in `session.schema`, 1.0 keeps the relations
 * config in `session.relations` (and always has it: `{}` without `relations`). Both are passed
 * on unchanged to the transaction drizzle itself would build.
 */
export function drizzleSessionOf(db: unknown): DrizzleSessionSource | undefined {
  const session = (db as { _?: { session?: unknown } } | null | undefined)?._?.session as
    | { dialect?: unknown; schema?: unknown; relations?: unknown; options?: unknown }
    | undefined;
  const dialect = session?.dialect as { sqlToQuery?: unknown } | undefined;
  if (session === undefined || typeof dialect?.sqlToQuery !== 'function') {
    return undefined;
  }
  return {
    dialect: dialect as PgDialect,
    relational: ('relations' in session ? session.relations : session.schema) as DrizzleRelational,
    options: (session.options ?? {}) as NodePgSessionOptions,
  };
}
