import { SETTING_NAME_PATTERN } from './constants/setting-name.constant';
import { safeText } from './safe-text';
import type { TransactionOptions } from './types/transaction-options.type';

/**
 * `resetAppSettings` names, checked before connecting: an array of own settings
 * of the form `prefix.name`. A Postgres setting without a prefix (`work_mem`, `role`,
 * `search_path`) is refused: resetting the role or search path in the middle of the cleanup is a different
 * operation, and `resetSession` does it, not this option.
 */
export function appSettingNames(options: TransactionOptions): readonly string[] {
  const names: unknown = options.resetAppSettings;
  if (names === undefined) {
    return [];
  }
  if (!Array.isArray(names)) {
    throw new Error('transactionKeepingFailure: resetAppSettings must be an array of own setting names');
  }
  for (const name of names) {
    if (typeof name !== 'string' || !SETTING_NAME_PATTERN.test(name) || !name.includes('.')) {
      throw new Error(
        `transactionKeepingFailure: resetAppSettings: "${safeText(name)}" is not an own setting name (prefix.name)`,
      );
    }
  }
  return [...names] as string[];
}
