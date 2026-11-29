import type { NodePgTransaction } from 'drizzle-orm/node-postgres';
import type { PgDialect } from 'drizzle-orm/pg-core';

import type { DrizzleRelational } from './drizzle-relational.type';

/**
 * The constructor of drizzle's node-postgres transaction, as both supported lines accept it.
 * drizzle-orm 1.0 declares five parameters (`…, nestedIndex, parseRqbJson`), 0.45 declares four
 * (`…, nestedIndex`) and ignores a fifth argument. Both classes are assignable to this signature
 * without a cast, so the compiler checks the adapter against whichever line is installed.
 */
export type DrizzleTransactionClass = new (
  dialect: PgDialect,
  session: ConstructorParameters<typeof NodePgTransaction>[1],
  relational: DrizzleRelational,
  nestedIndex: number,
  parseRqbJson: boolean,
) => InstanceType<typeof NodePgTransaction>;
