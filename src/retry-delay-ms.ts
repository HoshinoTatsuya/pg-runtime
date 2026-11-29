import { TIMER_LIMIT } from './constants/timer-limit.constant';
import { TRANSACTION_RETRY_DEFAULTS } from './constants/transaction-retry-defaults.constant';

/**
 * The pause before retrying attempt `attempt` (from 1): `backoffMs × 2^(attempt−1)`,
 * a random fraction from zero up to it (full jitter), no higher than the timer ceiling. Without
 * `backoffMs`, `TRANSACTION_RETRY_DEFAULTS.BACKOFF_MS`, not zero: a deadlock
 * retried immediately meets the same rival in the same order.
 */
export function retryDelayMs(attempt: number, backoffMs: number | undefined, random: () => number): number {
  const base = backoffMs ?? TRANSACTION_RETRY_DEFAULTS.BACKOFF_MS;
  // The ceiling goes before the fraction: with attempt ≥ 1025 the power of two is Infinity, and
  // 0 × Infinity would give NaN (fraction 0 or base 0), not a pause.
  const ceiling = base === 0 ? 0 : Math.min(TIMER_LIMIT.MAX_DELAY_MS, base * 2 ** (attempt - 1));
  return random() * ceiling;
}
