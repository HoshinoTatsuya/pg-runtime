import { CommitOutcomeUnknownError, transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';

import { type createDb, orders } from './quick-start';

type Handle = ReturnType<typeof createDb>;

/** What Postgres remembers about a transaction: `pg_xact_status()`, or `unknown` once the id is too old. */
export type OrderOutcome =
  | { status: 'committed'; id?: number }
  | { status: 'aborted' | 'in progress' | 'unknown' };

export async function placeOrderFindingOutcome(
  { db, pool }: Handle,
  customer: string,
  total: number,
): Promise<OrderOutcome> {
  let xid: string | undefined;
  try {
    const id = await transactionKeepingFailure(db, async (tx) => {
      // Assigns the transaction id now (the INSERT would anyway) and keeps it outside the transaction.
      const { rows } = await tx.execute<{ xid: string }>(sql`SELECT pg_current_xact_id()::text AS xid`);
      xid = rows[0]?.xid;
      const [row] = await tx.insert(orders).values({ customer, total }).returning({ id: orders.id });
      if (row === undefined) {
        throw new Error('INSERT … RETURNING returned no row');
      }
      return row.id;
    });
    return { status: 'committed', id };
  } catch (error) {
    if (!(error instanceof CommitOutcomeUnknownError) || xid === undefined) {
      throw error;
    }
    // Asked on any connection of the pool: the one COMMIT went out on may be gone.
    const { rows } = await pool.query<{ status: string | null }>(
      'SELECT pg_xact_status($1::xid8) AS status',
      [xid],
    );
    const status = rows[0]?.status;
    // committed: do not write it again; aborted: nothing stored, safe to retry;
    // in progress: COMMIT is still running (or the transaction is prepared), ask again later.
    if (status === 'committed' || status === 'aborted' || status === 'in progress') {
      return { status };
    }
    return { status: 'unknown' };
  }
}
