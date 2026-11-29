import { TIMER_LIMIT } from './constants/timer-limit.constant';
import { TRANSACTION_RETRY_DEFAULTS } from './constants/transaction-retry-defaults.constant';
import { retryDelayMs } from './retry-delay-ms';

describe('retryDelayMs: the pause before a transaction retry', () => {
  const half = () => 0.5;

  it('without backoffMs: a non-zero default base, not an immediate retry', () => {
    expect(retryDelayMs(1, undefined, half)).toBe(TRANSACTION_RETRY_DEFAULTS.BACKOFF_MS / 2);
    expect(retryDelayMs(1, undefined, half)).toBeGreaterThan(0);
  });

  it('doubles with each attempt', () => {
    expect([1, 2, 3, 4].map((attempt) => retryDelayMs(attempt, 100, half))).toEqual([50, 100, 200, 400]);
  });

  it('full jitter: a share from 0 to the full pause', () => {
    expect(retryDelayMs(3, 100, () => 0)).toBe(0);
    expect(retryDelayMs(3, 100, () => 0.999)).toBeCloseTo(399.6);
  });

  it('explicit backoffMs: 0 means no pause (the caller choice)', () => {
    expect(retryDelayMs(2, 0, half)).toBe(0);
  });

  it('not above the timer ceiling', () => {
    expect(retryDelayMs(40, 1_000, () => 1)).toBe(TIMER_LIMIT.MAX_DELAY_MS);
  });

  it('a huge attempt number (2^(n-1) = Infinity): the pause is a number within the ceiling, not NaN', () => {
    for (const random of [() => 0, () => 0.5, () => 1]) {
      for (const base of [0, 25, undefined]) {
        const delay = retryDelayMs(1025, base, random);
        expect([base, Number.isFinite(delay), delay <= TIMER_LIMIT.MAX_DELAY_MS]).toEqual([base, true, true]);
      }
    }
    expect(retryDelayMs(1025, 25, () => 0)).toBe(0);
  });
});
