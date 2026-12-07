import { sql } from 'drizzle-orm';

import { SETTING_NAME_PATTERN } from './constants/setting-name.constant';
import { TRANSACTION_DEFAULTS } from './constants/transaction-defaults.constant';
import { ownQueryError } from './own-query-error';
import { safeText } from './safe-text';
import { textDefect } from './text-defect';
import type { SqlExecutor } from './types/sql-executor.type';
import type { TransactionHandle } from './types/transaction-handle.type';

/**
 * Tenant context for RLS policies, for the CURRENT transaction:
 * `set_config(setting, tenantId, true)`. A plain `SET` would stay on the
 * pool connection and go to the next owner (behind a pooler in transaction
 * mode, to a neighbouring client): a query without context would see foreign rows.
 * An empty identifier is refused: a `tenant_id = current_setting(…)` policy on
 * an empty string restricts nothing the way the caller expects.
 *
 * A transaction is required (`rollback` is what distinguishes it from the root client):
 * on the root client `set_config(…, true)` would end together with its own
 * statement, and the queries after it would run without context. An identifier with NUL or
 * a lone surrogate is a `RangeError` before the query: the server would reject the first
 * in the middle of the caller's transaction, the driver would silently replace the second with U+FFFD,
 * and two different tenants would match.
 *
 * The same context without an extra query: the transaction's `localSettings` option.
 */
export async function withTenant(
  tx: SqlExecutor & TransactionHandle,
  tenantId: string,
  setting: string = TRANSACTION_DEFAULTS.TENANT_SETTING,
): Promise<void> {
  if (typeof (tx as { rollback?: unknown } | null | undefined)?.rollback !== 'function') {
    throw new Error(
      'withTenant: a transaction is required (the tx of transactionKeepingFailure work), not the root client: ' +
        'a transaction-level context cannot be set on the root client',
    );
  }
  if (typeof tenantId !== 'string' || tenantId.trim() === '') {
    throw new Error(
      'withTenant: the tenant identifier is empty; the RLS context is not set to an empty value',
    );
  }
  const defect = textDefect(tenantId);
  if (defect !== undefined) {
    throw new RangeError(`withTenant: the tenant identifier ${defect}`);
  }
  if (typeof setting !== 'string' || !SETTING_NAME_PATTERN.test(setting) || !setting.includes('.')) {
    throw new Error(
      `withTenant: setting "${safeText(setting)}" must look like prefix.name or prefix.part.name (an own Postgres setting)`,
    );
  }
  try {
    await tx.execute(sql`SELECT set_config(${setting}, ${tenantId}, true)`);
  } catch (error) {
    // `tx` kept past the end of its transaction: the package's TransactionClientMisuseError, not
    // drizzle's DrizzleQueryError around it (drizzle's one is in its `queryError`).
    throw ownQueryError(error);
  }
}
