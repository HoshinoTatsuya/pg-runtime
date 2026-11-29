import { deepFreeze } from '../deep-freeze';

/**
 * What the work did wrong with the transaction's connection. The value is in the
 * `misuse` field of `TransactionClientMisuseError`: the caller compares it with the constant,
 * not with a string.
 */
export const CLIENT_MISUSE = {
  /** `client.release()` inside the work: the connection would go to the pool in the middle of the transaction. */
  release: 'release',
  /** A query through the connection after the transaction ended: it already belongs to another caller. */
  afterEnd: 'after-end',
  /** `client.end()` inside the work: the connection would be closed in the middle of the transaction past the pool. */
  end: 'end',
} as const;

deepFreeze(CLIENT_MISUSE);
