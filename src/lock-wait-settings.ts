import { TRANSACTION_DEFAULTS } from './constants/transaction-defaults.constant';
import { positiveInt } from './positive-int';
import { timeoutMs } from './timeout-ms';
import type { AdvisoryLockOptions } from './types/advisory-lock-options.type';

/** Advisory lock wait ceiling and polling interval, checked before connecting. */
export function lockWaitSettings(options: AdvisoryLockOptions): { timeoutMs: number; pollMs: number } {
  const ceiling = timeoutMs('timeoutMs', options.timeoutMs);
  if (ceiling === undefined) {
    throw new Error(
      'withAdvisoryLock: timeoutMs is required; waiting for a lock without a ceiling would hang forever',
    );
  }
  const pollMs = positiveInt('pollMs', options.pollMs) ?? TRANSACTION_DEFAULTS.ADVISORY_LOCK_POLL_MS;
  return { timeoutMs: ceiling, pollMs };
}
