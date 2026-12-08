import { deepFreeze } from '../deep-freeze';
import { TRANSACTION_COMMAND } from './transaction-command.constant';

/**
 * The ROLLBACK after a COMMIT without a server answer, and what it reads.
 *
 * ROLLBACK tells "COMMIT never reached the server" (the transaction is still open: no warning)
 * from "COMMIT was executed or failed on the server" (warning 25P01, "there is no transaction in
 * progress"). The warning reaches the client only while `client_min_messages` is `warning` or
 * lower; with `error` (a role, database or connection setting against NOTICE noise) it is
 * suppressed, and a committed transaction would look like one that never reached the server.
 * So the same message reads the level right after ROLLBACK, in the same session and, behind a
 * pooler, on the same server connection: ROLLBACK ends the transaction and restores what the
 * transaction changed itself, so the value is the one ROLLBACK ran with when COMMIT was executed.
 * Measured on Postgres 17.11 with a 450 ms deferred trigger and `query_timeout: 300`: with
 * `client_min_messages = error` the 0.11 classifier threw the plain timeout for a stored row.
 *
 * Levels at which a WARNING is sent to the client: every value of `client_min_messages` except
 * `error` (Postgres 15-19 accept DEBUG5-DEBUG1, LOG, NOTICE, WARNING, ERROR).
 */
export const COMMIT_PROBE = {
  sql: `${TRANSACTION_COMMAND.rollback}; SELECT current_setting('client_min_messages') AS level`,
  levelsSuppressingWarnings: ['error'],
} as const;

deepFreeze(COMMIT_PROBE);
