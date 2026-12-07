import { CommitOutcomeUnknownError, transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';

import { type createDb, orders } from './quick-start';

type Handle = ReturnType<typeof createDb>;

/**
 * What Postgres remembers about a transaction: `pg_xact_status()`, or `unknown` when it cannot say
 * (the id is too old, or the lookup itself failed).
 */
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
    return { status: await transactionStatus(pool, xid) };
  }
}

/**
 * `pg_xact_status()` of a transaction id taken with `pg_current_xact_id()`, asked on any connection of
 * the pool (the one COMMIT went out on may be gone). The id means something only on the same cluster
 * and timeline: after a failover to an asynchronous standby the transaction may be gone, an id the new
 * primary has not reached yet is an error ("transaction ID … is in the future"), and once it has, the
 * answer is about another transaction. Where a failover is possible, check the data itself (a business
 * key) before trusting `committed` or `aborted`. A failed lookup is `unknown`, never a guess.
 */
export async function transactionStatus(
  pool: Handle['pool'],
  xid: string,
): Promise<'committed' | 'aborted' | 'in progress' | 'unknown'> {
  let status: string | null | undefined;
  try {
    const { rows } = await pool.query<{ status: string | null }>(
      'SELECT pg_xact_status($1::xid8) AS status',
      [xid],
    );
    status = rows[0]?.status;
  } catch {
    // The server is down or being replaced, or the id is ahead of it (a failover): the outcome is unknown.
    return 'unknown';
  }
  // committed: do not write it again; aborted: nothing stored, safe to retry;
  // in progress: COMMIT is still running (or the transaction is prepared), ask again later.
  if (status === 'committed' || status === 'aborted' || status === 'in progress') {
    return status;
  }
  return 'unknown';
}
