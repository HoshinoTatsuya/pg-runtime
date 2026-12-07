import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { runInvoicing } from '../examples/advisory-locks';
import { placeOrderFindingOutcome, transactionStatus } from '../examples/commit-outcome';
import { createDb, orders, placeOrder } from '../examples/quick-start';
import { CLIENT_MISUSE } from './constants/client-misuse.constant';
import { PoolerIncompatibleError } from './pooler-incompatible.error';
import { createTestDatabase } from './testing/test-database';
import { TransactionClientMisuseError } from './transaction-client-misuse.error';
import { transactionKeepingFailure } from './transaction-keeping-failure';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

/** The README examples run on a real Postgres: "compiles" does not yet mean "works". */
describeDb('README examples on a real database [requires PG_TEST_URL]', () => {
  let database: { url: string; drop(): Promise<void> };
  let handle: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string, [
      'CREATE TABLE orders (id serial PRIMARY KEY, customer text NOT NULL, total integer NOT NULL)',
      // COMMIT of a 'slow-…' order takes 1.5 s on the server; 'slow-abort' is then refused at COMMIT.
      `CREATE FUNCTION orders_slow_commit() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF NEW.customer LIKE 'slow-%' THEN PERFORM pg_sleep(1.5); END IF;
           IF NEW.customer = 'slow-abort' THEN RAISE EXCEPTION 'refused at COMMIT'; END IF;
           RETURN NULL;
         END $$`,
      `CREATE CONSTRAINT TRIGGER orders_slow_commit AFTER INSERT ON orders
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION orders_slow_commit()`,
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

  // The README's Errors section: the package's error raised inside a query sent through `tx` reaches the caller
  // of transactionKeepingFailure as itself (on both drizzle lines), so the pooler example's instanceof holds.
  it('transaction-pooler: a refused SET sent through tx is PoolerIncompatibleError for the caller', async () => {
    const outcome = await transactionKeepingFailure(
      handle.db,
      async (tx) => {
        await tx.execute(sql`SET work_mem = '64MB'`);
      },
      { transactionPooler: true },
    ).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(PoolerIncompatibleError);
    expect([
      (outcome as PoolerIncompatibleError).problems,
      (outcome as PoolerIncompatibleError).queryError?.query,
    ]).toEqual([['SET without LOCAL stays on the server connection'], "SET work_mem = '64MB'"]);
  });

  it("a query through tx outside the package's functions, after the work ended: drizzle's error, TransactionClientMisuseError in cause", async () => {
    let later: (() => Promise<unknown>) | undefined;
    await transactionKeepingFailure(handle.db, async (tx) => {
      later = () => tx.execute(sql`SELECT 1`);
    });
    const outcome = await Promise.resolve()
      .then(() => later?.())
      .catch((error: unknown) => error);
    expect((outcome as Error).constructor.name).toBe('DrizzleQueryError');
    const misuse = (outcome as Error).cause;
    expect(misuse).toBeInstanceOf(TransactionClientMisuseError);
    expect((misuse as TransactionClientMisuseError).misuse).toBe(CLIENT_MISUSE.afterEnd);
  });

  // COMMIT outlives the client's query_timeout (1 s against 1.5 s on the server): its answer is lost, the
  // package throws CommitOutcomeUnknownError, and the example asks pg_xact_status() what happened.
  it.each([
    ['slow-commit', 'committed', 1],
    ['slow-abort', 'aborted', 0],
  ])(
    'commit-outcome: a lost COMMIT answer for %s: pg_xact_status() says %s, rows stored: %d',
    async (customer, status, stored) => {
      const pool = new Pool({ connectionString: database.url, max: 2, query_timeout: 1_000 });
      pool.on('error', () => undefined);
      try {
        await expect(
          placeOrderFindingOutcome({ pool, db: drizzle({ client: pool }) }, customer, 1),
        ).resolves.toEqual({
          status,
        });
        const { rowCount } = await pool.query('SELECT 1 FROM orders WHERE customer = $1', [customer]);
        expect(rowCount).toBe(stored);
      } finally {
        await pool.end();
      }
    },
  );

  // After a failover to an asynchronous standby the recorded id can be ahead of the new primary, and
  // pg_xact_status() raises "transaction ID … is in the future": the example answers unknown, not an error.
  it('commit-outcome: a committed id is committed; an id ahead of the server (as after a failover) is unknown', async () => {
    const { rows } = await handle.pool.query<{ xid: string; ahead: string }>(
      'SELECT pg_current_xact_id()::text AS xid, (pg_current_xact_id()::text::bigint + 1000000)::text AS ahead',
    );
    const { xid, ahead } = rows[0] as { xid: string; ahead: string };
    await expect(transactionStatus(handle.pool, xid)).resolves.toBe('committed');
    await expect(
      handle.pool.query('SELECT pg_xact_status($1::xid8)', [ahead]).catch((error: Error) => error.message),
    ).resolves.toMatch(/^transaction ID \d+ is in the future$/);
    await expect(transactionStatus(handle.pool, ahead)).resolves.toBe('unknown');
  });

  it('commit-outcome: the server cannot be reached for the lookup: unknown, not an error', async () => {
    const unreachable = new Pool({ connectionString: 'postgres://postgres@127.0.0.1:1/none' });
    try {
      await expect(transactionStatus(unreachable, '1000')).resolves.toBe('unknown');
    } finally {
      await unreachable.end();
    }
  });

  it('commit-outcome: COMMIT answered in time: committed with the id, no status query', async () => {
    const outcome = await placeOrderFindingOutcome(handle, 'bob', 5);
    expect(outcome).toEqual({ status: 'committed', id: expect.any(Number) });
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
