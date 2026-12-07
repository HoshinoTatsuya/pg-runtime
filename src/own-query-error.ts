import { DrizzleQueryError } from 'drizzle-orm';

import { QUERY_HOOK_ERRORS } from './constants/query-hook-errors.constant';

/**
 * The package's own error out of drizzle's query wrapper. A query sent through `tx` runs inside
 * drizzle's prepared query, which wraps whatever the driver threw in its `DrizzleQueryError` (both
 * drizzle-orm lines): an error the package raised from its query hook (`PoolerIncompatibleError`,
 * `TransactionClientMisuseError`) would reach the caller as the `cause` of drizzle's error, and
 * `instanceof` on it would be false.
 *
 * Only a `DrizzleQueryError` whose DIRECT cause is an error the package threw from a query hook
 * (`QUERY_HOOK_ERRORS`) is unwrapped; any other value is returned as is: a server error, the
 * caller's own wrapper around the package's error, a drizzle error around someone else's.
 *
 * drizzle's error stays reachable as `queryError` on the returned error (its `query` and `params` name
 * the refused statement). The property is not enumerable: `queryError.cause` is the error itself, and
 * a logger that walks enumerable properties would otherwise follow a cycle.
 */
export function ownQueryError(error: unknown): unknown {
  if (!(error instanceof DrizzleQueryError)) {
    return error;
  }
  const cause: unknown = error.cause;
  if (!(cause instanceof Error) || !QUERY_HOOK_ERRORS.has(cause)) {
    return error;
  }
  if (!Object.hasOwn(cause, 'queryError')) {
    Object.defineProperty(cause, 'queryError', { value: error, enumerable: false, configurable: true });
  }
  return cause;
}
