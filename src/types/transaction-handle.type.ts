/**
 * What distinguishes a Drizzle transaction from the root client: `rollback()`. Work
 * that declares the root client (`NodePgDatabase`) as its parameter is a compile
 * error, not an autocommit write outside the caller's transaction.
 *
 * Described structurally for the same reason as `PoolDatabase`: the transaction type
 * is inferred from the PROJECT's work, and comparing it with the package's Drizzle class
 * is not possible: a compiler with unresolved symlinks would consider them different.
 */
export interface TransactionHandle {
  rollback(): never;
}
