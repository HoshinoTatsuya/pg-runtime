import type { NodePgSessionOptions } from 'drizzle-orm/node-postgres';
import type { PgDialect } from 'drizzle-orm/pg-core';

import type { DrizzleRelational } from './drizzle-relational.type';

/** What drizzle's `db.transaction` builds a transaction from: the database's dialect, relational config, logger and cache. */
export interface DrizzleSessionSource {
  readonly dialect: PgDialect;
  /** `schema` of the 0.45 session or `relations` of the 1.0 session (see `DrizzleRelational`). */
  readonly relational: DrizzleRelational;
  readonly options: NodePgSessionOptions;
}
