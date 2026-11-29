import { deepFreeze } from '../deep-freeze';

export const TRANSACTION_DEFAULTS = {
  /**
   * Ceiling of the package's service query, ms: ROLLBACK, session cleanup, releasing a
   * session advisory lock, a lock polling query right at the wait ceiling.
   * The server executes these queries instantly (a rollback marks the transaction
   * aborted), so a longer wait means a "silent" connection (the network
   * froze, the server hung): without a ceiling it would hold the pool slot until the OS
   * TCP timeout, i.e. minutes. At the ceiling the connection is destroyed.
   */
  ROLLBACK_TIMEOUT_MS: 5_000,
  /** Advisory lock polling interval in `withAdvisoryLock`, ms. */
  ADVISORY_LOCK_POLL_MS: 50,
  /** Tenant context setting for RLS policies (`current_setting('app.tenant_id', true)`). */
  TENANT_SETTING: 'app.tenant_id',
} as const;

deepFreeze(TRANSACTION_DEFAULTS);
