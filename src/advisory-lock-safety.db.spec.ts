import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool } from 'pg';

import { AdvisoryLockLostError } from './advisory-lock-lost.error';
import { AdvisoryLockTimeoutError } from './advisory-lock-timeout.error';
import { CLIENT_MISUSE } from './constants/client-misuse.constant';
import { RETRY_REASON } from './constants/retry-reason.constant';
import { NestedTransactionError } from './nested-transaction.error';
import { startFreezingProxy } from './testing/freezing-proxy';
import { createTestDatabase } from './testing/test-database';
import { withinSeconds } from './testing/within-seconds';
import { TransactionClientMisuseError } from './transaction-client-misuse.error';
import { TransactionConnectionLostError } from './transaction-connection-lost.error';
import { transactionKeepingFailure } from './transaction-keeping-failure';
import { TransactionLeftOpenError } from './transaction-left-open.error';
import { withAdvisoryLock } from './with-advisory-lock';
import { withSessionAdvisoryLock } from './with-session-advisory-lock';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

// The ceiling of a polling query and of the lock release is 5 s (`ROLLBACK_TIMEOUT_MS`): the frozen-network
// scenarios wait for it, everything else takes fractions of a second.
jest.setTimeout(30_000);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Advisory locks on connection failures and on misuse of the connection by the work:
 * a frozen network (the package proxy), release/end from the work, a call inside
 * a transaction of the same pool, a retry after the lock ceiling expired.
 */
describeDb('advisory locks: failures and connection protection [requires PG_TEST_URL]', () => {
  let database: { url: string; drop(): Promise<void> };
  let holder: Client;

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string, ['CREATE TABLE lock_work (tag text)']);
    holder = new Client({ connectionString: database.url });
    await holder.connect();
  });
  afterAll(async () => {
    await holder?.end();
    await database?.drop();
  });

  /** Advisory locks of this database across all sessions. */
  const advisoryLocks = async (): Promise<number> =>
    (
      await holder.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
      )
    ).rows[0]?.n ?? -1;

  /** A pool through a freezing proxy with one connection already open. */
  const frozenPool = async (): Promise<{ pool: Pool; freeze(): void; close(): Promise<void> }> => {
    const target = new URL(database.url);
    const proxy = await startFreezingProxy({ host: target.hostname, port: Number(target.port) });
    const viaProxy = new URL(database.url);
    viaProxy.port = String(proxy.port);
    const pool = new Pool({ connectionString: viaProxy.toString(), max: 1 });
    pool.on('error', () => undefined);
    await pool.query('SELECT 1');
    return {
      pool,
      freeze: () => proxy.freeze(),
      close: async () => {
        await withinSeconds(5, pool.end()).catch(() => undefined);
        await proxy.close();
      },
    };
  };

  /** The server releases the lock together with the session, and the session does not end instantly. */
  const locksDrained = async (): Promise<number> => {
    for (let i = 0; i < 50 && (await advisoryLocks()) !== 0; i += 1) {
      await pause(100);
    }
    return advisoryLocks();
  };

  it.each([
    ['withSessionAdvisoryLock', 'session'],
    ['withAdvisoryLock', 'xact'],
  ])(
    '%s: the network froze in the middle of polling a busy lock: refused by the query ceiling, not an endless wait; connection destroyed',
    async (_name, scope) => {
      await holder.query("SELECT pg_advisory_lock(hashtextextended('frozen:acquire', 0))");
      const frozen = await frozenPool();
      try {
        let ran = false;
        const work = async (): Promise<void> => {
          ran = true;
        };
        const outcome =
          scope === 'session'
            ? withSessionAdvisoryLock(drizzle({ client: frozen.pool }), 'frozen:acquire', work, {
                timeoutMs: 1_000,
                pollMs: 50,
              })
            : withAdvisoryLock(drizzle({ client: frozen.pool }), 'frozen:acquire', work, {
                timeoutMs: 1_000,
                pollMs: 50,
                rollbackTimeoutMs: 200,
              });
        // Polling is running (the lock is busy), and its next query goes into the frozen network.
        await pause(300);
        frozen.freeze();
        const failure = await withinSeconds(12, outcome).catch((error: unknown) => error);
        expect((failure as Error).message).not.toContain('did not finish');
        expect([ran, frozen.pool.totalCount]).toEqual([false, 0]);
      } finally {
        await frozen.close();
        await holder.query("SELECT pg_advisory_unlock(hashtextextended('frozen:acquire', 0))");
      }
      expect(await locksDrained()).toBe(0);
    },
  );

  it('withSessionAdvisoryLock: the network froze after the work: lock released by the ceiling, the work result goes out, connection destroyed', async () => {
    const frozen = await frozenPool();
    try {
      const outcome = withSessionAdvisoryLock(
        drizzle({ client: frozen.pool }),
        'frozen:unlock',
        async () => {
          frozen.freeze();
          return 'done';
        },
        { timeoutMs: 1_000 },
      );
      await expect(withinSeconds(12, outcome)).resolves.toBe('done');
      expect(frozen.pool.totalCount).toBe(0);
    } finally {
      await frozen.close();
    }
    expect(await locksDrained()).toBe(0);
  });

  it.each([
    ['release', CLIENT_MISUSE.release],
    ['end', CLIENT_MISUSE.end],
  ] as const)(
    'withSessionAdvisoryLock: client.%s() from the work: TransactionClientMisuseError, lock released, connection healthy in the pool',
    async (method, misuse) => {
      const pool = new Pool({ connectionString: database.url, max: 1 });
      try {
        const failure = await withinSeconds(
          5,
          withSessionAdvisoryLock(
            drizzle({ client: pool }),
            'misuse',
            async (client) => {
              (client[method] as () => unknown)();
            },
            { timeoutMs: 1_000 },
          ),
        ).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(TransactionClientMisuseError);
        expect((failure as TransactionClientMisuseError).misuse).toBe(misuse);
        expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
        expect(await advisoryLocks()).toBe(0);
        expect((await pool.query<{ n: number }>('SELECT 1 AS n')).rows[0]?.n).toBe(1);
      } finally {
        await pool.end();
      }
    },
  );

  it('withSessionAdvisoryLock inside the work of a transaction of the same pool: NestedTransactionError before the pool, not an endless wait for a second connection', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    try {
      const failure = await withinSeconds(
        5,
        transactionKeepingFailure(drizzle({ client: pool }), () =>
          withSessionAdvisoryLock(drizzle({ client: pool }), 'nested', async () => 'x', { timeoutMs: 1_000 }),
        ),
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(NestedTransactionError);
      expect((failure as Error).message).toContain(
        'withSessionAdvisoryLock inside the work of a transaction',
      );
      expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
    } finally {
      await pool.end();
    }
    // The counterpart: a transaction inside the work of a session lock (its own process with its own
    // transactions) is legitimate; another pool inside a transaction is too.
    const two = new Pool({ connectionString: database.url, max: 2 });
    const other = new Pool({ connectionString: database.url, max: 1 });
    try {
      expect(
        await withinSeconds(
          5,
          withSessionAdvisoryLock(
            drizzle({ client: two }),
            'outer',
            () => transactionKeepingFailure(drizzle({ client: two }), async () => 'inner'),
            { timeoutMs: 1_000 },
          ),
        ),
      ).toBe('inner');
      expect(
        await withinSeconds(
          5,
          transactionKeepingFailure(drizzle({ client: two }), () =>
            withSessionAdvisoryLock(drizzle({ client: other }), 'other-pool', async () => 'ok', {
              timeoutMs: 1_000,
            }),
          ),
        ),
      ).toBe('ok');
    } finally {
      await two.end();
      await other.end();
    }
  });

  it("withAdvisoryLock with retry.on ['lock-timeout']: the lock was freed between attempts: the retry takes it, the work is done", async () => {
    const pool = new Pool({ connectionString: database.url, max: 2 });
    await holder.query("SELECT pg_advisory_lock(hashtextextended('retry:me', 0))");
    const failures: Array<[number, boolean, string]> = [];
    let released = false;
    try {
      const outcome = withAdvisoryLock(drizzle({ client: pool }), 'retry:me', async () => 'taken', {
        timeoutMs: 150,
        retry: { attempts: 6, on: [RETRY_REASON.lockTimeout], backoffMs: 50 },
        observer: {
          attemptFailed: ({ attempt, willRetry, error }) => {
            failures.push([attempt, willRetry, (error as Error).name]);
          },
        },
      });
      await pause(250);
      await holder.query("SELECT pg_advisory_unlock(hashtextextended('retry:me', 0))");
      released = true;
      await expect(withinSeconds(10, outcome)).resolves.toBe('taken');
      expect(failures.length).toBeGreaterThan(0);
      expect(failures.every(([, willRetry, name]) => willRetry && name === 'AdvisoryLockTimeoutError')).toBe(
        true,
      );
    } finally {
      if (!released) {
        await holder.query("SELECT pg_advisory_unlock(hashtextextended('retry:me', 0))");
      }
      await pool.end();
    }
    // The counterpart: without lock-timeout in retry.on, refused on the first attempt.
    await holder.query("SELECT pg_advisory_lock(hashtextextended('retry:no', 0))");
    const plain = new Pool({ connectionString: database.url, max: 1 });
    try {
      const attempts: number[] = [];
      const failure = await withAdvisoryLock(drizzle({ client: plain }), 'retry:no', async () => 'x', {
        timeoutMs: 100,
        retry: { attempts: 3, backoffMs: 10 },
        observer: { attemptFailed: ({ attempt }) => attempts.push(attempt) },
      }).catch((error: unknown) => error);
      expect([failure instanceof AdvisoryLockTimeoutError, attempts]).toEqual([true, [1]]);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtextextended('retry:no', 0))");
      await plain.end();
    }
  });

  it('withSessionAdvisoryLock: cancellation in the middle of a polling query with a prototype-less reason: refused with that reason, connection destroyed (building the reason text does not break the cleanup)', async () => {
    await holder.query("SELECT pg_advisory_lock(hashtextextended('abort:bare', 0))");
    const frozen = await frozenPool();
    try {
      const controller = new AbortController();
      const reason = Object.create(null) as object;
      const outcome = withSessionAdvisoryLock(
        drizzle({ client: frozen.pool }),
        'abort:bare',
        async () => 'x',
        {
          timeoutMs: 10_000,
          pollMs: 50,
          signal: controller.signal,
        },
      );
      await pause(300);
      frozen.freeze();
      // The next polling query went into the frozen network; the cancellation arrives in the middle of it.
      await pause(300);
      controller.abort(reason);
      const failure = await withinSeconds(5, outcome).catch((error: unknown) => error);
      expect(failure).toBe(reason);
      expect(frozen.pool.totalCount).toBe(0);
    } finally {
      await frozen.close();
      await holder.query("SELECT pg_advisory_unlock(hashtextextended('abort:bare', 0))");
    }
  });

  /** Rows of the work with a label: whether they were committed. */
  const committedTags = async (tag: string): Promise<number> =>
    (await holder.query<{ n: number }>('SELECT count(*)::int AS n FROM lock_work WHERE tag = $1', [tag]))
      .rows[0]?.n ?? -1;

  /**
   * The next owner of the pool connection in ITS OWN transaction: the simple protocol
   * (no parameters), where `now()` of the implicit transaction equals the statement start.
   */
  const ownTransaction = async (pool: Pool): Promise<boolean | undefined> =>
    (await pool.query<{ own: boolean }>('SELECT now() = statement_timestamp() AS own')).rows[0]?.own;

  it.each([
    [
      'BEGIN and return',
      async (client: { query(text: string): Promise<unknown> }) => {
        await client.query('BEGIN');
        await client.query("INSERT INTO lock_work VALUES ('left:return')");
        return 'returned';
      },
      'left:return',
      false,
    ],
    [
      'BEGIN and throw of a plain JS error',
      async (client: { query(text: string): Promise<unknown> }) => {
        await client.query('BEGIN');
        await client.query("INSERT INTO lock_work VALUES ('left:throw')");
        throw new Error('work failure after BEGIN');
      },
      'left:throw',
      true,
    ],
    [
      'BEGIN, a query failure caught, return',
      async (client: { query(text: string): Promise<unknown> }) => {
        await client.query('BEGIN');
        await client.query("INSERT INTO lock_work VALUES ('left:failed')");
        await client.query('SELECT 1/0').catch(() => undefined);
        return 'returned';
      },
      'left:failed',
      false,
    ],
  ])(
    'withSessionAdvisoryLock: %s: refused with TransactionLeftOpenError, nothing committed, the next owner of the connection is in its own transaction',
    async (_name, work, tag, threw) => {
      const pool = new Pool({ connectionString: database.url, max: 1 });
      try {
        const failure = await withinSeconds(
          10,
          withSessionAdvisoryLock(drizzle({ client: pool }), `left-open:${tag}`, work, { timeoutMs: 1_000 }),
        ).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(TransactionLeftOpenError);
        expect(((failure as Error).cause as Error | undefined)?.message).toBe(
          threw ? 'work failure after BEGIN' : undefined,
        );
        expect(pool.totalCount).toBe(0);
        expect(await ownTransaction(pool)).toBe(true);
        expect(await committedTags(tag)).toBe(0);
      } finally {
        await pool.end();
      }
      expect(await locksDrained()).toBe(0);
    },
  );

  it('withSessionAdvisoryLock: work with its own BEGIN … COMMIT: the result goes out, connection healthy in the pool (the open-transaction check gives no false refusals)', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    try {
      for (let round = 0; round < 50; round += 1) {
        const result = await withinSeconds(
          5,
          withSessionAdvisoryLock(
            pool,
            'closed-own',
            async (client) => {
              await client.query('BEGIN');
              await client.query("INSERT INTO lock_work VALUES ('closed:own')");
              await client.query('COMMIT');
              return round;
            },
            { timeoutMs: 1_000 },
          ),
        );
        expect(result).toBe(round);
      }
      expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
      expect(await committedTags('closed:own')).toBe(50);
      expect(await advisoryLocks()).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it.each([
    ['returned', false],
    ['threw', true],
  ])(
    'withSessionAdvisoryLock: the session was broken during the work, the work %s: AdvisoryLockLostError (stage work), not a silent success',
    async (_name, throws) => {
      const pool = new Pool({ connectionString: database.url, max: 1 });
      pool.on('error', () => undefined);
      const workError = new Error('work failure after the break');
      try {
        const failure = await withinSeconds(
          10,
          withSessionAdvisoryLock(
            drizzle({ client: pool }),
            `lost:${String(throws)}`,
            async (client) => {
              const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
                ?.pid;
              await holder.query('SELECT pg_terminate_backend($1)', [pid]);
              // 300 ms: the 'error' event of the break manages to arrive BEFORE the work returns.
              await pause(300);
              if (throws) {
                throw workError;
              }
              return 'ok';
            },
            { timeoutMs: 1_000 },
          ),
        ).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdvisoryLockLostError);
        expect(failure).toBeInstanceOf(TransactionConnectionLostError);
        expect((failure as AdvisoryLockLostError).stage).toBe('work');
        expect((failure as AdvisoryLockLostError).workError).toBe(throws ? workError : undefined);
        expect(pool.totalCount).toBe(0);
      } finally {
        await pool.end();
      }
    },
  );

  it('withSessionAdvisoryLock accepts the pg pool itself, not only drizzle over it', async () => {
    const pool = new Pool({ connectionString: database.url, max: 1 });
    try {
      const pid = await withSessionAdvisoryLock(
        pool,
        'plain-pool',
        async (client) =>
          (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid,
        { timeoutMs: 1_000 },
      );
      expect(typeof pid).toBe('number');
      expect(await advisoryLocks()).toBe(0);
    } finally {
      await pool.end();
    }
  });
});
