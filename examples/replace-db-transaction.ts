import { transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

// query_timeout bounds BEGIN/COMMIT on a frozen network; drizzle({ client }) works on drizzle-orm 0.45 and 1.0.
export const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10, query_timeout: 10_000 });
export const db = drizzle({ client: pool });

// Where you had db.transaction(async (tx) => ...): the same tx, the original failure, a healthy pool.
export const transfer = (from: number, to: number, amount: number) =>
  transactionKeepingFailure(db, async (tx) => {
    await tx.execute(sql`UPDATE accounts SET balance = balance - ${amount} WHERE id = ${from}`);
    await tx.execute(sql`UPDATE accounts SET balance = balance + ${amount} WHERE id = ${to}`);
  });
