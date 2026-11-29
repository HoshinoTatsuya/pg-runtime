import type { RelationalSchemaConfig, TablesRelationalConfig } from 'drizzle-orm';
import type { NodePgSessionOptions } from 'drizzle-orm/node-postgres';
import type { PgDialect } from 'drizzle-orm/pg-core';

/** What drizzle's `db.transaction` builds a transaction from: the database's dialect, schema, logger and cache. */
export interface DrizzleSessionSource {
  readonly dialect: PgDialect;
  readonly schema: RelationalSchemaConfig<TablesRelationalConfig> | undefined;
  readonly options: NodePgSessionOptions;
}
