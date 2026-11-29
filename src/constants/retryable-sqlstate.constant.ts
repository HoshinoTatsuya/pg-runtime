import { deepFreeze } from '../deep-freeze';

/** SQLSTATEs after which the transaction may be retried in full (the `retry` option). */
export const RETRYABLE_SQLSTATE = {
  serializationFailure: '40001',
  deadlockDetected: '40P01',
} as const;

deepFreeze(RETRYABLE_SQLSTATE);
