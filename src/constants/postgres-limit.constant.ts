import { deepFreeze } from '../deep-freeze';

/**
 * Limits of Postgres settings. The ceilings `lock_timeout`, `statement_timeout`,
 * `idle_in_transaction_session_timeout` are int4 in ms (`pg_settings.max_val`
 * 2147483647, ~24.8 days): a larger value is refused with 22023 "Value exceeds integer
 * range", and only after BEGIN, at the work stage. Checked before touching the database.
 */
export const POSTGRES_LIMIT = {
  MAX_TIMEOUT_MS: 2_147_483_647,
} as const;

deepFreeze(POSTGRES_LIMIT);
