import type { RetryReason } from './retry-reason.type';
import type { TransactionStage } from './transaction-stage.type';

/** Retry of the WHOLE transaction (the `retry` option). */
export interface RetryOptions {
  /** Total attempts, integer ≥ 1. */
  readonly attempts: number;
  /** Pause base `backoffMs × 2^(attempt−1)` with full jitter; default 25 ms. */
  readonly backoffMs?: number;
  /**
   * Retry reasons; default `[serialization, deadlock]`. An empty list is
   * refused: a retry turned on without a single reason would silently retry nothing.
   */
  readonly on?: readonly RetryReason[];
  /**
   * Own classification on top of `on`: `true` means retry. Gets the failure (before
   * `wrapFailure`, the original one) and the stage. A failure after cancellation (`signal`)
   * is never retried, and neither is an unknown COMMIT outcome.
   */
  readonly when?: (error: unknown, stage: TransactionStage) => boolean;
}
