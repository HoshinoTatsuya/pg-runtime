import type { SQL } from 'drizzle-orm';

/** A drizzle transaction (or anything with `execute(sql)`): where `withTenant` writes the context. */
export interface SqlExecutor {
  execute(query: SQL): PromiseLike<unknown>;
}
