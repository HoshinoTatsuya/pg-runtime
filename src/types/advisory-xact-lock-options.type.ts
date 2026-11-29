import type { AdvisoryLockOptions } from './advisory-lock-options.type';
import type { TransactionOptions } from './transaction-options.type';

/** `withAdvisoryLock` options: the lock ceiling and the options of the transaction the work runs in. */
export type AdvisoryXactLockOptions = AdvisoryLockOptions & Omit<TransactionOptions, 'signal' | 'nested'>;
