import { deepFreeze } from '../deep-freeze';

/**
 * The Node timer delay limit (2^31 − 1 ms): `setTimeout` with a larger value
 * does not wait longer but fires after 1 ms with a TimeoutOverflowWarning. The retry
 * pause `backoffMs × 2^(attempt−1)` exceeds it with a large number of attempts,
 * and the retry would become immediate.
 */
export const TIMER_LIMIT = {
  MAX_DELAY_MS: 2_147_483_647,
} as const;

deepFreeze(TIMER_LIMIT);
