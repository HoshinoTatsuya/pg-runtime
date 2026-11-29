import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { NodePgDatabase, NodePgTransaction } from 'drizzle-orm/node-postgres';

import { withTenant } from './with-tenant';

/**
 * The `withTenant` type contract: it is checked by `pnpm typecheck` (tsc over src
 * together with the specs); the function bodies are not called.
 */
describe('withTenant: types', () => {
  type AppTransaction = NodePgTransaction<
    Record<string, never>,
    ExtractTablesWithRelations<Record<string, never>>
  >;

  it('a drizzle transaction is accepted', () => {
    const call = (tx: AppTransaction): Promise<void> => withTenant(tx, 't1');
    expect(call).toBeInstanceOf(Function);
  });

  it('the root client instead of a transaction is a compile error', () => {
    // @ts-expect-error: the root client has no rollback: a transaction-level context cannot be set on it
    const call = (db: NodePgDatabase): Promise<void> => withTenant(db, 't1');
    expect(call).toBeInstanceOf(Function);
  });
});
