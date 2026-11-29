import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool } from 'pg';

import { AdvisoryLockTimeoutError } from './advisory-lock-timeout.error';
import { createTestDatabase } from './testing/test-database';
import { withinSeconds } from './testing/within-seconds';
import { withAdvisoryLock } from './with-advisory-lock';
import { withSessionAdvisoryLock } from './with-session-advisory-lock';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The lock holder is a separate session, like a second instance of a service. */
describeDb('withAdvisoryLock / withSessionAdvisoryLock [requires PG_TEST_URL]', () => {
  let database: { url: string; drop(): Promise<void> };
  let pool: Pool;
  let holder: Client;

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string, ['CREATE TABLE al (name text PRIMARY KEY)']);
    pool = new Pool({ connectionString: database.url, max: 4 });
    holder = new Client({ connectionString: database.url });
    await holder.connect();
  });
  afterAll(async () => {
    await holder?.end();
    await pool?.end();
    await database?.drop();
  });

  /** Advisory locks of the database across all sessions: a released lock must not remain with anyone. */
  const advisoryLocks = async (): Promise<number> =>
    (
      await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
      )
    ).rows[0]?.n ?? -1;

  it.each([
    ['withAdvisoryLock', 'xact'],
    ['withSessionAdvisoryLock', 'session'],
  ])(
    '%s: the lock is busy longer than the ceiling: AdvisoryLockTimeoutError, the work did not start',
    async (_name, scope) => {
      await holder.query("SELECT pg_advisory_lock(hashtextextended('job:busy', 0))");
      let ran = false;
      try {
        const work = async (): Promise<void> => {
          ran = true;
        };
        const outcome =
          scope === 'xact'
            ? withAdvisoryLock(drizzle({ client: pool }), 'job:busy', work, { timeoutMs: 300 })
            : withSessionAdvisoryLock(drizzle({ client: pool }), 'job:busy', work, { timeoutMs: 300 });
        const failure = await withinSeconds(5, outcome).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdvisoryLockTimeoutError);
        expect(ran).toBe(false);
      } finally {
        await holder.query("SELECT pg_advisory_unlock(hashtextextended('job:busy', 0))");
      }
      expect(await advisoryLocks()).toBe(0);
      expect(pool.totalCount - pool.idleCount).toBe(0);
    },
  );

  it.each([
    ['withAdvisoryLock', 'xact'],
    ['withSessionAdvisoryLock', 'session'],
  ])(
    '%s: parallel calls with one key do not overlap, the lock is released afterwards',
    async (_name, scope) => {
      let inside = 0;
      let peak = 0;
      const work = async (): Promise<void> => {
        inside += 1;
        peak = Math.max(peak, inside);
        await pause(30);
        inside -= 1;
      };
      await withinSeconds(
        10,
        Promise.all(
          Array.from({ length: 4 }, () =>
            scope === 'xact'
              ? withAdvisoryLock(drizzle({ client: pool }), 42, work, { timeoutMs: 5_000, pollMs: 5 })
              : withSessionAdvisoryLock(drizzle({ client: pool }), 42, work, { timeoutMs: 5_000, pollMs: 5 }),
          ),
        ),
      );
      expect(peak).toBe(1);
      expect(await advisoryLocks()).toBe(0);
    },
  );

  it('xact: the work runs in the lock transaction: a work failure rolls back the row and releases the lock', async () => {
    await expect(
      withAdvisoryLock(
        drizzle({ client: pool }),
        7n,
        async (tx) => {
          await tx.execute(sql`INSERT INTO al VALUES ('xact.rolled')`);
          throw new Error('failure under the lock');
        },
        { timeoutMs: 1_000 },
      ),
    ).rejects.toThrow('failure under the lock');
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM al WHERE name = 'xact.rolled'")).rows[0]?.n,
    ).toBe(0);
    expect(await advisoryLocks()).toBe(0);
  });

  it('session: the work released the lock itself: the connection does not go back to the pool with foreign state, it is destroyed', async () => {
    // The pool reports the removal after the connection is closed, asynchronously.
    const removed = new Promise<unknown>((resolve) => pool.once('remove', resolve));
    let used: unknown;
    await withSessionAdvisoryLock(
      drizzle({ client: pool }),
      'job:self-unlock',
      async (client) => {
        // The work gets a protected connection (a wrapper): the same connection by the server pid.
        used = (client as unknown as { processID: number }).processID;
        await client.query("SELECT pg_advisory_unlock(hashtextextended('job:self-unlock', 0))");
      },
      { timeoutMs: 1_000 },
    );
    expect(used).toBeDefined();
    expect(((await withinSeconds(5, removed)) as { processID?: number }).processID).toBe(used);
    expect(await advisoryLocks()).toBe(0);
  });

  it('cancellation while waiting for the lock: refused with the cancellation reason, the work did not start', async () => {
    await holder.query('SELECT pg_advisory_lock(99)');
    const controller = new AbortController();
    const reason = new Error('SIGTERM');
    let ran = false;
    try {
      setTimeout(() => controller.abort(reason), 100);
      const outcome = withSessionAdvisoryLock(
        drizzle({ client: pool }),
        99,
        async () => {
          ran = true;
        },
        { timeoutMs: 60_000, signal: controller.signal },
      );
      await expect(withinSeconds(5, outcome)).rejects.toBe(reason);
      expect(ran).toBe(false);
    } finally {
      await holder.query('SELECT pg_advisory_unlock(99)');
    }
  });

  it('the key and the ceiling are checked before connecting', async () => {
    const work = async (): Promise<void> => undefined;
    await expect(withAdvisoryLock(drizzle({ client: pool }), '', work, { timeoutMs: 100 })).rejects.toThrow(
      'is empty',
    );
    await expect(withAdvisoryLock(drizzle({ client: pool }), 1.5, work, { timeoutMs: 100 })).rejects.toThrow(
      'must be a safe integer',
    );
    await expect(
      withAdvisoryLock(drizzle({ client: pool }), 2n ** 63n, work, { timeoutMs: 100 }),
    ).rejects.toThrow('out of int8 range');
    await expect(
      withAdvisoryLock(drizzle({ client: pool }), 1, work, { timeoutMs: undefined as unknown as number }),
    ).rejects.toThrow('timeoutMs is required');
    await expect(
      withSessionAdvisoryLock(drizzle({ client: pool }), 1, work, { timeoutMs: 0 }),
    ).rejects.toThrow('timeoutMs must be an integer greater than zero');
  });
});
