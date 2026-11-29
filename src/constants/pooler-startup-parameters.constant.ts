/**
 * Session startup parameters that a pooler in transaction mode does not pass to the
 * server or rejects (PgBouncer: "unsupported startup parameter" if they are
 * not in ignore_startup_parameters), and with ignore loses silently: a ceiling
 * set this way has no effect.
 */
export const POOLER_STARTUP_PARAMETERS: readonly string[] = Object.freeze([
  'options',
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
]);
