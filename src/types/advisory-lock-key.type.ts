/**
 * An advisory lock key: an integer (int8, a `number` must be a safe integer) or a string
 * (`hashtextextended(key, 0)`, 64 bits).
 */
export type AdvisoryLockKey = number | bigint | string;
