import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool, type PoolClient } from 'pg';

import { CommitOutcomeUnknownError } from './commit-outcome-unknown.error';
import { RETRY_REASON } from './constants/retry-reason.constant';
import { startFreezingProxy } from './testing/freezing-proxy';
import { createTestDatabase } from './testing/test-database';
import { withinSeconds } from './testing/within-seconds';
import { TransactionClientMisuseError } from './transaction-client-misuse.error';
import { TransactionConnectionLostError } from './transaction-connection-lost.error';
import { transactionKeepingFailure } from './transaction-keeping-failure';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The server breaks the session while the connection is handed to a transaction: pg-pool removes
 * its 'error' handler on checkout, and an error without an active query is
 * `emit('error')` without a listener, that is, a process crash. Here the break is
 * real: an expired idle_in_transaction_session_timeout and pg_terminate_backend.
 */
describeDb('a transaction connection break [requires PG_TEST_URL]', () => {
  let database: { url: string; drop(): Promise<void> };

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string, [
      'CREATE TABLE cf (name text PRIMARY KEY)',
      'CREATE TABLE cf_deferred (id integer UNIQUE DEFERRABLE INITIALLY DEFERRED)',
      // COMMIT of a row here takes 1.5 s on the server: a deferred constraint trigger that sleeps.
      'CREATE TABLE cf_slow (name text PRIMARY KEY)',
      `CREATE FUNCTION cf_slow_commit() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_sleep(1.5); RETURN NULL; END $$`,
      `CREATE CONSTRAINT TRIGGER cf_slow_commit AFTER INSERT ON cf_slow
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cf_slow_commit()`,
    ]);
  });
  afterAll(async () => {
    await database?.drop();
  });

  const names = async (pool: Pool, like: string): Promise<string[]> =>
    (await pool.query<{ name: string }>('SELECT name FROM cf WHERE name LIKE $1', [like])).rows.map(
      (row) => row.name,
    );

  it.each([
    ['the database does not exist (3D000)', 'database', '3D000'],
    ['a role without the login right (class 28)', 'role', '28000'],
  ])(
    'connection-before-work: a connection failure that a retry will not fix (%s): one attempt',
    async (_name, kind, code) => {
      const url = new URL(database.url);
      const role = `cf_nologin_${process.pid}`;
      const admin = new Client({ connectionString: database.url });
      await admin.connect();
      try {
        if (kind === 'database') {
          url.pathname = '/cf_no_such_database';
        } else {
          await admin.query(`CREATE ROLE ${role} NOLOGIN`);
          url.username = role;
        }
        const pool = new Pool({ connectionString: url.toString(), max: 1 });
        const attempts: Array<[number, boolean, unknown]> = [];
        try {
          const failure = await withinSeconds(
            10,
            transactionKeepingFailure(drizzle({ client: pool }), async () => 'x', {
              retry: { attempts: 3, backoffMs: 0, on: [RETRY_REASON.connectionBeforeWork] },
              observer: {
                attemptFailed: ({ attempt, willRetry, error }) =>
                  attempts.push([attempt, willRetry, (error as { code?: unknown }).code]),
              },
            }),
          ).catch((error: unknown) => error);
          // A role without a password: under trust the server answers 28000, under a password 28P01 (the same class 28).
          const got = (failure as { code?: unknown }).code;
          expect(String(got).slice(0, code.length - 3)).toBe(code.slice(0, code.length - 3));
          expect(attempts).toEqual([[1, false, got]]);
        } finally {
          await pool.end();
        }
      } finally {
        if (kind === 'role') {
          await admin.query(`DROP ROLE IF EXISTS ${role}`);
        }
        await admin.end();
      }
    },
  );

  it.each([
    ["removeAllListeners('error')", (client: PoolClient) => client.removeAllListeners('error')],
    ['removeAllListeners()', (client: PoolClient) => client.removeAllListeners()],
    [
      "off('error') of every listener",
      (client: PoolClient) => {
        for (const listener of client.listeners('error')) {
          client.off('error', listener as (error: Error) => void);
        }
      },
    ],
    [
      "removeListener('error') of every listener",
      (client: PoolClient) => {
        for (const listener of client.listeners('error')) {
          client.removeListener('error', listener as (error: Error) => void);
        }
      },
    ],
  ])(
    'the work removes the connection listeners (%s): the package handler stays: a server break gives a refusal, not a process crash',
    async (_name, strip) => {
      const pool = new Pool({ connectionString: database.url, max: 1 });
      pool.on('error', () => undefined);
      const admin = new Client({ connectionString: database.url });
      await admin.connect();
      try {
        const counts: number[] = [];
        const failure = await withinSeconds(
          10,
          transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
            const own = (): void => undefined;
            client.on('error', own);
            counts.push(client.listenerCount('error'));
            strip(client);
            // Only the work's own listener is removed; the package handler is in place.
            counts.push(client.listenerCount('error'));
            if (counts[1] !== 1) {
              // The package handler is removed: a break now would crash the jest process; refused by the check below.
              return 'removed';
            }
            const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
            await admin.query('SELECT pg_terminate_backend($1)', [pid]);
            await pause(500);
            return 'ok';
          }),
        ).catch((error: unknown) => error);
        expect(counts).toEqual([2, 1]);
        expect(failure).toBeInstanceOf(TransactionConnectionLostError);
        expect(pool.totalCount).toBe(0);
      } finally {
        await admin.end();
        await pool.end();
      }
    },
  );

  it('a reference to client.query taken in the work in advance, after the transaction ended: refused, not a query past it', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    try {
      let late: Promise<unknown> | undefined;
      await withinSeconds(
        5,
        transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
          const query = client.query as (text: string) => Promise<unknown>;
          late = new Promise((resolve) => setTimeout(resolve, 100)).then(() =>
            query.call(client, "INSERT INTO cf VALUES ('late.ref')"),
          );
        }),
      );
      await expect(late).rejects.toBeInstanceOf(TransactionClientMisuseError);
      expect(await names(pool, 'late.%')).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it('the server aborted an idle transaction (idle_in_transaction timeout): refused, the process is alive, connection destroyed', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    const poolErrors: unknown[] = [];
    pool.on('error', (error) => poolErrors.push(error));
    const destroyed: Array<{ stage: string; code: unknown }> = [];
    try {
      const outcome = transactionKeepingFailure(
        drizzle({ client: pool }),
        async (tx) => {
          await tx.execute(sql`INSERT INTO cf VALUES ('idle.first')`);
          // Idle longer than the ceiling: the server sends FATAL 25P03 without an active query.
          await pause(1_500);
          await tx.execute(sql`INSERT INTO cf VALUES ('idle.second')`);
        },
        {
          idleInTransactionTimeoutMs: 300,
          observer: {
            connectionDestroyed: ({ stage, error }) =>
              destroyed.push({ stage, code: (error as { code?: unknown }).code }),
          },
        },
      );
      const failure = await withinSeconds(10, outcome).catch((error: unknown) => error);
      // What goes out is the break with the server's cause, not the "not queryable" of the next query.
      expect(failure).toBeInstanceOf(TransactionConnectionLostError);
      expect(((failure as Error).cause as { code?: string }).code).toBe('25P03');
      expect(pool.totalCount).toBe(0);
      expect(await names(pool, 'idle.%')).toEqual([]);
      expect(poolErrors).toEqual([]);
      // The observer sees the destruction with the server's cause: the "broken connections" metric.
      expect(destroyed).toEqual([{ stage: 'work', code: '25P03' }]);
    } finally {
      await pool.end();
    }
  });

  it('pg_terminate_backend in the middle of the work: refused, the process is alive, the next call gets a healthy connection', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    const poolErrors: unknown[] = [];
    pool.on('error', (error) => poolErrors.push(error));
    const admin = new Client({ connectionString: database.url });
    await admin.connect();
    try {
      const outcome = transactionKeepingFailure(drizzle({ client: pool }), async (tx, client) => {
        await tx.execute(sql`INSERT INTO cf VALUES ('term.first')`);
        const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        await admin.query('SELECT pg_terminate_backend($1)', [rows[0]?.pid]);
        // The break reaches the client while the work waits for someone else.
        await pause(500);
        await tx.execute(sql`INSERT INTO cf VALUES ('term.second')`);
      });
      const failure = await withinSeconds(10, outcome).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(TransactionConnectionLostError);
      expect(((failure as Error).cause as { code?: string }).code).toBe('57P01');
      expect(pool.totalCount).toBe(0);
      await transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
        await tx.execute(sql`INSERT INTO cf VALUES ('term.after')`);
      });
      expect(await names(pool, 'term.%')).toEqual(['term.after']);
      expect(poolErrors).toEqual([]);
    } finally {
      await admin.end();
      await pool.end();
    }
  });

  it('ROLLBACK on a frozen connection, by the ceiling: the work failure goes out, the pool slot is free', async () => {
    const target = new URL(database.url);
    const proxy = await startFreezingProxy({ host: target.hostname, port: Number(target.port) });
    const viaProxy = new URL(database.url);
    viaProxy.port = String(proxy.port);
    const pool = new Pool({ connectionString: viaProxy.toString(), max: 1 });
    const workFailure = new Error('work failure with a frozen network');
    try {
      const outcome = transactionKeepingFailure(
        drizzle({ client: pool }),
        async (tx) => {
          await tx.execute(sql`INSERT INTO cf VALUES ('frozen.x')`);
          proxy.freeze();
          throw workFailure;
        },
        { rollbackTimeoutMs: 300 },
      );
      // Without a ceiling ROLLBACK would wait for an answer until the OS TCP timeout, minutes.
      await expect(withinSeconds(5, outcome)).rejects.toBe(workFailure);
      expect(pool.totalCount).toBe(0);
      proxy.thaw();
      // The next transaction gets a new connection and sees that the rollback happened.
      await withinSeconds(
        5,
        transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
          await tx.execute(sql`INSERT INTO cf VALUES ('frozen.after')`);
        }),
      );
      expect(await names(pool, 'frozen.%')).toEqual(['frozen.after']);
    } finally {
      await withinSeconds(5, pool.end()).catch(() => undefined);
      await proxy.close();
    }
  });

  it('a break right after sending COMMIT: the outcome is unknown (and the row actually exists), connection destroyed', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    pool.on('connect', (client) => {
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      // biome-ignore lint/suspicious/noExplicitAny: replacing an overloaded driver method
      (client as any).query = (...args: unknown[]): unknown => {
        const pending = original(...args);
        if (args[0] === 'COMMIT') {
          // COMMIT is already in the socket: the server will execute it, but the answer will not arrive.
          (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
        }
        return pending;
      };
    });
    try {
      const outcome = await transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
        await tx.execute(sql`INSERT INTO cf VALUES ('unknown.x')`);
      }).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(CommitOutcomeUnknownError);
      expect(pool.totalCount).toBe(0);
      // Exactly why "failed" would be a lie: the transaction is committed.
      expect(await names(pool, 'unknown.%')).toEqual(['unknown.x']);
    } finally {
      await pool.end();
    }
  });

  /**
   * A slow COMMIT outlives pg's client-side `query_timeout`: the client stops waiting, the server
   * commits. The socket stays healthy, so the following ROLLBACK runs (after COMMIT finished) and is
   * answered with warning 25P01, unless `client_min_messages = error` suppresses it. Before 0.12 the
   * suppressed warning read as "COMMIT never reached the server", and the plain timeout was thrown
   * for a stored row: a retry would write it twice.
   */
  it.each([
    ['the default client_min_messages', undefined, undefined],
    [
      'client_min_messages = error on the connection',
      '-c client_min_messages=error',
      'client_min_messages = error',
    ],
  ])(
    'COMMIT outlives query_timeout, the server commits (%s): the outcome is unknown, the row is stored, the connection is reused',
    async (_name, options, detail) => {
      const pool = new Pool({ connectionString: database.url, max: 1, query_timeout: 1_000, options });
      pool.on('error', () => undefined);
      const name = `slow.${options === undefined ? 'default' : 'error'}`;
      try {
        const outcome = await transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
          await tx.execute(sql`INSERT INTO cf_slow VALUES (${name})`);
          return 'committed';
        }).catch((error: unknown) => error);
        expect(outcome).toBeInstanceOf(CommitOutcomeUnknownError);
        expect(((outcome as Error).cause as Error).message).toBe('Query read timeout');
        if (detail === undefined) {
          expect((outcome as CommitOutcomeUnknownError).detail).toBeUndefined();
        } else {
          expect((outcome as CommitOutcomeUnknownError).detail).toContain(detail);
        }
        // Exactly why the plain timeout would be a lie: the transaction is committed.
        const stored = await pool.query<{ name: string }>('SELECT name FROM cf_slow WHERE name = $1', [name]);
        expect(stored.rows.map((row) => row.name)).toEqual([name]);
        // The socket never broke: ROLLBACK was answered, the connection went back to the pool.
        expect(pool.totalCount).toBe(1);
        expect(pool.idleCount).toBe(1);
      } finally {
        await pool.end();
      }
    },
  );

  it('the server rejected COMMIT (a deferred constraint): the outcome is known: the refusal itself goes out, connection healthy', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    try {
      const outcome = await transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
        await client.query('INSERT INTO cf_deferred VALUES (1), (1)');
      }).catch((error: unknown) => error);
      expect(outcome).not.toBeInstanceOf(CommitOutcomeUnknownError);
      expect((outcome as { code?: unknown }).code).toBe('23505');
      expect(pool.totalCount).toBe(1);
      expect(pool.idleCount).toBe(1);
      expect((await pool.query('SELECT count(*)::int AS n FROM cf_deferred')).rows[0]?.n).toBe(0);
    } finally {
      await pool.end();
    }
  });
});
