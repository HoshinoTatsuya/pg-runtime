import type { NodePgTransaction } from 'drizzle-orm/node-postgres';

/**
 * What drizzle builds `tx.query.*` from, in the shape of the INSTALLED drizzle-orm line:
 * the relational schema in 0.45 (`{ fullSchema, schema, tableNamesMap }`, `undefined` without
 * `schema`), the relations config in 1.0 (`defineRelations(...)`, `{}` without `relations`).
 * Taken from the transaction constructor itself, so the type follows the consumer's drizzle-orm
 * instead of naming either line.
 */
export type DrizzleRelational = ConstructorParameters<typeof NodePgTransaction>[2];
