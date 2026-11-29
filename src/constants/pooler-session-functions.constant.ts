/**
 * Functions that leave server connection state after the transaction,
 * anywhere in the query code (`sqlCode`): `pg_catalog.` and quoting the name do not hide them.
 * `set_config` is separate (`setConfigViolations`): there the third argument decides.
 */
export const POOLER_SESSION_FUNCTIONS: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  [/\bpg_(?:try_)?advisory_(?:un)?lock(?:_shared)?\s*\(/i, 'a session advisory lock (use *_xact_lock)'],
  [
    /\bpg_advisory_unlock_all\s*\(/i,
    'pg_advisory_unlock_all releases session locks of the server connection',
  ],
  [/\bdblink_connect(?:_u)?\s*\(/i, 'dblink_connect: a dblink connection lives in the server connection'],
  [
    /\bpg_replication_origin_session_(?:setup|reset)\s*\(/i,
    'a session replication origin is server connection state',
  ],
] as const);
