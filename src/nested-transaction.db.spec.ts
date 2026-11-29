import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { CLIENT_MISUSE } from './constants/client-misuse.constant';
import { NESTED_TRANSACTION } from './constants/nested-transaction.constant';
import { errorChain } from './error-chain';
import { NestedTransactionError } from './nested-transaction.error';
import { createTestDatabase } from './testing/test-database';
import { withinSeconds } from './testing/within-seconds';
import { TransactionClientMisuseError } from './transaction-client-misuse.error';
import { transactionKeepingFailure } from './transaction-keeping-failure';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

/**
 * A nested call inside the work: the outer one holds a connection, the inner one would wait
 * for a second. With a pool of max=1 this hangs forever (`connectionTimeoutMillis`
 * defaults to 0), so every call runs under a ceiling: a hang is a red test
 * with a text, not a jest timeout.
 */
describeDb('a nested transactionKeepingFailure call [requires PG_TEST_URL]', () => {
  let database: { url: string; drop(): Promise<void> };
  let pool: Pool;

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string, ['CREATE TABLE nt (name text PRIMARY KEY)']);
    pool = new Pool({ connectionString: database.url, max: 1 });
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  const names = async (like: string): Promise<string[]> =>
    (
      await pool.query<{ name: string }>('SELECT name FROM nt WHERE name LIKE $1 ORDER BY name', [like])
    ).rows.map((row) => row.name);

  it('by default: refused with NestedTransactionError, not a pool deadlock; the outer one is rolled back', async () => {
    const db = drizzle({ client: pool });
    const outcome = transactionKeepingFailure(db, async (tx) => {
      await tx.execute(sql`INSERT INTO nt VALUES ('refuse.outer')`);
      await transactionKeepingFailure(db, async (inner) => {
        await inner.execute(sql`INSERT INTO nt VALUES ('refuse.inner')`);
      });
    });
    await expect(withinSeconds(5, outcome)).rejects.toBeInstanceOf(NestedTransactionError);
    expect(await names('refuse.%')).toEqual([]);
    expect(pool.totalCount - pool.idleCount).toBe(0);
  });

  it('nested through another drizzle database over the same pool: also refused', async () => {
    const outcome = transactionKeepingFailure(drizzle({ client: pool }), async () =>
      transactionKeepingFailure(drizzle({ client: pool }), async () => 'inside'),
    );
    await expect(withinSeconds(5, outcome)).rejects.toBeInstanceOf(NestedTransactionError);
  });

  it('savepoint: a failure of the nested one rolls back only it, the outer one commits', async () => {
    const db = drizzle({ client: pool });
    await withinSeconds(
      5,
      transactionKeepingFailure(db, async (tx) => {
        await tx.execute(sql`INSERT INTO nt VALUES ('sp.outer')`);
        await transactionKeepingFailure(
          db,
          async (inner) => {
            await inner.execute(sql`INSERT INTO nt VALUES ('sp.inner')`);
            throw new Error('nested failure');
          },
          { nested: NESTED_TRANSACTION.savepoint },
        ).catch(() => undefined);
        await transactionKeepingFailure(
          db,
          async (inner, client) => {
            await inner.execute(sql`INSERT INTO nt VALUES ('sp.kept')`);
            // The connection of the nested one is the same as the outer one's: the same backend.
            const own = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            const outer = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
            expect(own.rows[0]?.pid).toBe(outer.rows[0]?.pid);
          },
          { nested: NESTED_TRANSACTION.savepoint },
        );
      }),
    );
    expect(await names('sp.%')).toEqual(['sp.kept', 'sp.outer']);
  });

  it.each([
    ['the raw client', 'raw'],
    ['inner.execute (the drizzle session of the nested one)', 'drizzle'],
  ])(
    'savepoint: a query of a rolled-back nested transaction that outlived it (a timer), through %s: refused, not a write into the outer one',
    async (_name, path) => {
      const db = drizzle({ client: pool });
      const tag = `spl.${path}`;
      let late: Promise<unknown> | undefined;
      await withinSeconds(
        5,
        transactionKeepingFailure(db, async (tx) => {
          await tx.execute(sql`INSERT INTO nt VALUES (${`${tag}.outer`})`);
          await transactionKeepingFailure(
            db,
            async (inner, client) => {
              late = new Promise((resolve) => setTimeout(resolve, 100)).then<unknown>(() =>
                path === 'raw'
                  ? client.query('INSERT INTO nt VALUES ($1)', [`${tag}.late`])
                  : inner.execute(sql`INSERT INTO nt VALUES (${`${tag}.late`})`),
              );
              throw new Error('nested failure');
            },
            { nested: NESTED_TRANSACTION.savepoint },
          ).catch(() => undefined);
          // The outer one is still running when the timer of the nested one fires.
          await new Promise((resolve) => setTimeout(resolve, 300));
        }),
      );
      const failure = await (late as Promise<unknown>).catch((error: unknown) => error);
      const misuse = errorChain(failure).find((link) => link instanceof TransactionClientMisuseError);
      expect((misuse as TransactionClientMisuseError | undefined)?.misuse).toBe(CLIENT_MISUSE.afterEnd);
      expect(await names(`${tag}.%`)).toEqual([`${tag}.outer`]);
    },
  );

  it('savepoint: nested in nested: their own savepoints, a rollback of the inner one does not touch the middle one', async () => {
    const db = drizzle({ client: pool });
    const nested = { nested: NESTED_TRANSACTION.savepoint } as const;
    await withinSeconds(
      5,
      transactionKeepingFailure(db, async (tx) => {
        await tx.execute(sql`INSERT INTO nt VALUES ('spd.outer')`);
        await transactionKeepingFailure(
          db,
          async (middle) => {
            await middle.execute(sql`INSERT INTO nt VALUES ('spd.middle')`);
            await transactionKeepingFailure(
              db,
              async (inner) => {
                await inner.execute(sql`INSERT INTO nt VALUES ('spd.inner')`);
                throw new Error('inner failure');
              },
              nested,
            ).catch(() => undefined);
            await middle.transaction(async (native) => {
              await native.execute(sql`INSERT INTO nt VALUES ('spd.native')`);
            });
          },
          nested,
        );
      }),
    );
    expect(await names('spd.%')).toEqual(['spd.middle', 'spd.native', 'spd.outer']);
  });

  it('savepoint: a failure of the outer one after the nested one rolls back everything', async () => {
    const db = drizzle({ client: pool });
    const outcome = transactionKeepingFailure(db, async () => {
      await transactionKeepingFailure(
        db,
        async (inner) => {
          await inner.execute(sql`INSERT INTO nt VALUES ('spall.inner')`);
        },
        { nested: NESTED_TRANSACTION.savepoint },
      );
      throw new Error('outer failure');
    });
    await expect(withinSeconds(5, outcome)).rejects.toThrow('outer failure');
    expect(await names('spall.%')).toEqual([]);
  });

  it('savepoint with transaction-level options: refused, they belong to the outer one', async () => {
    const db = drizzle({ client: pool });
    const outcome = transactionKeepingFailure(db, async () =>
      transactionKeepingFailure(db, async () => 'inside', {
        nested: NESTED_TRANSACTION.savepoint,
        lockTimeoutMs: 100,
        retry: { attempts: 2 },
      }),
    );
    await expect(withinSeconds(5, outcome)).rejects.toThrow('lockTimeoutMs, retry');
  });

  it('a call that outlived the work (a timer) is no longer nested: its own transaction', async () => {
    const db = drizzle({ client: pool });
    let later: Promise<string> | undefined;
    await withinSeconds(
      5,
      transactionKeepingFailure(db, async () => {
        later = new Promise<string>((resolve, reject) => {
          setTimeout(() => {
            transactionKeepingFailure(db, async (tx) => {
              await tx.execute(sql`INSERT INTO nt VALUES ('late.own')`);
              return 'own';
            }).then(resolve, reject);
          }, 50);
        });
      }),
    );
    await expect(withinSeconds(5, later as Promise<string>)).resolves.toBe('own');
    expect(await names('late.%')).toEqual(['late.own']);
  });

  it('another pool inside the work is not nested: an independent transaction goes through', async () => {
    const other = new Pool({ connectionString: database.url, max: 1 });
    try {
      await withinSeconds(
        5,
        transactionKeepingFailure(drizzle({ client: pool }), async () => {
          await transactionKeepingFailure(drizzle({ client: other }), async (tx) => {
            await tx.execute(sql`INSERT INTO nt VALUES ('other.pool')`);
          });
        }),
      );
      expect(await names('other.%')).toEqual(['other.pool']);
    } finally {
      await other.end();
    }
  });

  it('nested with an unknown value: refused before connecting', async () => {
    await expect(
      transactionKeepingFailure(drizzle({ client: pool }), async () => 'x', { nested: 'later' as never }),
    ).rejects.toThrow('nested — refuse | savepoint');
  });
});
