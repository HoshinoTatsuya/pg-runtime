import { POSTGRES_LIMIT } from './constants/postgres-limit.constant';
import { positiveInt } from './positive-int';

/**
 * A transaction ceiling: an integer > 0 and no more than Postgres int4. A larger value is refused
 * by the server with 22023 only after BEGIN, on every call and with the `work` stage, as
 * if the work failed; here it is refused before connecting and with the option name.
 */
export function timeoutMs(name: string, value: number | undefined): number | undefined {
  const checked = positiveInt(name, value);
  if (checked !== undefined && checked > POSTGRES_LIMIT.MAX_TIMEOUT_MS) {
    throw new Error(
      `transactionKeepingFailure: ${name} must be no more than ${POSTGRES_LIMIT.MAX_TIMEOUT_MS} (Postgres int4 ms), got ${checked}`,
    );
  }
  return checked;
}
