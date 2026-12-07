import type { PoolClient } from 'pg';

import { CLIENT_MISUSE } from './constants/client-misuse.constant';
import { WORK_LISTENER_CLEANUPS } from './constants/work-listener-cleanups.constant';
import { PoolerIncompatibleError } from './pooler-incompatible.error';
import { poolerViolations } from './pooler-violations';
import { queryHookError } from './query-hook-error';
import { TransactionClientMisuseError } from './transaction-client-misuse.error';

/**
 * The connection for the work: `release()` throws (only the package returns the
 * connection; otherwise the pool would hand it to the next owner in the middle of our transaction or with
 * our session lock, and our release in finally would fail with "already released"),
 * so does `end()` (the connection would be closed past the pool in the middle of a transaction), and so does a query
 * after the work ends, including through a reference to `query` taken in advance: the end
 * is checked at call time, not only when the property is read. Behind a pooler in
 * transaction mode, a query with session state is a `PoolerIncompatibleError`
 * before it is sent. Both query refusals are marked (`queryHookError`): sent through `tx`, they arrive
 * wrapped in drizzle's `DrizzleQueryError`, and the entry points unwrap them (`ownQueryError`).
 *
 * Listeners: the work removes (`off`, `removeListener`, `removeAllListeners`)
 * only the ones it attached through this same connection. The package's `'error'`
 * handler (without it a session break is a process crash) and its `'notice'` handler (it
 * detects manual transaction termination) cannot be removed from the work.
 * Listeners the work attached and did not remove are removed by `removeWorkListeners` when the
 * work ends, before the connection returns to the pool.
 *
 * Every failed query that went through the wrapper and returned a promise is reported to
 * `onQueryError` (when given): a COMMIT answered with ROLLBACK then names the query that aborted the
 * transaction (`CommitRolledBackError.cause`). The query's own promise is returned unchanged; the
 * report hangs on a branch of it. An own `query` of the connection (a substitute, a test spy) is
 * returned as is without a pooler, as below, and is not reported.
 *
 * Everything else is the connection's own methods, called on the connection itself: the driver
 * state does not see the wrapper.
 */
export function guardedClient(
  client: PoolClient,
  transactionEnded: () => boolean,
  transactionPooler: boolean,
  onQueryError?: (error: unknown) => void,
): PoolClient {
  // Listeners attached by the work: event → functions in the order they were attached.
  const added = new Map<string | symbol, Array<(...args: unknown[]) => void>>();
  const record = (event: string | symbol, listener: (...args: unknown[]) => void): void => {
    added.set(event, [...(added.get(event) ?? []), listener]);
  };
  const forget = (event: string | symbol, listener: unknown): boolean => {
    const listeners = added.get(event) ?? [];
    const index = listeners.lastIndexOf(listener as (...args: unknown[]) => void);
    if (index === -1) {
      return false;
    }
    listeners.splice(index, 1);
    return true;
  };
  const proxy: PoolClient = new Proxy(client, {
    get(target, property) {
      if (property === 'release' || property === 'end') {
        const misuse = property === 'release' ? CLIENT_MISUSE.release : CLIENT_MISUSE.end;
        return (): never => {
          throw new TransactionClientMisuseError(misuse);
        };
      }
      if (property === 'query' && transactionEnded()) {
        return (): never => {
          throw queryHookError(new TransactionClientMisuseError(CLIENT_MISUSE.afterEnd));
        };
      }
      if (
        property === 'on' ||
        property === 'addListener' ||
        property === 'once' ||
        property === 'prependListener' ||
        property === 'prependOnceListener'
      ) {
        return (event: string | symbol, listener: (...args: unknown[]) => void): PoolClient => {
          (
            target[property] as (name: string | symbol, handler: (...args: unknown[]) => void) => unknown
          ).call(target, event, listener);
          record(event, listener);
          return proxy;
        };
      }
      if (property === 'off' || property === 'removeListener') {
        return (event: string | symbol, listener: (...args: unknown[]) => void): PoolClient => {
          if (forget(event, listener)) {
            target.removeListener(event, listener);
          }
          return proxy;
        };
      }
      if (property === 'removeAllListeners') {
        return (event?: string | symbol): PoolClient => {
          for (const [name, listeners] of added) {
            if (event === undefined || name === event) {
              for (const listener of listeners.splice(0)) {
                target.removeListener(name, listener);
              }
            }
          }
          return proxy;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') {
        return value;
      }
      // A property of the instance itself (a substitute, a test spy) is returned as is: binding
      // would create a new function on every read, and `jest.spyOn(client, 'query')`
      // would return a bound copy without the spy API. Prototype methods are
      // bound to the connection: the driver state does not see the wrapper.
      const own = Object.hasOwn(target, property);
      const method = (own ? value : value.bind(target)) as (...args: unknown[]) => unknown;
      if (property !== 'query' || (own && !transactionPooler)) {
        return method;
      }
      return (...args: unknown[]): unknown => {
        if (transactionEnded()) {
          throw queryHookError(new TransactionClientMisuseError(CLIENT_MISUSE.afterEnd));
        }
        if (transactionPooler) {
          const problems = poolerViolations(args[0], args[1]);
          if (problems.length > 0) {
            throw queryHookError(new PoolerIncompatibleError(problems));
          }
        }
        const result = method(...args);
        if (onQueryError !== undefined && typeof (result as { then?: unknown } | null)?.then === 'function') {
          (result as PromiseLike<unknown>).then(undefined, onQueryError);
        }
        return result;
      };
    },
  });
  WORK_LISTENER_CLEANUPS.set(proxy, () => {
    for (const [name, listeners] of added) {
      for (const listener of listeners.splice(0)) {
        client.removeListener(name, listener);
      }
    }
    added.clear();
  });
  return proxy;
}
