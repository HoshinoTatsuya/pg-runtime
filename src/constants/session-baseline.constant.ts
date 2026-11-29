import { deepFreeze } from '../deep-freeze';

/**
 * Which state `resetSession` returns the pool connection to after the work.
 */
export const SESSION_BASELINE = {
  /**
   * Default: the state the connection had when it entered its first transaction
   * with `resetSession`, with everything the `pool.on('connect')` handler set
   * (`SET search_path`, `SET TIME ZONE`, `SET ROLE`, `LISTEN`). The snapshot is taken with the same
   * query and in the same message as the `transactionPooler` check, once per
   * connection.
   */
  connect: 'connect',
  /**
   * The session defaults (`RESET ALL`): the session startup parameters and
   * `ALTER ROLE/DATABASE … SET` stay, what was set on connect is lost. No snapshot.
   */
  defaults: 'defaults',
} as const;

deepFreeze(SESSION_BASELINE);
