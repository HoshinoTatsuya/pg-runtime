import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { NodePgDatabase, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { integer, pgTable } from 'drizzle-orm/pg-core';
import type { Pool } from 'pg';

import { transactionKeepingFailure } from './transaction-keeping-failure';

/**
 * The type contract: it is checked by `pnpm typecheck` (tsc over src, together with the
 * specs); jest only transpiles here. The function bodies are not called.
 */
describe('transactionKeepingFailure: types', () => {
  type AppDatabase = NodePgDatabase & { $client: Pool };
  /** The transaction type declared by the PROJECT (the consumer `AppTransaction`). */
  type AppTransaction = NodePgTransaction<
    Record<string, never>,
    ExtractTablesWithRelations<Record<string, never>>
  >;

  it('work with the project transaction is accepted, the work result is the call result', () => {
    const call = (db: AppDatabase): Promise<number> =>
      transactionKeepingFailure(db, async (tx: AppTransaction) => {
        void tx;
        return 1;
      });
    expect(call).toBeInstanceOf(Function);
  });

  it('work without an annotation gets the consumer database transaction: its table is accepted, tx is not any', () => {
    const counters = pgTable('counters', { value: integer('value').notNull() });
    const call = (db: AppDatabase): Promise<void> =>
      transactionKeepingFailure(db, async (tx) => {
        await tx.insert(counters).values({ value: 1 });
        // @ts-expect-error: tx is inferred from the database, not any: a nonexistent method is absent
        tx.noSuchMethod();
      });
    expect(call).toBeInstanceOf(Function);
  });

  it('work expecting the root client instead of a transaction is a compile error', () => {
    const call = (db: AppDatabase): Promise<unknown> =>
      // @ts-expect-error: the root client has no rollback(): the write would go past the transaction
      transactionKeepingFailure(db, async (root: AppDatabase) => root);
    expect(call).toBeInstanceOf(Function);
  });
});
