import { textDefect } from './text-defect';
import type { AdvisoryLockKey } from './types/advisory-lock-key.type';
import type { AdvisoryLockKeySql } from './types/advisory-lock-key-sql.type';

/**
 * The advisory lock key as an SQL expression of the `$1` parameter plus a label for
 * the refusal. A string becomes `hashtextextended($1, 0)` (64 bits: a key collision between two
 * subsystems on the 32-bit `hashtext` is no longer theoretical), an integer is used as is.
 */
export function advisoryLockKeySql(key: AdvisoryLockKey): AdvisoryLockKeySql {
  if (typeof key === 'string') {
    if (key.trim() === '' || key !== key.trim()) {
      throw new Error(
        `withAdvisoryLock: key "${key}" is empty or has leading or trailing spaces; that is a different lock`,
      );
    }
    const defect = textDefect(key);
    if (defect !== undefined) {
      throw new RangeError(`withAdvisoryLock: the key ${defect}; refused before connecting`);
    }
    return { expression: 'hashtextextended($1::text, 0)', value: key, label: `«${key}»` };
  }
  if (typeof key === 'number' && !Number.isSafeInteger(key)) {
    throw new Error(`withAdvisoryLock: a numeric key must be a safe integer, got ${key}`);
  }
  if (typeof key !== 'number' && typeof key !== 'bigint') {
    throw new Error(`withAdvisoryLock: the key must be a string, number or bigint, got ${typeof key}`);
  }
  const value = BigInt(key);
  if (value < -(2n ** 63n) || value >= 2n ** 63n) {
    throw new Error(`withAdvisoryLock: key ${value} is out of int8 range`);
  }
  return { expression: '$1::bigint', value: value.toString(), label: value.toString() };
}
