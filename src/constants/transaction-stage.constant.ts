import { deepFreeze } from '../deep-freeze';
import { TRANSACTION_COMMAND } from './transaction-command.constant';

/**
 * The transaction step at which the failure happened: the begin command (the transaction did not
 * start, the connection is destroyed), the work (everything between the answer to BEGIN and
 * sending COMMIT: the caller's work and the package's own queries inside the
 * transaction: `localSettings` parameters, parsing the session snapshot, the
 * `resetAppSettings` reset; rollback is a ROLLBACK on a healthy connection) or commit. For commands the value is the text of the sent command:
 * projects put it into the `query` of their `QueryFailedError` (`wrapFailure`) and
 * compare the stage with `TRANSACTION_STAGE.work`, not with a string.
 */
export const TRANSACTION_STAGE = {
  begin: TRANSACTION_COMMAND.begin,
  work: 'work',
  commit: TRANSACTION_COMMAND.commit,
} as const;

deepFreeze(TRANSACTION_STAGE);
