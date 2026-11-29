import type { PoolClient } from 'pg';

import { abortableDelay } from './abortable-delay';
import { AdvisoryLockTimeoutError } from './advisory-lock-timeout.error';
import { TRANSACTION_DEFAULTS } from './constants/transaction-defaults.constant';
import { destroyConnection } from './destroy-connection';
import type { AdvisoryLockKeySql } from './types/advisory-lock-key-sql.type';

/**
 * Take an advisory lock by polling `pg_try_*` up to the ceiling. Not `pg_advisory_lock` with
 * `lock_timeout`: that one would have to be set on the session (and reset) or on the
 * transaction (where it would limit all its waits), while polling does not touch
 * settings and is interrupted by cancellation.
 *
 * Each polling query waits for an answer no longer than the rest of the ceiling (but not less than
 * `TRANSACTION_DEFAULTS.ROLLBACK_TIMEOUT_MS`: a query right at the ceiling must
 * not break a healthy connection), and cancellation interrupts it too. No answer
 * or cancellation in the middle of a query means it is unknown whether the server took the lock, so
 * the connection is destroyed (the server releases the lock together with the session), and `onDestroy`
 * gets the cause BEFORE the socket is closed. Without this, a frozen network would hold the
 * call and the pool connection until the OS TCP timeout, minutes on top of `timeoutMs`.
 */
export async function acquireAdvisoryLock(
  client: PoolClient,
  tryFunction: 'pg_try_advisory_lock' | 'pg_try_advisory_xact_lock',
  key: AdvisoryLockKeySql,
  timeoutMs: number,
  pollMs: number,
  signal: AbortSignal | undefined,
  onDestroy: (reason: unknown) => void,
): Promise<void> {
  const startedAt = performance.now();
  for (;;) {
    signal?.throwIfAborted();
    const ceilingMs = Math.max(
      timeoutMs - (performance.now() - startedAt),
      TRANSACTION_DEFAULTS.ROLLBACK_TIMEOUT_MS,
    );
    const pending = client.query<{ locked: boolean }>(`SELECT ${tryFunction}(${key.expression}) AS locked`, [
      key.value,
    ]);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const interrupted = new Promise<{ readonly reason: unknown }>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            reason: new Error(
              `advisory lock ${key.label}: ${tryFunction} did not answer within ${Math.round(ceilingMs)} ms; ` +
                'the connection is destroyed (the server releases the lock, if taken, together with the session); the work did not start',
            ),
          }),
        ceilingMs,
      );
      onAbort = () => resolve({ reason: signal?.reason });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    let answer: { readonly rows: ReadonlyArray<{ locked: boolean }> } | { readonly reason: unknown };
    try {
      answer = await Promise.race([pending, interrupted]);
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) {
        signal?.removeEventListener('abort', onAbort);
      }
    }
    if ('reason' in answer) {
      // A query failure after the socket is closed is expected; nobody waits for it.
      pending.catch(() => undefined);
      onDestroy(answer.reason);
      destroyConnection(client);
      throw answer.reason;
    }
    if (answer.rows[0]?.locked === true) {
      return;
    }
    const remaining = timeoutMs - (performance.now() - startedAt);
    if (remaining <= 0) {
      throw new AdvisoryLockTimeoutError(key.label, timeoutMs);
    }
    await abortableDelay(Math.min(pollMs, remaining), signal);
  }
}
