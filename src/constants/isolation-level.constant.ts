import { deepFreeze } from '../deep-freeze';

/** Transaction isolation levels as values, not as a string from the caller (it would go into SQL). */
export const ISOLATION_LEVEL = {
  readCommitted: 'READ COMMITTED',
  repeatableRead: 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
} as const;

deepFreeze(ISOLATION_LEVEL);
