/**
 * Cleanup of the session state the work left on the pool connection
 * (`resetSession`): WITH HOLD cursors, `SET SESSION AUTHORIZATION`, `SET` without
 * LOCAL, `LISTEN`, session advisory locks, temporary tables, sequence
 * state. This is `DISCARD ALL` WITHOUT `DEALLOCATE ALL`: pg remembers the named
 * statements it prepared on the connection, and after they are removed on the
 * server the next query with the same name would answer "prepared statement does
 * not exist". One query, one round trip to the database.
 */
export const SESSION_RESET_SQL =
  'CLOSE ALL; SET SESSION AUTHORIZATION DEFAULT; RESET ALL; UNLISTEN *; ' +
  'SELECT pg_advisory_unlock_all(); DISCARD TEMP; DISCARD SEQUENCES';
