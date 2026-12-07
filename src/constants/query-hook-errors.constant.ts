/**
 * The package's errors thrown from inside a query (the guarded connection's `query`: a pooler
 * refusal, a query after the work ended). Filled where they are thrown, read by `ownQueryError`, which
 * takes exactly these, and nothing else, out of drizzle's `DrizzleQueryError`. A weak set: an error
 * nobody holds any more goes away together with its entry.
 */
export const QUERY_HOOK_ERRORS = new WeakSet<Error>();
