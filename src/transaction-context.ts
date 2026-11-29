import { AsyncLocalStorage } from 'node:async_hooks';

import type { TransactionFrame } from './types/transaction-frame.type';

/**
 * Transactions inside whose work the code runs. Through them a nested call
 * learns that the pool already holds its connection. One instance per package copy:
 * two package copies in a monorepo do not see each other; this is a known limit.
 */
export const TRANSACTION_CONTEXT = new AsyncLocalStorage<readonly TransactionFrame[]>();
