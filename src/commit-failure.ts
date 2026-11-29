import { CommitOutcomeUnknownError } from './commit-outcome-unknown.error';
import { NO_ACTIVE_TRANSACTION } from './constants/no-active-transaction.constant';
import { isConnectionFailure } from './is-connection-failure';
import type { CeilingOutcome } from './types/ceiling-outcome.type';

/**
 * What to tell the caller about a COMMIT failure.
 *  - The server answered COMMIT with an error (ERROR: a deferred constraint, 40001
 *    at commit): the outcome is known, nothing written; the failure itself is thrown.
 *  - There is no server answer (a break), but the following ROLLBACK succeeded on the same
 *    connection WITHOUT the 25P01 warning: the transaction was still open, COMMIT
 *    did not reach the server: also known, also the failure itself.
 *  - Otherwise COMMIT may have been executed: `CommitOutcomeUnknownError`.
 */
export function commitFailure(error: unknown, rollback: CeilingOutcome): unknown {
  if (!isConnectionFailure(error)) {
    return error;
  }
  if (rollback.ok && !rollback.notices.includes(NO_ACTIVE_TRANSACTION)) {
    return error;
  }
  return new CommitOutcomeUnknownError(error);
}
