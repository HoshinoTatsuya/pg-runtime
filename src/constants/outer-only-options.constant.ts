import type { TransactionOptions } from '../types/transaction-options.type';

/** Transaction-level options: under a savepoint they belong to the outer transaction. */
export const OUTER_ONLY_OPTIONS = [
  'isolationLevel',
  'readOnly',
  'deferrable',
  'lockTimeoutMs',
  'statementTimeoutMs',
  'idleInTransactionTimeoutMs',
  'retry',
  'localSettings',
  'resetAppSettings',
  'resetSession',
  'sessionBaseline',
  'rollbackTimeoutMs',
  'sessionStateCheck',
] as const satisfies readonly (keyof TransactionOptions)[];
