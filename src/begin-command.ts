import { ISOLATION_LEVEL } from './constants/isolation-level.constant';
import { TRANSACTION_COMMAND } from './constants/transaction-command.constant';
import { safeText } from './safe-text';
import type { TransactionOptions } from './types/transaction-options.type';

/** BEGIN with an isolation level and mode taken from a dictionary, not from the caller's string (it would go into SQL). */
export function beginCommand(options: TransactionOptions): string {
  const parts: string[] = [TRANSACTION_COMMAND.begin];
  if (options.isolationLevel !== undefined) {
    if (!Object.values(ISOLATION_LEVEL).includes(options.isolationLevel)) {
      throw new Error(
        `transactionKeepingFailure: unknown isolation level ${safeText(options.isolationLevel)}`,
      );
    }
    parts.push(`ISOLATION LEVEL ${options.isolationLevel}`);
  }
  if (options.readOnly === true) {
    parts.push('READ ONLY');
  }
  if (options.deferrable === true) {
    parts.push('DEFERRABLE');
  }
  return parts.join(' ');
}
