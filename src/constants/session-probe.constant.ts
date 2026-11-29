/**
 * Connection state snapshot: one source for the check behind a pooler
 * (`transactionPooler`) and for the cleanup baseline (`resetSession` with
 * `SESSION_BASELINE.connect`). The pooler check: one row, a column per
 * kind (`SESSION_STATE_KIND`), each a sorted `text[]`. Read
 * at the start of the transaction (in the same message as BEGIN) and right after COMMIT or
 * ROLLBACK (in the same message): the pooler hands the server connection to another
 * client only when ready after the WHOLE message, so both snapshots come from
 * the same server connection. The state before the transaction (another pooler client
 * could have left it) is not blamed: the difference is judged.
 *
 * - settings: `pg_settings` with source `session` (neither `SET LOCAL` nor
 *   `set_config(…, true)` stays there after the transaction); settings of the
 *   transaction itself (`transaction_*`) are not compared: in the initial snapshot they already
 *   come from BEGIN. Own settings (`app.*`) are not visible there at all (Postgres hides
 *   them from `SHOW ALL` too); only the text filter guards them;
 * - role: `session_user`/`current_user`, one element each (`name = value`,
 *   like settings: the `resetSession` cleanup also parses the snapshot to restore
 *   the baseline): `role` and `session_authorization` are not visible in `pg_settings`;
 * - temporary objects: dependencies on this session's temporary schema
 *   (`pg_depend` by index, not a scan of `pg_class`: on a database with hundreds of thousands
 *   of tables the check would cost milliseconds);
 * - WITH HOLD cursors, prepared statements, `pg_listening_channels()`,
 *   advisory locks of this session (after COMMIT/ROLLBACK only session ones remain).
 */
export const SESSION_PROBE_SQL = `SELECT
  ARRAY(SELECT name || ' = ' || setting FROM pg_catalog.pg_settings
        WHERE source = 'session' AND name NOT LIKE 'transaction\\_%' ORDER BY 1) AS setting,
  ARRAY[pg_catalog.format('current_user = %s', current_user), pg_catalog.format('session_user = %s', session_user)] AS role,
  ARRAY(SELECT pg_catalog.pg_describe_object(classid, objid, objsubid) FROM pg_catalog.pg_depend
        WHERE refclassid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
          AND refobjid = pg_catalog.pg_my_temp_schema() AND refobjid <> 0 ORDER BY 1) AS temporary_object,
  ARRAY(SELECT name::text FROM pg_catalog.pg_cursors WHERE is_holdable ORDER BY 1) AS holdable_cursor,
  ARRAY(SELECT name::text FROM pg_catalog.pg_prepared_statements ORDER BY 1) AS prepared_statement,
  ARRAY(SELECT c::text FROM pg_catalog.pg_listening_channels() AS c ORDER BY 1) AS listen_channel,
  ARRAY(SELECT pg_catalog.format('%s:%s:%s %s', classid, objid, objsubid, mode) FROM pg_catalog.pg_locks
        WHERE locktype = 'advisory' AND pid = pg_catalog.pg_backend_pid() AND granted ORDER BY 1) AS advisory_lock`;
