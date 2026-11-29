import { createRequire } from 'node:module';

import { POOLER_STARTUP_PARAMETERS } from './constants/pooler-startup-parameters.constant';

/**
 * Session startup parameters that pg ACTUALLY sends for the pool configuration,
 * by source. Read with the same code pg itself reads them with
 * (`pg/lib/connection-parameters` and its connection string parser), not
 * with a reimplementation: an own parser diverged from the driver (a string without a host,
 * `PGOPTIONS` from the environment, `pg.defaults`). pg sends a parameter only if
 * the value is truthy, and it is checked the same way here.
 *
 * `connectionString`: the values from the string; `undefined` if there is no string;
 * `null` if the string was not parsed (the server would not accept it either, and "not parsed"
 * must not become "no parameters").
 */
export function startupParametersOf(config: Record<string, unknown>): {
  readonly pool: readonly string[];
  readonly connectionString: readonly string[] | undefined | null;
  readonly effective: readonly string[];
} {
  const pgRequire = createRequire(require.resolve('pg/lib/connection-parameters'));
  const ConnectionParameters = pgRequire('pg/lib/connection-parameters') as new (
    config: Record<string, unknown>,
  ) => Record<string, unknown>;
  const parse = (
    pgRequire('pg-connection-string') as {
      parse: (text: string) => Record<string, unknown>;
    }
  ).parse;
  const sent = (source: Record<string, unknown>): string[] =>
    POOLER_STARTUP_PARAMETERS.filter((name) => Boolean(source[name]));
  let connectionString: string[] | undefined | null;
  if (typeof config.connectionString === 'string') {
    try {
      connectionString = sent(parse(config.connectionString));
    } catch {
      connectionString = null;
    }
  }
  return { pool: sent(config), connectionString, effective: sent(new ConnectionParameters(config)) };
}
