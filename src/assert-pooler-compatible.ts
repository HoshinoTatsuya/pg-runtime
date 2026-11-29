import { isPool } from './is-pool';
import { poolOf } from './pool-of';
import { PoolerIncompatibleError } from './pooler-incompatible.error';
import { startupParametersOf } from './startup-parameters-of';
import type { PoolDatabase } from './types/pool-database.type';

/**
 * Startup check: the pool settings are compatible with a pooler in transaction mode.
 * The refusal is a `PoolerIncompatibleError` with a list. Transaction ceilings behind a pooler are
 * transaction options (`set_config(…, true)`), not connection parameters.
 * Parameters are looked up where pg takes them from: pool options, the connection string
 * (parsed by pg itself), the process environment (`PGOPTIONS`) and `pg.defaults`.
 * Checked against a fake pool, NOT against a real PgBouncer.
 */
export function assertPoolerCompatible(target: PoolDatabase | object): void {
  const pool = poolOf(target);
  if (!isPool(pool)) {
    throw new Error('assertPoolerCompatible: expected a pg pool or a drizzle database over one');
  }
  const config = (pool as unknown as { options?: Record<string, unknown> }).options ?? {};
  const sources = startupParametersOf(config);
  const problems: string[] = [];
  for (const name of sources.pool) {
    problems.push(`pool parameter ${name} is sent as a session startup parameter`);
  }
  if (sources.connectionString === null) {
    problems.push(
      'the driver could not parse the connection string; session startup parameters cannot be checked',
    );
  }
  for (const name of sources.connectionString ?? []) {
    problems.push(`parameter ${name} in the connection string is sent as a session startup parameter`);
  }
  const named = new Set([...sources.pool, ...(sources.connectionString ?? [])]);
  for (const name of sources.effective.filter((parameter) => !named.has(parameter))) {
    problems.push(
      `parameter ${name} comes from ${name === 'options' ? 'the process environment (PGOPTIONS) or ' : ''}pg.defaults ` +
        'and is sent as a session startup parameter',
    );
  }
  if (problems.length > 0) {
    throw new PoolerIncompatibleError(problems);
  }
}
