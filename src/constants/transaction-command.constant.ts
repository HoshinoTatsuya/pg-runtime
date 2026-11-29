import { deepFreeze } from '../deep-freeze';

/** Transaction control commands; `rollback` is also the COMMIT response tag of an aborted transaction. */
export const TRANSACTION_COMMAND = {
  begin: 'BEGIN',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
} as const;

deepFreeze(TRANSACTION_COMMAND);
