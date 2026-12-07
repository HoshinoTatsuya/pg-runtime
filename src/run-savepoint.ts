import { sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';

import { OUTER_ONLY_OPTIONS } from './constants/outer-only-options.constant';
import { TRANSACTION_STAGE } from './constants/transaction-stage.constant';
import { drizzleTransaction } from './drizzle-transaction';
import { guardedClient } from './guarded-client';
import { ownQueryError } from './own-query-error';
import { removeWorkListeners } from './remove-work-listeners';
import { TransactionCallbackError } from './transaction-callback.error';
import { TRANSACTION_CONTEXT } from './transaction-context';
import type { TransactionFrame } from './types/transaction-frame.type';
import type { TransactionOptions } from './types/transaction-options.type';

/**
 * A nested call as a savepoint of the outer transaction (SAVEPOINT /
 * RELEASE / ROLLBACK TO, like drizzle's `tx.transaction`). The work gets the
 * savepoint's transaction and the outer connection; a failure of the work rolls back
 * only the savepoint. `transactionPooler: true` only if the outer transaction has it too
 * (the guard sits on its connection); `observer` is not called: the connection,
 * attempts and its destruction belong to the outer transaction, and its observer sees them.
 *
 * The savepoint's session is ITS OWN, over the connection guarded against the end of the nested
 * work: a query that outlives it (a timer, a forgotten await), through the raw client
 * or through the nested `tx.execute`, is a `TransactionClientMisuseError`, not a
 * write into the outer transaction after its own savepoint was rolled back.
 * drizzle's `tx.transaction` does not give this: its nested transaction runs on the
 * outer session.
 */
export async function runSavepoint<T, Tx>(
  frame: TransactionFrame,
  work: (tx: Tx, client: PoolClient) => Promise<T>,
  options: TransactionOptions,
): Promise<T> {
  const conflicting = OUTER_ONLY_OPTIONS.filter((name) => options[name] !== undefined);
  if (conflicting.length > 0) {
    throw new Error(
      `transactionKeepingFailure: under a savepoint the options ${conflicting.join(', ')} have no effect: ` +
        'they belong to the outer transaction',
    );
  }
  if (options.transactionPooler === true && !frame.transactionPooler) {
    // The pooler guard sits on the outer transaction's connection: a nested call cannot
    // turn it on, and passing silently would mean promising a check that does not exist.
    throw new Error(
      'transactionKeepingFailure: transactionPooler: true under a savepoint, but the outer transaction runs without ' +
        'it; the pooler guard is attached to the outer transaction connection; set transactionPooler on the outer one',
    );
  }
  options.signal?.throwIfAborted();
  try {
    const depth = frame.depth + 1;
    const name = `sp${depth}`;
    // On top of the outer connection: its guard (release, end, pooler, its end) stays.
    const client = guardedClient(frame.client, () => child.ended, false);
    const inner = drizzleTransaction(client, frame.source, depth);
    const child: TransactionFrame = {
      pool: frame.pool,
      transaction: inner,
      client,
      source: frame.source,
      depth,
      transactionPooler: frame.transactionPooler,
      ended: false,
    };
    // Savepoint commands go through the outer transaction: after the nested one ends,
    // its connection is already closed for queries.
    await frame.transaction.execute(sql.raw(`savepoint ${name}`));
    let result: T;
    try {
      result = await TRANSACTION_CONTEXT.run([...(TRANSACTION_CONTEXT.getStore() ?? []), child], () =>
        work(inner as Tx, client),
      );
    } catch (error) {
      child.ended = true;
      await frame.transaction.execute(sql.raw(`rollback to savepoint ${name}`));
      throw error;
    } finally {
      child.ended = true;
      removeWorkListeners(client);
    }
    await frame.transaction.execute(sql.raw(`release savepoint ${name}`));
    return result;
  } catch (caught) {
    // As in `runAttempt`: the package's query refusal, not drizzle's wrapper around it.
    const error = ownQueryError(caught);
    if (options.wrapFailure === undefined) {
      throw error;
    }
    let wrapped: unknown;
    try {
      wrapped = options.wrapFailure(TRANSACTION_STAGE.work, error);
    } catch (callbackError) {
      wrapped = new TransactionCallbackError('wrapFailure', callbackError, error);
    }
    throw wrapped;
  }
}
