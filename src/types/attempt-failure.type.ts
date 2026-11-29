import type { TransactionStage } from './transaction-stage.type';

/** Where and how the attempt failed: the stage and the failure BEFORE `wrapFailure`, for retry classification. */
export interface AttemptFailure {
  stage: TransactionStage;
  error: unknown;
}
