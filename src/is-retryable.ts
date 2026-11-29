import { CommitOutcomeUnknownError } from './commit-outcome-unknown.error';
import { RETRY_REASON } from './constants/retry-reason.constant';
import { RETRY_REASON_SQLSTATE } from './constants/retry-reason-sqlstate.constant';

import { TRANSACTION_STAGE } from './constants/transaction-stage.constant';
import { errorChain } from './error-chain';
import { isTransientConnectionFailure } from './is-transient-connection-failure';
import { ManualTransactionControlError } from './manual-transaction-control.error';
import { SessionStateLeakError } from './session-state-leak.error';
import { TransactionCallbackError } from './transaction-callback.error';
import type { ResolvedRetry } from './types/resolved-retry.type';
import type { TransactionStage } from './types/transaction-stage.type';

/**
 * Whether the attempt may be retried. The SQLSTATE is looked up in the failure and in its `cause`
 * (wrapFailure, DrizzleQueryError). An unknown COMMIT outcome is never retried:
 * a retry could duplicate what was committed; the work ended the
 * transaction itself (`ManualTransactionControlError`): neither. The server connection state
 * behind a pooler changed: neither, since the work may have committed, and a
 * retry would leave the same state once more.
 */
export function isRetryable(error: unknown, stage: TransactionStage, retry: ResolvedRetry): boolean {
  const chain = errorChain(error);
  if (
    chain.some(
      (link) =>
        link instanceof CommitOutcomeUnknownError ||
        link instanceof SessionStateLeakError ||
        link instanceof ManualTransactionControlError,
    )
  ) {
    return false;
  }
  const codes = new Set(
    [...retry.reasons].map((reason) => RETRY_REASON_SQLSTATE[reason]).filter((code) => code !== undefined),
  );
  if (chain.some((link) => codes.has((link as { code?: unknown }).code as string))) {
    return true;
  }
  if (
    retry.reasons.has(RETRY_REASON.connectionBeforeWork) &&
    stage === TRANSACTION_STAGE.begin &&
    isTransientConnectionFailure(error)
  ) {
    return true;
  }
  if (retry.when === undefined) {
    return false;
  }
  let decision: unknown;
  try {
    decision = retry.when(error, stage);
  } catch (callbackError) {
    // A callback throw must not replace the attempt's failure: that one goes into cause.
    throw new TransactionCallbackError('retry.when', callbackError, error);
  }
  return decision === true;
}
