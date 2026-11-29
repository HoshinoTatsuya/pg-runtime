/**
 * Whether an open transaction is left on the connection: `now()` is the start of the transaction,
 * `statement_timestamp()` is the start of the statement. In the implicit transaction of a single
 * statement they are equal, inside `BEGIN` they are not. The query must go WITHOUT
 * parameters, i.e. over the simple protocol: over the extended one (Parse/Bind/Execute)
 * they differ even outside a transaction: measured 2000 false "in transaction" out of 2000,
 * against 0 out of 2000 over the simple protocol and 0 misses out of 1000 right after BEGIN.
 */
export const OPEN_TRANSACTION_PROBE_SQL = 'SELECT now() <> statement_timestamp() AS in_tx';
