import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';

import { NESTED_TRANSACTION } from './constants/nested-transaction.constant';
import { createTestDatabase } from './testing/test-database';
import { transactionKeepingFailure } from './transaction-keeping-failure';
import { withSessionAdvisoryLock } from './with-session-advisory-lock';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

/**
 * Listeners that the work put on the connection handed to it and did not remove
 * are removed when the work ends: the connection goes back to the pool and to the next
 * owner, and a closure of a past work must not receive its events (and must not
 * pile up to MaxListenersExceededWarning). The listeners of the package and the pool
 * are not touched.
 */
describeDb('work listeners are removed when the work ends [requires PG_TEST_URL]', () => {
  let database: { url: string; drop(): Promise<void> };

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string, []);
  });
  afterAll(async () => {
    await database?.drop();
  });

  const EVENTS = ['notice', 'error', 'end', 'notification'] as const;
  const counts = (client: PoolClient): number[] => EVENTS.map((event) => client.listenerCount(event));
  /** The work puts one listener on each event, by different methods, and does not remove them. */
  const leave = (client: PoolClient, heard: string[]): void => {
    client.on('notice', () => heard.push('notice'));
    client.addListener('error', () => heard.push('error'));
    client.once('end', () => heard.push('end'));
    client.prependListener('notification', () => heard.push('notification'));
  };

  const withPool = async (
    run: (pool: Pool, connection: () => PoolClient) => Promise<void>,
  ): Promise<void> => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    let connection: PoolClient | undefined;
    pool.on('connect', (client: PoolClient) => {
      connection = client;
    });
    try {
      await run(pool, () => connection as PoolClient);
    } finally {
      await pool.end();
    }
  };

  it.each([
    ['returned', false],
    ['threw', true],
  ])(
    'transactionKeepingFailure: the work %s: its listeners are removed, the package listeners are in place',
    async (_label, fails) => {
      await withPool(async (pool, connection) => {
        await transactionKeepingFailure(drizzle({ client: pool }), async () => undefined);
        const baseline = counts(connection());
        const heard: string[] = [];
        await transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
          leave(client, heard);
          expect(counts(connection())).toEqual(baseline.map((count) => count + 1));
          if (fails) {
            throw new Error('work failure');
          }
        }).catch(() => undefined);
        expect(pool.totalCount).toBe(1);
        expect(counts(connection())).toEqual(baseline);
        connection().emit('notice', { message: 'foreign' });
        expect(heard).toEqual([]);
      });
    },
  );

  it('savepoint: the listeners of the nested work are removed at its end, those of the outer one at the end of the outer one', async () => {
    await withPool(async (pool, connection) => {
      await transactionKeepingFailure(drizzle({ client: pool }), async () => undefined);
      const baseline = counts(connection());
      const heard: string[] = [];
      const db = drizzle({ client: pool });
      await transactionKeepingFailure(db, async (_tx, outer) => {
        outer.on('notice', () => heard.push('outer'));
        await transactionKeepingFailure(
          db,
          async (_inner, client) => {
            leave(client, heard);
          },
          { nested: NESTED_TRANSACTION.savepoint },
        );
        // The nested one ended: its listeners are removed, the outer one's own listener remains.
        expect(counts(connection())).toEqual(
          baseline.map((count, index) => (index === 0 ? count + 1 : count)),
        );
      });
      expect(counts(connection())).toEqual(baseline);
    });
  });

  it('withSessionAdvisoryLock: the work listeners are removed, the connection is in the pool', async () => {
    await withPool(async (pool, connection) => {
      await withSessionAdvisoryLock(pool, 'work-listeners', async () => undefined, { timeoutMs: 1_000 });
      const baseline = counts(connection());
      const heard: string[] = [];
      await withSessionAdvisoryLock(
        pool,
        'work-listeners',
        async (client) => {
          leave(client, heard);
        },
        { timeoutMs: 1_000 },
      );
      expect(pool.totalCount).toBe(1);
      expect(counts(connection())).toEqual(baseline);
      connection().emit('notice', { message: 'foreign' });
      expect(heard).toEqual([]);
    });
  });
});
