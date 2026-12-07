import { QUERY_HOOK_ERRORS } from './constants/query-hook-errors.constant';

/**
 * Marks an error the package throws from inside a query (`QUERY_HOOK_ERRORS`), so the entry points can
 * take it out of drizzle's `DrizzleQueryError` (`ownQueryError`). Returns the same error.
 */
export function queryHookError<E extends Error>(error: E): E {
  QUERY_HOOK_ERRORS.add(error);
  return error;
}
