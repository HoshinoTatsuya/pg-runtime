/**
 * A Drizzle database over a pg pool, described STRUCTURALLY, not by the `NodePgDatabase` type.
 *
 * Drizzle classes carry protected fields, and TypeScript compares them by
 * file identity. A compiler that does not resolve pnpm symlinks to one path
 * (ts-jest, if it runs installed packages through itself) sees the
 * project's drizzle-orm and the package's drizzle-orm as two different modules, and
 * the project's `drizzle({ client: pool })` no longer fits the package parameter, even though
 * the project's `tsc` accepts it. The package needs only `$client`; that it is a pool
 * is checked at the entry (`instanceof Pool`).
 */
export interface PoolDatabase {
  readonly $client: unknown;
}
