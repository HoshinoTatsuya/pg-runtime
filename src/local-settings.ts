import { SETTING_NAME_PATTERN } from './constants/setting-name.constant';
import { textDefect } from './text-defect';
import { timeoutMs } from './timeout-ms';
import type { TransactionOptions } from './types/transaction-options.type';

/**
 * Transaction settings for one `set_config(…, true)`: timeouts and own ones
 * (`localSettings`). Two settings with the same name (a timeout and an own one, two own ones;
 * case does not matter, Postgres does not distinguish it) are refused: which of the two
 * takes effect would depend on the order in the query.
 */
export function localSettings(options: TransactionOptions): [string, string][] {
  const settings: [string, string][] = [];
  const add = (name: string, value: number | undefined): void => {
    if (value !== undefined) {
      settings.push([name, `${value}ms`]);
    }
  };
  add('lock_timeout', timeoutMs('lockTimeoutMs', options.lockTimeoutMs));
  add('statement_timeout', timeoutMs('statementTimeoutMs', options.statementTimeoutMs));
  add(
    'idle_in_transaction_session_timeout',
    timeoutMs('idleInTransactionTimeoutMs', options.idleInTransactionTimeoutMs),
  );
  for (const [name, value] of Object.entries(options.localSettings ?? {})) {
    if (!SETTING_NAME_PATTERN.test(name)) {
      throw new Error(`transactionKeepingFailure: localSettings: invalid setting name "${name}"`);
    }
    if (typeof value !== 'string') {
      throw new Error(
        `transactionKeepingFailure: localSettings.${name} must be a string, got ${typeof value}`,
      );
    }
    const defect = textDefect(value);
    if (defect !== undefined) {
      throw new RangeError(`transactionKeepingFailure: localSettings.${name} ${defect}`);
    }
    // Postgres compares setting names case-insensitively: `LOCK_TIMEOUT` is
    // the same lock_timeout, `app.X` is the same app.x.
    const taken = settings.find(([other]) => other.toLowerCase() === name.toLowerCase());
    if (taken !== undefined) {
      throw new Error(
        `transactionKeepingFailure: localSettings.${name} is also set by a timeout option or another own setting ` +
          `(${taken[0]}; Postgres does not distinguish name case): which of the two takes effect would depend on the order in the query`,
      );
    }
    settings.push([name, value]);
  }
  return settings;
}
