import { RETRY_REASON } from './constants/retry-reason.constant';
import { RETRY_REASON_SQLSTATE } from './constants/retry-reason-sqlstate.constant';

/**
 * The advisory lock was not taken within `timeoutMs`: another session holds it. The work did not
 * start. `code` is 55P03 (lock_not_available), like an expired
 * `lock_timeout`: it is the same cause of refusal, and `retry.on: ['lock-timeout']`
 * of `withAdvisoryLock` retries the transaction together with taking the lock.
 */
export class AdvisoryLockTimeoutError extends Error {
  public override readonly name = 'AdvisoryLockTimeoutError';
  public readonly code = RETRY_REASON_SQLSTATE[RETRY_REASON.lockTimeout] as string;

  public constructor(
    public readonly key: string,
    public readonly timeoutMs: number,
  ) {
    super(
      `advisory lock ${key} was not taken within ${timeoutMs} ms: another session holds it; the work did not start`,
    );
  }
}
