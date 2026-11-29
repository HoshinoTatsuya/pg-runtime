/** The outcome of a service query (ROLLBACK, session cleanup): an answer with warning codes or a failure. */
export type CeilingOutcome =
  | { readonly ok: true; readonly notices: readonly string[]; readonly result?: unknown }
  | { readonly ok: false; readonly error: Error };
