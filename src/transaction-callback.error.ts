import { safeText } from './safe-text';

/**
 * A transaction option callback (`retry.when`, `wrapFailure`) threw while analysing
 * an attempt's failure. This failure is thrown: the original attempt failure is in `cause`
 * (the analysis starts from WHAT failed, not from the callback error), the callback failure is
 * in `callbackError`. The attempt is not retried: no retry decision was made.
 */
export class TransactionCallbackError extends Error {
  public override readonly name = 'TransactionCallbackError';

  public constructor(
    public readonly callback: 'retry.when' | 'wrapFailure',
    public readonly callbackError: unknown,
    failure: unknown,
  ) {
    super(
      `${callback} threw (${safeText(callbackError)}) while analysing the failure: ${safeText(failure)}`,
      {
        cause: failure,
      },
    );
  }
}
