import { safeText } from './safe-text';

/**
 * Cancellation arrived in the pause between retries: there will be no new attempt. The failure of
 * the last attempt (40001, 40P01…) is in `cause`, the cancellation reason
 * (`signal.reason`) is in `reason`. Previously only `signal.reason` was thrown,
 * and the analysis started from "cancelled" without WHAT was being retried.
 */
export class TransactionRetryAbortedError extends Error {
  public override readonly name = 'TransactionRetryAbortedError';

  public constructor(
    public readonly reason: unknown,
    lastFailure: unknown,
  ) {
    super(`transaction retry cancelled (${safeText(reason)}); ` + `last failure: ${safeText(lastFailure)}`, {
      cause: lastFailure,
    });
  }
}
