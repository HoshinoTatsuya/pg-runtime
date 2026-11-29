import type { TransactionHandle } from './transaction-handle.type';

/**
 * The transaction type of the CONSUMER's database, from its own `transaction`, not the
 * drizzle class from the package's declarations. The package class resolves by its condition
 * (`require` → `.d.cts`), while a consumer on bundler/nodenext ESM or TypeScript 6
 * with `module: commonjs` resolves by `import` (`.d.ts`): two incompatible classes, and
 * `tx.insert(consumer table)` did not compile (TS2345) where the work
 * is not annotated. A database without `transaction` gives only `TransactionHandle`.
 */
export type TransactionOf<Db> = Db extends {
  transaction(work: (tx: infer Tx) => Promise<unknown>, ...rest: never[]): unknown;
}
  ? Tx extends TransactionHandle
    ? Tx
    : TransactionHandle
  : TransactionHandle;
