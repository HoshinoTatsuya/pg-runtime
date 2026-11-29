/**
 * Resetting own settings (`resetAppSettings`) to the session default is
 * the same as `RESET`: `set_config(name, NULL, false)` returns the setting to the
 * session startup value (`ALTER ROLE/DATABASE … SET`, a startup packet
 * parameter), rather than making it empty (checked on Postgres 15–18: the database default
 * comes back). An empty string (`set_config(…, '', false)`) would itself leave a
 * session value, exactly the state the reset removes.
 *
 * A setting that does not exist in the session (`current_setting(…, true)` is NULL) is not
 * touched: `RESET` would declare it, and a pooler neighbour would see `''` instead of NULL.
 * Names go as one array parameter (`$1`): nothing is substituted into the query text.
 */
export const APP_SETTINGS_RESET_SQL =
  'SELECT pg_catalog.set_config(name, NULL, false) FROM pg_catalog.unnest($1::pg_catalog.text[]) AS name ' +
  'WHERE pg_catalog.current_setting(name, true) IS NOT NULL';
