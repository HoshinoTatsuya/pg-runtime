import { sql } from 'drizzle-orm';

import { runInvoicing } from '../examples/advisory-locks';
import { createDb, orders, placeOrder } from '../examples/quick-start';
import { createTestDatabase } from './testing/test-database';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

/** The README examples run on a real Postgres: "compiles" does not yet mean "works". */
describeDb('README examples on a real database [requires PG_TEST_URL]', () => {
  let database: { url: string; drop(): Promise<void> };
  let handle: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string, [
      'CREATE TABLE orders (id serial PRIMARY KEY, customer text NOT NULL, total integer NOT NULL)',
      "CREATE TABLE invoices (customer_id integer NOT NULL, state text NOT NULL DEFAULT 'draft')",
      'INSERT INTO invoices (customer_id) VALUES (7), (7), (8)',
      'CREATE TABLE accounts (id integer PRIMARY KEY, balance integer NOT NULL)',
      'INSERT INTO accounts VALUES (1, 100), (2, 0)',
    ]);
    handle = createDb(database.url);
  });
  afterAll(async () => {
    await handle?.pool.end();
    await database?.drop();
  });

  it('quick-start: the order is written, the id is returned, the connection went back to the pool', async () => {
    const id = await placeOrder(handle.db, 'alice', 120);
    const rows = await handle.db.select().from(orders);
    expect(rows).toEqual([{ id, customer: 'alice', total: 120 }]);
    expect({ total: handle.pool.totalCount, idle: handle.pool.idleCount }).toEqual({ total: 1, idle: 1 });
  });

  it('advisory-locks: the work under the lock is done exactly for its own client', async () => {
    await expect(runInvoicing(handle.db, 7)).resolves.toBe('done');
    const { rows } = await handle.db.execute<{ customer_id: number; state: string }>(
      sql`SELECT customer_id, state FROM invoices ORDER BY customer_id, state`,
    );
    expect(rows).toEqual([
      { customer_id: 7, state: 'issued' },
      { customer_id: 7, state: 'issued' },
      { customer_id: 8, state: 'draft' },
    ]);
  });

  it('replace-db-transaction: both updates are committed together, the connection went back to the pool', async () => {
    // The example builds its pool from DATABASE_URL when it is loaded, as an application module would.
    process.env.DATABASE_URL = database.url;
    const example =
      require('../examples/replace-db-transaction') as typeof import('../examples/replace-db-transaction');
    try {
      await example.transfer(1, 2, 30);
      const { rows } = await example.db.execute<{ id: number; balance: number }>(
        sql`SELECT id, balance FROM accounts ORDER BY id`,
      );
      expect(rows).toEqual([
        { id: 1, balance: 70 },
        { id: 2, balance: 30 },
      ]);
      expect({ total: example.pool.totalCount, idle: example.pool.idleCount }).toEqual({ total: 1, idle: 1 });
    } finally {
      await example.pool.end();
      delete process.env.DATABASE_URL;
    }
  });
});
