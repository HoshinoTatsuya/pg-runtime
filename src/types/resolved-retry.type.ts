import type { RetryReason } from './retry-reason.type';
import type { TransactionStage } from './transaction-stage.type';

/** Checked retry settings. */
export interface ResolvedRetry {
  readonly attempts: number;
  readonly backoffMs: number | undefined;
  readonly reasons: ReadonlySet<RetryReason>;
  readonly when: ((error: unknown, stage: TransactionStage) => boolean) | undefined;
}
