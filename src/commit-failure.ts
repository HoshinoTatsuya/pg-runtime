import { clientMinMessagesOf } from './client-min-messages-of';
import { CommitOutcomeUnknownError } from './commit-outcome-unknown.error';
import { COMMIT_PROBE } from './constants/commit-probe.constant';
import { NO_ACTIVE_TRANSACTION } from './constants/no-active-transaction.constant';
import { isConnectionFailure } from './is-connection-failure';
import type { CeilingOutcome } from './types/ceiling-outcome.type';

/**
 * What to tell the caller about a COMMIT failure. `rollback` is the outcome of `COMMIT_PROBE.sql`
 * (ROLLBACK, then the `client_min_messages` it ran with).
 *  - The server answered COMMIT with an error (ERROR: a deferred constraint, 40001
 *    at commit): the outcome is known, nothing written; the failure itself is thrown.
 *  - There is no server answer (a break, a client-side `query_timeout`), but the following
 *    ROLLBACK succeeded on the same connection WITHOUT the 25P01 warning, and the level read after
 *    it lets that warning through: the transaction was still open, COMMIT did not reach the
 *    server: also known, also the failure itself.
 *  - Otherwise COMMIT may have been executed: `CommitOutcomeUnknownError`. That includes a
 *    ROLLBACK whose warning could not have arrived (`client_min_messages = error`) and a level
 *    that could not be read: "could not tell" is never "not committed".
 */
export function commitFailure(error: unknown, rollback: CeilingOutcome): unknown {
  if (!isConnectionFailure(error)) {
    return error;
  }
  if (!rollback.ok) {
    return new CommitOutcomeUnknownError(error);
  }
  if (rollback.notices.includes(NO_ACTIVE_TRANSACTION)) {
    return new CommitOutcomeUnknownError(error);
  }
  const level = clientMinMessagesOf(rollback.result);
  if (level === undefined) {
    return new CommitOutcomeUnknownError(
      error,
      'the client_min_messages level after ROLLBACK could not be read, so the absence of warning 25P01 proves nothing',
    );
  }
  if ((COMMIT_PROBE.levelsSuppressingWarnings as readonly string[]).includes(level)) {
    return new CommitOutcomeUnknownError(
      error,
      `client_min_messages = ${level} suppresses warning 25P01, so the following ROLLBACK cannot tell whether COMMIT ran`,
    );
  }
  return error;
}
