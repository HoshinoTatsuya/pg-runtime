import type { Pool, PoolClient } from 'pg';

/**
 * A pool connection with an interruptible wait: a pool without free connections
 * (`connectionTimeoutMillis` defaults to 0, wait forever) would hold a
 * cancelled call indefinitely. A connection that arrives after cancellation goes
 * back to the pool instead of being lost.
 */
export function connectAbortable(pool: Pool, signal: AbortSignal | undefined): Promise<PoolClient> {
  if (signal === undefined) {
    return pool.connect();
  }
  // A cancelled call does not start an attempt: no connection, no BEGIN.
  signal.throwIfAborted();
  const pending = pool.connect();
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason);
      // A failure to return a late connection has nobody to go to (the caller has already
      // got signal.reason): without a handler it would be an unhandled rejection.
      pending
        .then(
          (late) => late.release(),
          () => undefined,
        )
        .catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (client) => {
        signal.removeEventListener('abort', onAbort);
        resolve(client);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
