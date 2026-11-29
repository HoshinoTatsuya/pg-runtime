import { deepFreeze } from '../deep-freeze';

/**
 * Kinds of server connection state that outlive the transaction:
 * behind a pooler in transaction mode the next pooler client gets it.
 * The value is a column of the check query (`SESSION_PROBE_SQL`).
 */
export const SESSION_STATE_KIND = {
  /**
   * A Postgres setting with a session value: `SET` without LOCAL, `set_config(…, false)`,
   * `SET SESSION CHARACTERISTICS`. Postgres does not show own settings (`app.*`)
   * either in `pg_settings` or in `SHOW ALL`; only the text filter catches them.
   */
  setting: 'setting',
  /** Session role: `SET ROLE`, `SET SESSION AUTHORIZATION`. */
  role: 'role',
  /** An object in the temporary schema: a table without ON COMMIT DROP, a sequence, view, function, type. */
  temporaryObject: 'temporary_object',
  /** A WITH HOLD cursor. */
  holdableCursor: 'holdable_cursor',
  /** A prepared statement (`PREPARE`, a named protocol statement). */
  preparedStatement: 'prepared_statement',
  /** A `LISTEN` subscription. */
  listenChannel: 'listen_channel',
  /** A session advisory lock. */
  advisoryLock: 'advisory_lock',
} as const;

deepFreeze(SESSION_STATE_KIND);
