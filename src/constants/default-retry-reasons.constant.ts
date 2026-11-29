import type { RetryReason } from '../types/retry-reason.type';
import { RETRY_REASON } from './retry-reason.constant';

/** Retry reasons when `retry.on` is not set: as before 0.6.0. */
export const DEFAULT_RETRY_REASONS: readonly RetryReason[] = [
  RETRY_REASON.serialization,
  RETRY_REASON.deadlock,
];
