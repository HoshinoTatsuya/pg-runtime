/**
 * Parsing `set_config(name, value, is_local)`: the call (including
 * `pg_catalog.set_config`), the third argument as the literal `true` or a `$n` parameter
 * (with or without a cast to bool), and the parameter values the server reads
 * as true (case and surrounding spaces do not matter).
 */
export const SET_CONFIG_LOCAL = Object.freeze({
  call: /\bset_config\s*\(/gi,
  literal: /^true(?:\s*::\s*bool(?:ean)?)?$/i,
  parameter: /^\$(\d+)(?:\s*::\s*bool(?:ean)?)?$/i,
  trueText: /^\s*(?:true|t|on|yes|y|1)\s*$/i,
});
