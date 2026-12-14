import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool, type PoolClient } from 'pg';

import { CommitOutcomeUnknownError } from './commit-outcome-unknown.error';
import { CommitRolledBackError } from './commit-rolled-back.error';
import { CLIENT_MISUSE } from './constants/client-misuse.constant';
import { ISOLATION_LEVEL } from './constants/isolation-level.constant';
import { POSTGRES_LIMIT } from './constants/postgres-limit.constant';
import { RETRY_REASON } from './constants/retry-reason.constant';
import { RETRYABLE_SQLSTATE } from './constants/retryable-sqlstate.constant';
import { ManualTransactionControlError } from './manual-transaction-control.error';
import { dropDatabase } from './testing/drop-database';
import { TransactionClientMisuseError } from './transaction-client-misuse.error';
import { transactionKeepingFailure } from './transaction-keeping-failure';
import { TransactionRetryAbortedError } from './transaction-retry-aborted.error';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

/** A separate database of the suite: created from the superuser address PG_TEST_URL. */
const createDatabase = async (): Promise<{ url: string; drop(): Promise<void> }> => {
  const name = `t_${randomUUID().replaceAll('-', '')}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(adminUrl as string);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    drop: async () => {
      const cleanup = new Client({ connectionString: adminUrl });
      await cleanup.connect();
      await dropDatabase(cleanup, name);
      await cleanup.end();
    },
  };
};

/**
 * On a real Postgres. The address is PG_TEST_URL (`pnpm test`
 * starts postgres:17 in docker); without an address the suite is skipped, and
 * jest-assert-no-skipped fails the run. Failures of
 * BEGIN/COMMIT/ROLLBACK are injected by replacing `query` on the pool client; a pool of
 * `max=1` makes a connection leak visible: the next call would hang.
 */
describeDb('transactionKeepingFailure [requires PG_TEST_URL]', () => {
  let database: { url: string; drop(): Promise<void> };

  beforeAll(async () => {
    database = await createDatabase();
    const client = new Client({ connectionString: database.url });
    await client.connect();
    try {
      await client.query('CREATE TABLE tkf (name text PRIMARY KEY)');
    } finally {
      await client.end();
    }
  });
  afterAll(async () => {
    await database?.drop();
  });

  type Command = 'begin' | 'commit' | 'rollback';

  const poolFailing = (failures: Partial<Record<Command, Error>>, seen: string[] = []): Pool => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    pool.on('connect', (client: PoolClient) => {
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      // biome-ignore lint/suspicious/noExplicitAny: replacing an overloaded driver method
      (client as any).query = (...args: unknown[]): unknown => {
        const first = args[0] as string | { text?: string; callback?: (error: Error) => void } | undefined;
        const text = (typeof first === 'string' ? first : (first?.text ?? '')).trim().toLowerCase();
        seen.push(text);
        // By the first statement: after a COMMIT failure ROLLBACK goes in one message with a SELECT.
        const failure = failures[(text.split(';')[0] ?? '').trim() as Command];
        if (failure !== undefined && typeof first === 'object' && typeof first.callback === 'function') {
          // A query object (multi-statement, `trackedQuery`) reports through its callback.
          const callback = first.callback;
          setImmediate(() => callback(failure));
          return undefined;
        }
        return failure ? Promise.reject(failure) : original(...args);
      };
    });
    return pool;
  };
  const checkedOut = (pool: Pool): number => pool.totalCount - pool.idleCount;
  const withinSeconds = async <T>(seconds: number, work: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`did not finish within ${seconds} s`)), seconds * 1000);
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
  const release = async (pool: Pool): Promise<void> => {
    await withinSeconds(5, pool.end()).catch(() => undefined);
  };
  const names = async (pool: Pool, like: string): Promise<string[]> =>
    (
      await pool.query<{ name: string }>('SELECT name FROM tkf WHERE name LIKE $1 ORDER BY name', [like])
    ).rows.map((row) => row.name);

  it('success: the changes are committed, the connection went back to the pool', async () => {
    const pool = poolFailing({});
    try {
      await transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
        await tx.execute(sql`INSERT INTO tkf VALUES ('commit.ok')`);
      });
      expect(await names(pool, 'commit.%')).toEqual(['commit.ok']);
      expect(checkedOut(pool)).toBe(0);
    } finally {
      await release(pool);
    }
  });

  it('a work failure: that same failure goes out, the changes are rolled back, the connection went back to the pool', async () => {
    const pool = poolFailing({});
    const failure = new Error('failure inside the transaction');
    try {
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
          await tx.execute(sql`INSERT INTO tkf VALUES ('rollback.x')`);
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(await names(pool, 'rollback.%')).toEqual([]);
      expect(checkedOut(pool)).toBe(0);
    } finally {
      await release(pool);
    }
  });

  it('a BEGIN failure: it goes out, the connection does NOT leak: the next call with max=1 does not hang', async () => {
    const beginFailure = Object.assign(new Error('BEGIN failed'), { code: '08006' });
    const seen: string[] = [];
    const pool = poolFailing({ begin: beginFailure }, seen);
    try {
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), async () => 'not reached'),
      ).rejects.toBe(beginFailure);
      expect(checkedOut(pool)).toBe(0);
      // The transaction did not start: there is nothing to send ROLLBACK into, the connection is destroyed.
      expect(seen.filter((text) => text === 'rollback')).toEqual([]);
      expect(pool.idleCount).toBe(0);
      await expect(
        withinSeconds(
          5,
          transactionKeepingFailure(drizzle({ client: pool }), async () => 'not reached'),
        ),
      ).rejects.toBe(beginFailure);
    } finally {
      await release(pool);
    }
  });

  it('a COMMIT failure without a server answer with a ROLLBACK failure: the outcome is unknown, the cause in cause, connection destroyed', async () => {
    const commitFailure = Object.assign(new Error('terminating connection due to administrator command'), {
      code: '57P01',
    });
    const pool = poolFailing({
      commit: commitFailure,
      rollback: new Error('not queryable'),
    });
    try {
      // There is no server answer to COMMIT, and the rollback did not confirm an open
      // transaction: COMMIT may have been executed, so "failed" would be a lie.
      const outcome = await transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
        await tx.execute(sql`select 1`);
      }).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(CommitOutcomeUnknownError);
      expect((outcome as Error).cause).toBe(commitFailure);
      expect(checkedOut(pool)).toBe(0);
      // A connection whose rollback failed does not go back to idle.
      expect(pool.idleCount).toBe(0);
    } finally {
      await release(pool);
    }
  });

  it('a COMMIT failure after which ROLLBACK succeeded: the COMMIT failure goes out, the connection is returned healthy', async () => {
    // COMMIT did not reach the server (a failure before sending), the rollback confirmed that
    // the transaction was open: the outcome is known, the connection is alive: there is no reason
    // to destroy it, and the pool must not lose connections on every such failure.
    const commitFailure = new Error('COMMIT not sent');
    const pool = poolFailing({ commit: commitFailure });
    let firstClient: PoolClient | undefined;
    pool.on('acquire', (client: PoolClient) => {
      firstClient ??= client;
    });
    try {
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
          await tx.execute(sql`INSERT INTO tkf VALUES ('commitfail.x')`);
        }),
      ).rejects.toBe(commitFailure);
      expect(pool.totalCount).toBe(1);
      expect(pool.idleCount).toBe(1);
      expect(await names(pool, 'commitfail.%')).toEqual([]);
      // The same connection, not a new one.
      const again = await pool.connect();
      try {
        expect(again).toBe(firstClient);
      } finally {
        again.release();
      }
    } finally {
      await release(pool);
    }
  });

  it('notice and error listeners do not pile up on a pool connection', async () => {
    const pool = poolFailing({});
    let connection: PoolClient | undefined;
    pool.on('connect', (client: PoolClient) => {
      connection = client;
    });
    try {
      await transactionKeepingFailure(drizzle({ client: pool }), async () => undefined);
      const notices = connection?.listenerCount('notice');
      const errors = connection?.listenerCount('error');
      for (let index = 0; index < 5; index += 1) {
        await transactionKeepingFailure(drizzle({ client: pool }), async () => undefined);
        await transactionKeepingFailure(drizzle({ client: pool }), async () => {
          throw new Error('rollback');
        }).catch(() => undefined);
      }
      expect(pool.totalCount).toBe(1);
      expect(connection?.listenerCount('notice')).toBe(notices);
      expect(connection?.listenerCount('error')).toBe(errors);
    } finally {
      await release(pool);
    }
  });

  it('a work failure with a ROLLBACK failure: the work failure goes out, connection destroyed', async () => {
    const workFailure = new Error('failure inside the transaction');
    const pool = poolFailing({ rollback: new Error('rollback failed') });
    try {
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), async () => {
          throw workFailure;
        }),
      ).rejects.toBe(workFailure);
      expect(checkedOut(pool)).toBe(0);
      expect(pool.idleCount).toBe(0);
    } finally {
      await release(pool);
    }
  });

  /**
   * The work gets a Drizzle transaction, not a client over the connection: on a client
   * a nested `tx.transaction(...)` would run BEGIN/COMMIT right inside the outer
   * transaction and commit it prematurely.
   */
  it('a nested transaction is a savepoint: a failure of the outer work after it rolls back everything', async () => {
    const pool = poolFailing({});
    const failure = new Error('failure after the nested one');
    try {
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
          await tx.execute(sql`INSERT INTO tkf VALUES ('nested-outer.before')`);
          await tx.transaction(async (nested) => {
            await nested.execute(sql`INSERT INTO tkf VALUES ('nested-outer.inner')`);
          });
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(await names(pool, 'nested-outer.%')).toEqual([]);
      expect(checkedOut(pool)).toBe(0);
    } finally {
      await release(pool);
    }
  });

  it('a failure INSIDE the nested one, caught by the work, rolls back only it', async () => {
    const pool = poolFailing({});
    try {
      await transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
        await tx.execute(sql`INSERT INTO tkf VALUES ('nested-inner.before')`);
        await tx
          .transaction(async (nested) => {
            await nested.execute(sql`INSERT INTO tkf VALUES ('nested-inner.lost')`);
            throw new Error('failure in the nested one');
          })
          .catch(() => undefined);
        await tx.execute(sql`INSERT INTO tkf VALUES ('nested-inner.after')`);
      });
      expect(await names(pool, 'nested-inner.%')).toEqual(['nested-inner.after', 'nested-inner.before']);
      expect(checkedOut(pool)).toBe(0);
    } finally {
      await release(pool);
    }
  });

  /**
   * Raw SQL through the work connection goes into THE SAME transaction: it is rolled back
   * together with it and committed together with it.
   */
  it('the work connection is the same transaction: raw SQL is rolled back on a failure and committed on a success', async () => {
    const pool = poolFailing({});
    const failure = new Error('failure after raw SQL');
    try {
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), async (tx, client) => {
          await client.query('INSERT INTO tkf VALUES ($1)', ['raw.rolled-back']);
          await tx.execute(sql`INSERT INTO tkf VALUES ('raw.rolled-back-drizzle')`);
          throw failure;
        }),
      ).rejects.toBe(failure);
      await transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
        await client.query('INSERT INTO tkf VALUES ($1)', ['raw.committed']);
      });

      expect(await names(pool, 'raw.%')).toEqual(['raw.committed']);
      expect(checkedOut(pool)).toBe(0);
    } finally {
      await release(pool);
    }
  });

  it('a database not over a pool: refused with a cause before any database access', async () => {
    const client = new Client({ connectionString: database.url });
    await client.connect();
    try {
      await expect(
        transactionKeepingFailure(drizzle({ client: client }), async () => 'not reached'),
      ).rejects.toThrow('the database must be over a pg pool');
    } finally {
      await client.end();
    }
  });

  it('the work swallowed a query failure: COMMIT answered ROLLBACK: a refusal goes out, not a success', async () => {
    const seen: string[] = [];
    const pool = poolFailing({}, seen);
    try {
      const outcome = await transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
        await tx.execute(sql`INSERT INTO tkf VALUES ('swallowed.before')`);
        await tx.execute(sql`select ${'not-a-uuid'}::uuid`).catch(() => undefined);
        return 'the work returned success';
      }).then(
        (resolved) => ({ resolved }),
        (rejected: unknown) => ({ rejected: (rejected as Error).message }),
      );

      expect(outcome).toEqual({
        rejected: new CommitRolledBackError().message,
      });
      // The transaction has already ended: a ROLLBACK after it is only a warning.
      expect(seen.filter((text) => text === 'rollback')).toEqual([]);
      expect(pool.idleCount).toBe(1);
      expect(await names(pool, 'swallowed.%')).toEqual([]);
      expect(checkedOut(pool)).toBe(0);
    } finally {
      await release(pool);
    }
  });

  it('COMMIT answered ROLLBACK: the cause is the query that aborted the transaction, not a savepoint failure before it nor the 25P02 after it', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    try {
      const outcome = await transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
        // Rolled back with its savepoint: the transaction goes on.
        await tx.transaction(async (sp) => sp.execute(sql`SELECT 1 / 0`)).catch(() => undefined);
        await tx.execute(sql`INSERT INTO tkf VALUES ('cause.before')`);
        await tx.execute(sql`select ${'not-a-uuid'}::uuid`).catch(() => undefined);
        // After the abort every query gets 25P02.
        await tx.execute(sql`SELECT 1`).catch(() => undefined);
        return 'the work returned success';
      }).catch((error: unknown) => error);

      expect(outcome).toBeInstanceOf(CommitRolledBackError);
      const cause = (outcome as Error).cause as { code?: string; message?: string } | undefined;
      expect([cause?.code, cause?.message]).toEqual([
        '22P02',
        'invalid input syntax for type uuid: "not-a-uuid"',
      ]);
      expect(await names(pool, 'cause.%')).toEqual([]);
    } finally {
      await release(pool);
    }
  });

  it('COMMIT answered ROLLBACK after a failure on the raw connection (the second argument): that failure is the cause', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    try {
      const outcome = await transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
        await client.query('SELECT 1 / 0').catch(() => undefined);
        return 'the work returned success';
      }).catch((error: unknown) => error);

      expect(outcome).toBeInstanceOf(CommitRolledBackError);
      expect(((outcome as Error).cause as { code?: string } | undefined)?.code).toBe('22012');
    } finally {
      await release(pool);
    }
  });

  it('wrapFailure gets the stage and the original failure, for the project QueryFailedError shape', async () => {
    const beginFailure = new Error('BEGIN failed');
    const pool = poolFailing({ begin: beginFailure });
    const wrapped: Array<[string, unknown]> = [];
    try {
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), async () => 'not reached', {
          wrapFailure: (stage, error) => {
            wrapped.push([stage, error]);
            return new Error(`[${stage}] ${(error as Error).message}`);
          },
        }),
      ).rejects.toThrow('[BEGIN] BEGIN failed');
      expect(wrapped).toEqual([['BEGIN', beginFailure]]);
    } finally {
      await release(pool);
    }
  });

  const setting = async (client: PoolClient, name: string): Promise<string> =>
    (await client.query<{ value: string }>('SELECT current_setting($1) AS value', [name])).rows[0]?.value ??
    '';

  it('the isolation level and the read-only mode reach the transaction', async () => {
    const pool = poolFailing({});
    try {
      const inside = await transactionKeepingFailure(
        drizzle({ client: pool }),
        async (_tx, client) => [
          await setting(client, 'transaction_isolation'),
          await setting(client, 'transaction_read_only'),
          await setting(client, 'transaction_deferrable'),
        ],
        { isolationLevel: ISOLATION_LEVEL.serializable, readOnly: true, deferrable: true },
      );
      expect(inside).toEqual(['serializable', 'on', 'on']);
      await expect(
        transactionKeepingFailure(
          drizzle({ client: pool }),
          async (tx) => {
            await tx.execute(sql`INSERT INTO tkf VALUES ('readonly.x')`);
          },
          { readOnly: true },
        ),
      ).rejects.toMatchObject({ cause: { code: '25006' } });
      // By default, as before: the server level, writes allowed.
      const byDefault = await transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => [
        await setting(client, 'transaction_isolation'),
        await setting(client, 'transaction_read_only'),
      ]);
      expect(byDefault).toEqual(['read committed', 'off']);
    } finally {
      await release(pool);
    }
  });

  it('timeouts act only inside the transaction and do not stay on the pool connection; all in one query', async () => {
    const seen: string[] = [];
    const pool = poolFailing({}, seen);
    try {
      const inside = await transactionKeepingFailure(
        drizzle({ client: pool }),
        async (_tx, client) => [
          await setting(client, 'lock_timeout'),
          await setting(client, 'statement_timeout'),
          await setting(client, 'idle_in_transaction_session_timeout'),
        ],
        { lockTimeoutMs: 150, statementTimeoutMs: 2000, idleInTransactionTimeoutMs: 3000 },
      );
      expect(inside).toEqual(['150ms', '2s', '3s']);
      // The cost of the timeouts is one database round trip, not one per setting.
      expect(seen.filter((text) => text.includes('set_config'))).toHaveLength(1);
      // max=1: the same connection. A SET without LOCAL would go to the next caller.
      const after = await transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => [
        await setting(client, 'lock_timeout'),
        await setting(client, 'statement_timeout'),
        await setting(client, 'idle_in_transaction_session_timeout'),
      ]);
      expect(after).toEqual(['0', '0', '0']);
      await expect(
        transactionKeepingFailure(
          drizzle({ client: pool }),
          async (_tx, client) => {
            await client.query('SELECT pg_sleep(2)');
          },
          { statementTimeoutMs: 100 },
        ),
      ).rejects.toMatchObject({ code: '57014' });
    } finally {
      await release(pool);
    }
  });

  it.each([0, -1, 1.5, Number.NaN])('timeout %p: refused before any database access', async (value) => {
    const seen: string[] = [];
    const pool = poolFailing({}, seen);
    try {
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), async () => 'not reached', {
          lockTimeoutMs: value,
        }),
      ).rejects.toThrow('lockTimeoutMs');
      expect(seen).toEqual([]);
    } finally {
      await release(pool);
    }
  });

  it.each([
    ['lockTimeoutMs', POSTGRES_LIMIT.MAX_TIMEOUT_MS + 1],
    ['statementTimeoutMs', POSTGRES_LIMIT.MAX_TIMEOUT_MS + 1],
    ['idleInTransactionTimeoutMs', Number.MAX_SAFE_INTEGER],
  ] as const)(
    '%s=%p above the Postgres int4: refused before connecting, not 22023 after BEGIN',
    async (name, value) => {
      const seen: string[] = [];
      const pool = poolFailing({}, seen);
      try {
        await expect(
          transactionKeepingFailure(drizzle({ client: pool }), async () => 'not reached', { [name]: value }),
        ).rejects.toThrow(`${name} must be no more than ${POSTGRES_LIMIT.MAX_TIMEOUT_MS}`);
        expect(seen).toEqual([]);
      } finally {
        await release(pool);
      }
    },
  );

  it('a timeout exactly at the int4 limit is accepted by the server', async () => {
    const pool = poolFailing({});
    try {
      const inside = await transactionKeepingFailure(
        drizzle({ client: pool }),
        async (_tx, client) => setting(client, 'lock_timeout'),
        { lockTimeoutMs: POSTGRES_LIMIT.MAX_TIMEOUT_MS },
      );
      expect(inside).toBe(`${POSTGRES_LIMIT.MAX_TIMEOUT_MS}ms`);
    } finally {
      await release(pool);
    }
  });

  const failSerialization = (client: PoolClient): Promise<unknown> =>
    client.query(
      `DO $$ BEGIN RAISE EXCEPTION 'serialization conflict' USING ERRCODE = '${RETRYABLE_SQLSTATE.serializationFailure}'; END $$`,
    );

  it('a retry on 40001 only if the caller enabled it', async () => {
    const pool = poolFailing({});
    try {
      let attempts = 0;
      const work = async (_tx: unknown, client: PoolClient): Promise<string> => {
        attempts += 1;
        await client.query('INSERT INTO tkf VALUES ($1)', [`retry.${attempts}`]);
        if (attempts === 1) {
          await failSerialization(client);
        }
        return 'ok';
      };
      await expect(transactionKeepingFailure(drizzle({ client: pool }), work)).rejects.toMatchObject({
        code: '40001',
      });
      expect(attempts).toBe(1);

      attempts = 0;
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), work, { retry: { attempts: 3, backoffMs: 5 } }),
      ).resolves.toBe('ok');
      expect(attempts).toBe(2);
      // The first attempt is rolled back entirely, only the second one is committed.
      expect(await names(pool, 'retry.%')).toEqual(['retry.2']);
      expect(checkedOut(pool)).toBe(0);
    } finally {
      await release(pool);
    }
  });

  it('a retry no longer than the given number of attempts and not on other errors', async () => {
    const pool = poolFailing({});
    try {
      let attempts = 0;
      await expect(
        transactionKeepingFailure(
          drizzle({ client: pool }),
          async (_tx, client) => {
            attempts += 1;
            await failSerialization(client);
          },
          { retry: { attempts: 3 } },
        ),
      ).rejects.toMatchObject({ code: '40001' });
      expect(attempts).toBe(3);

      attempts = 0;
      const unique = Object.assign(new Error('duplicate'), { code: '23505' });
      await expect(
        transactionKeepingFailure(
          drizzle({ client: pool }),
          async () => {
            attempts += 1;
            throw unique;
          },
          { retry: { attempts: 3 } },
        ),
      ).rejects.toBe(unique);
      expect(attempts).toBe(1);
    } finally {
      await release(pool);
    }
  });

  it('the retry sees 40001 under wrapFailure too, through the cause chain', async () => {
    const pool = poolFailing({});
    try {
      let attempts = 0;
      await expect(
        transactionKeepingFailure(
          drizzle({ client: pool }),
          async (_tx, client) => {
            attempts += 1;
            if (attempts === 1) {
              await failSerialization(client);
            }
            return 'ok';
          },
          {
            retry: { attempts: 2 },
            wrapFailure: (_stage, error) => new Error('wrapped', { cause: error }),
          },
        ),
      ).resolves.toBe('ok');
      expect(attempts).toBe(2);
    } finally {
      await release(pool);
    }
  });

  it.each(['COMMIT', 'ROLLBACK'])(
    'a manual %s inside the work: refused, not a silent success; no extra ROLLBACK is sent',
    async (command) => {
      const seen: string[] = [];
      const pool = poolFailing({}, seen);
      try {
        await expect(
          transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
            await client.query('INSERT INTO tkf VALUES ($1)', [`manual.${command}`]);
            await client.query(command);
            await client.query('INSERT INTO tkf VALUES ($1)', [`manual.${command}.after`]);
          }),
        ).rejects.toBeInstanceOf(ManualTransactionControlError);
        expect(seen.filter((text) => text === 'rollback')).toEqual(
          command === 'ROLLBACK' ? ['rollback'] : [],
        );
        expect(checkedOut(pool)).toBe(0);
      } finally {
        await release(pool);
      }
    },
  );

  it('a pool of another pg copy is accepted by shape, a client is not', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    try {
      // A pool from another pg copy in a monorepo: not an `instanceof` of our Pool.
      const foreign = {
        connect: () => pool.connect(),
        get totalCount() {
          return pool.totalCount;
        },
        get idleCount() {
          return pool.idleCount;
        },
      };
      expect(foreign instanceof Pool).toBe(false);
      await expect(
        transactionKeepingFailure({ $client: foreign } as never, async () => 'accepted'),
      ).resolves.toBe('accepted');
    } finally {
      await release(pool);
    }
  });

  /**
   * `client.release()` inside the work handed the connection to the pool in the middle of the
   * transaction: the next `pool.connect()` got it with an open transaction,
   * and the release in finally failed with "already released" instead of the work result.
   */
  it('client.release() inside the work: refused, the connection stays with the transaction', async () => {
    const pool = poolFailing({});
    try {
      const outcome = await transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
        await client.query('INSERT INTO tkf VALUES ($1)', ['release.inside']);
        const failure = (() => {
          try {
            client.release();
            return undefined;
          } catch (error) {
            return error;
          }
        })();
        // max=1: a connection gone to the pool would become free in the middle of the work.
        return { failure, idleDuringWork: pool.idleCount };
      });
      expect(outcome.failure).toBeInstanceOf(TransactionClientMisuseError);
      expect((outcome.failure as TransactionClientMisuseError).misuse).toBe(CLIENT_MISUSE.release);
      expect(outcome.idleDuringWork).toBe(0);
      expect(await names(pool, 'release.%')).toEqual(['release.inside']);
      expect(checkedOut(pool)).toBe(0);
      expect(pool.idleCount).toBe(1);
    } finally {
      await release(pool);
    }
  });

  it("a query through the work connection after the transaction ended: refused, not a write into someone else's", async () => {
    const pool = poolFailing({});
    try {
      let kept: PoolClient | undefined;
      await transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
        kept = client;
      });
      const failure = await Promise.resolve()
        .then(() => kept?.query('INSERT INTO tkf VALUES ($1)', ['after-end.x']))
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(TransactionClientMisuseError);
      expect((failure as TransactionClientMisuseError).misuse).toBe(CLIENT_MISUSE.afterEnd);
      expect(await names(pool, 'after-end.%')).toEqual([]);
    } finally {
      await release(pool);
    }
  });

  it('a jest spy on the work connection and the session works and sees the tx.* queries; after the end: refused', async () => {
    const pool = poolFailing({});
    try {
      const seen: string[] = [];
      let kept: PoolClient | undefined;
      await transactionKeepingFailure(drizzle({ client: pool }), async (tx, client) => {
        kept = client;
        const original = client.query.bind(client);
        const spy = jest.spyOn(client, 'query').mockImplementation(((config: unknown, values?: unknown) => {
          const text = typeof config === 'string' ? config : String((config as { text?: string }).text);
          seen.push(text);
          return original(config as string, values as unknown[]);
        }) as never);
        try {
          await tx.execute(sql`INSERT INTO tkf VALUES ('spy.tx')`);
          await client.query("INSERT INTO tkf VALUES ('spy.raw')");
        } finally {
          spy.mockRestore();
        }
      });
      expect(seen.some((text) => text.includes('spy.tx'))).toBe(true);
      expect(seen.some((text) => text.includes('spy.raw'))).toBe(true);
      expect(await names(pool, 'spy.%')).toEqual(['spy.raw', 'spy.tx']);
      const failure = await Promise.resolve()
        .then(() => kept?.query("INSERT INTO tkf VALUES ('spy.after')"))
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(TransactionClientMisuseError);
    } finally {
      await release(pool);
    }
  });

  it('a query through tx.* after the transaction ended: refused, not a write past it', async () => {
    const pool = poolFailing({});
    try {
      let kept: { execute(query: ReturnType<typeof sql>): Promise<unknown> } | undefined;
      await transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
        kept = tx;
      });
      const failure = await Promise.resolve()
        .then(() => kept?.execute(sql`INSERT INTO tkf VALUES ('after-end.tx')`))
        .catch((error: unknown) => error);
      // Called outside the package's functions, nothing unwraps it: drizzle's DrizzleQueryError, the package's
      // error in cause.
      const misuse = (failure as { cause?: unknown }).cause;
      expect(misuse).toBeInstanceOf(TransactionClientMisuseError);
      expect((misuse as TransactionClientMisuseError).misuse).toBe(CLIENT_MISUSE.afterEnd);
      expect(await names(pool, 'after-end.%')).toEqual([]);
    } finally {
      await release(pool);
    }
  });

  it('a query sent by the work without await, after it returned: refused, not an autocommit after COMMIT', async () => {
    const pool = poolFailing({});
    try {
      let late: Promise<unknown> | undefined;
      await transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
        // The work "forgot" await: the query starts in the next macrotask, when
        // the work has already returned and COMMIT went into the connection queue.
        late = new Promise((resolve) => setImmediate(resolve)).then(() =>
          tx.execute(sql`INSERT INTO tkf VALUES ('late.tx')`),
        );
      });
      const failure = await late?.catch((error: unknown) => error);
      const misuse = (failure as { cause?: unknown }).cause;
      expect(misuse).toBeInstanceOf(TransactionClientMisuseError);
      expect((misuse as TransactionClientMisuseError).misuse).toBe(CLIENT_MISUSE.afterEnd);
      expect(await names(pool, 'late.%')).toEqual([]);
    } finally {
      await release(pool);
    }
  });

  it('an aborted signal: refused with the reason before connecting and BEGIN', async () => {
    const seen: string[] = [];
    const pool = poolFailing({}, seen);
    const controller = new AbortController();
    const reason = new Error('pod SIGTERM');
    controller.abort(reason);
    const work = jest.fn(async () => 'not reached');
    try {
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), work, { signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(work).not.toHaveBeenCalled();
      expect(seen).toEqual([]);
      expect(pool.totalCount).toBe(0);
    } finally {
      await release(pool);
    }
  });

  it('cancellation in the pause between retries: refused at once, a new attempt does not start', async () => {
    const pool = poolFailing({});
    const controller = new AbortController();
    const reason = new Error('request deadline');
    let attempts = 0;
    try {
      const pending = transactionKeepingFailure(
        drizzle({ client: pool }),
        async (_tx, client) => {
          attempts += 1;
          await failSerialization(client);
        },
        // The pause is up to 10 minutes: without interruption the refusal would come by the jest timeout.
        // The abort comes from `attemptFailed` (called right before the pause) one macrotask later, so it
        // lands inside the pause on any machine; a wall-clock timer could fire during the attempt instead.
        {
          retry: { attempts: 5, backoffMs: 600_000 },
          signal: controller.signal,
          observer: {
            attemptFailed: ({ willRetry }) => {
              if (willRetry) {
                setImmediate(() => controller.abort(reason));
              }
            },
          },
        },
      );
      // What goes out is both the cancellation reason and what was being retried (40001 in cause).
      const outcome = await withinSeconds(5, pending).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(TransactionRetryAbortedError);
      expect((outcome as TransactionRetryAbortedError).reason).toBe(reason);
      expect(((outcome as Error).cause as { code?: string } | undefined)?.code).toBe(
        RETRYABLE_SQLSTATE.serializationFailure,
      );
      expect(attempts).toBe(1);
      expect(checkedOut(pool)).toBe(0);
    } finally {
      await release(pool);
    }
  });

  it('cancellation while waiting for a pool connection: refused, the connection that arrived later went back to the pool', async () => {
    const pool = poolFailing({});
    const held = await pool.connect();
    const controller = new AbortController();
    const reason = new Error('shutdown');
    const work = jest.fn(async () => 'not reached');
    try {
      setTimeout(() => controller.abort(reason), 100);
      await expect(
        withinSeconds(
          5,
          transactionKeepingFailure(drizzle({ client: pool }), work, { signal: controller.signal }),
        ),
      ).rejects.toBe(reason);
      expect(work).not.toHaveBeenCalled();
      held.release();
      // The connection reaches the abandoned wait in the next tick and goes back.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(checkedOut(pool)).toBe(0);
      await expect(
        withinSeconds(
          5,
          transactionKeepingFailure(drizzle({ client: pool }), async () => 'pool alive'),
        ),
      ).resolves.toBe('pool alive');
    } finally {
      await release(pool);
    }
  });

  /**
   * The external audit of 14.11.2026 proposed refusing before BEGIN on DEFERRABLE outside
   * SERIALIZABLE READ ONLY. Postgres accepts such a BEGIN (and does not apply it),
   * and with role `default_transaction_*` the same BEGIN takes effect: a refusal by options
   * would reject a working configuration.
   */
  it('DEFERRABLE without SERIALIZABLE READ ONLY: BEGIN goes through, as in Postgres', async () => {
    const pool = poolFailing({});
    try {
      const inside = await transactionKeepingFailure(
        drizzle({ client: pool }),
        async (_tx, client) => [
          await setting(client, 'transaction_isolation'),
          await setting(client, 'transaction_deferrable'),
        ],
        { deferrable: true },
      );
      expect(inside).toEqual(['read committed', 'on']);
    } finally {
      await release(pool);
    }
  });

  /**
   * A pause `backoffMs × 2^n` above the Node timer limit (2^31 - 1 ms) does not wait but
   * fires after 1 ms: the retry became immediate. The pause is clamped by
   * the limit, so a cancellation in it catches ONE attempt.
   */
  it('a retry pause above the timer limit is clamped, not an immediate retry', async () => {
    const pool = poolFailing({});
    const controller = new AbortController();
    const reason = new Error('cancellation in a long pause');
    try {
      let attempts = 0;
      let timer: NodeJS.Timeout | undefined;
      // The 300 ms count from the start of the pause (`attemptFailed` comes right before it), not from the
      // start of the test: a slow first attempt must not take the abort into the attempt itself. An
      // unclamped pause (1 ms) would start the second attempt long before the abort.
      const outcome = await transactionKeepingFailure(
        drizzle({ client: pool }),
        async (_tx, client) => {
          attempts += 1;
          await failSerialization(client);
        },
        {
          retry: { attempts: 3, backoffMs: 1e15 },
          signal: controller.signal,
          observer: {
            attemptFailed: ({ willRetry }) => {
              if (willRetry && timer === undefined) {
                timer = setTimeout(() => controller.abort(reason), 300);
              }
            },
          },
        },
      ).catch((error: unknown) => error);
      clearTimeout(timer);
      expect(outcome).toBeInstanceOf(TransactionRetryAbortedError);
      expect((outcome as TransactionRetryAbortedError).reason).toBe(reason);
      expect(attempts).toBe(1);
    } finally {
      await release(pool);
    }
  });

  it('retry.on lock-timeout: 55P03 is retried when the holder released the row; by default it is not', async () => {
    const pool = poolFailing({});
    const holder = new Client({ connectionString: database.url });
    await holder.connect();
    try {
      await pool.query("INSERT INTO tkf VALUES ('lock.row') ON CONFLICT DO NOTHING");
      await holder.query('BEGIN');
      await holder.query("SELECT 1 FROM tkf WHERE name = 'lock.row' FOR UPDATE");
      const touch = (tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> }) =>
        tx.execute(sql`UPDATE tkf SET name = name WHERE name = 'lock.row'`);
      // By default 55P03 is not retried: refused on the first attempt.
      let plain = 0;
      const once = await transactionKeepingFailure(
        drizzle({ client: pool }),
        async (tx) => {
          plain += 1;
          await touch(tx);
        },
        { lockTimeoutMs: 100, retry: { attempts: 3, backoffMs: 0 } },
      ).catch((error: unknown) => error);
      expect(((once as Error).cause as { code?: string } | undefined)?.code).toBe('55P03');
      expect(plain).toBe(1);
      // With the lock-timeout reason: the holder releases after the first attempt.
      const events: Array<[number, boolean]> = [];
      let attempts = 0;
      await transactionKeepingFailure(
        drizzle({ client: pool }),
        async (tx) => {
          attempts += 1;
          if (attempts === 2) {
            await holder.query('COMMIT');
          }
          await touch(tx);
        },
        {
          lockTimeoutMs: 100,
          retry: { attempts: 3, backoffMs: 0, on: [RETRY_REASON.lockTimeout] },
          observer: { attemptFailed: ({ attempt, willRetry }) => events.push([attempt, willRetry]) },
        },
      );
      expect(attempts).toBe(2);
      expect(events).toEqual([[1, true]]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      await release(pool);
    }
  });

  it('retry.on connection-before-work: a break on BEGIN is retried, a server refusal on BEGIN is not', async () => {
    let beginFailures = 0;
    const dropped = new Error('Connection terminated unexpectedly');
    const pool = new Pool({ connectionString: database.url, max: 1 });
    pool.on('connect', (client: PoolClient) => {
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      // biome-ignore lint/suspicious/noExplicitAny: replacing an overloaded driver method
      (client as any).query = (...args: unknown[]): unknown => {
        if (args[0] === 'BEGIN' && beginFailures < 2) {
          beginFailures += 1;
          return Promise.reject(dropped);
        }
        return original(...args);
      };
    });
    try {
      let ran = 0;
      await transactionKeepingFailure(
        drizzle({ client: pool }),
        async () => {
          ran += 1;
        },
        { retry: { attempts: 3, backoffMs: 0, on: [RETRY_REASON.connectionBeforeWork] } },
      );
      expect([beginFailures, ran]).toEqual([2, 1]);
      // The server answered ERROR: this is not a break, no retry.
      const serverError = Object.assign(new Error('BEGIN error'), { severity: 'ERROR', code: '22023' });
      const pool2 = poolFailing({ begin: serverError });
      try {
        let tries = 0;
        await expect(
          transactionKeepingFailure(
            drizzle({ client: pool2 }),
            async () => {
              tries += 1;
            },
            {
              retry: { attempts: 3, backoffMs: 0, on: [RETRY_REASON.connectionBeforeWork] },
              observer: {
                attemptFailed: () => {
                  tries += 10;
                },
              },
            },
          ),
        ).rejects.toBe(serverError);
        expect(tries).toBe(10);
      } finally {
        await release(pool2);
      }
    } finally {
      await release(pool);
    }
  });

  it('retry.when: own classification on top of on; an empty on without when: refused before connecting', async () => {
    const pool = poolFailing({});
    try {
      let attempts = 0;
      const custom = new Error('a transient foreign key failure');
      const result = await transactionKeepingFailure(
        drizzle({ client: pool }),
        async () => {
          attempts += 1;
          if (attempts < 3) {
            throw custom;
          }
          return 'third';
        },
        { retry: { attempts: 3, backoffMs: 0, on: [], when: (error) => error === custom } },
      );
      expect([result, attempts]).toEqual(['third', 3]);
      const before = { total: pool.totalCount, idle: pool.idleCount };
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), async () => 'x', {
          retry: { attempts: 2, on: [] },
        }),
      ).rejects.toThrow('nothing to retry');
      await expect(
        transactionKeepingFailure(drizzle({ client: pool }), async () => 'x', {
          retry: { attempts: 2, on: ['typo' as never] },
        }),
      ).rejects.toThrow('unknown reasons typo');
      expect({ total: pool.totalCount, idle: pool.idleCount }).toEqual(before);
    } finally {
      await release(pool);
    }
  });

  it('observer: waiting for a connection on every attempt; an observer failure does not bring the transaction down', async () => {
    const pool = poolFailing({});
    try {
      const waits: number[] = [];
      let attempts = 0;
      const result = await transactionKeepingFailure(
        drizzle({ client: pool }),
        async (_tx, client) => {
          attempts += 1;
          if (attempts === 1) {
            await failSerialization(client);
          }
          return 'ok';
        },
        {
          retry: { attempts: 2, backoffMs: 0 },
          observer: {
            connectionAcquired: ({ waitMs }) => {
              waits.push(waitMs);
              throw new Error('broken observer');
            },
          },
        },
      );
      expect(result).toBe('ok');
      expect(waits).toHaveLength(2);
      expect(waits.every((wait) => Number.isFinite(wait) && wait >= 0)).toBe(true);
    } finally {
      await release(pool);
    }
  });
});
