import { deepFreeze } from '../deep-freeze';

/**
 * Why the transaction may be retried in full (`retry.on`). By default
 * `serialization` and `deadlock`, as before 0.6.0.
 */
export const RETRY_REASON = {
  /** 40001 serialization_failure. */
  serialization: 'serialization',
  /** 40P01 deadlock_detected. */
  deadlock: 'deadlock',
  /**
   * 55P03 lock_not_available: `lockTimeoutMs` expired (a foreign transaction held the
   * row or table) or the `withAdvisoryLock` advisory lock was not taken within `timeoutMs`
   * (`AdvisoryLockTimeoutError`, same code).
   */
  lockTimeout: 'lock-timeout',
  /**
   * A connection break BEFORE the work: no pool connection was obtained or BEGIN
   * failed because of a break (class 08, 57P01–57P03, FATAL, a socket error). The work
   * did not start, so a retry is safe even for non-idempotent work.
   */
  connectionBeforeWork: 'connection-before-work',
} as const;

deepFreeze(RETRY_REASON);
