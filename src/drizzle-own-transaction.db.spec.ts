import type { EventEmitter } from 'node:events';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';

import { CommitOutcomeUnknownError } from './commit-outcome-unknown.error';
import { CommitRolledBackError } from './commit-rolled-back.error';
import { DRIZZLE_LINE } from './testing/drizzle-line';
import { createTestDatabase } from './testing/test-database';
import { withinSeconds } from './testing/within-seconds';
import { transactionKeepingFailure } from './transaction-keeping-failure';
import type { SqlExecutor } from './types/sql-executor.type';
import type { TransactionHandle } from './types/transaction-handle.type';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

type Command = 'begin' | 'commit' | 'rollback';

/** The error and its `cause` chain: drizzle wraps driver failures in its own query error. */
const chainOf = (error: unknown): unknown[] => {
  const chain: unknown[] = [];
  for (let current = error; current !== undefined && chain.length < 10; ) {
    chain.push(current);
    current = (current as { cause?: unknown } | null)?.cause;
  }
  return chain;
};

/**
 * drizzle's OWN `db.transaction` on the line this run loaded (0.45 in the main run, 1.0 in
 * jest.drizzle-1.config.js), defect by defect: the evidence behind the "Why not db.transaction?"
 * table of the README. Where the lines differ, the expectation names the line. The failures are
 * injected by replacing `query` on the pool client, as in the package's own specs.
 */
describeDb(`drizzle-orm ${DRIZZLE_LINE} db.transaction [requires PG_TEST_URL]`, () => {
  let database: { url: string; drop(): Promise<void> };
  const pools: { pool: Pool; clients: PoolClient[] }[] = [];

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string, ['CREATE TABLE dot (name text PRIMARY KEY)']);
  });
  afterEach(async () => {
    // A connection 0.45 leaked stays checked out forever, and `pool.end()` waits for it: destroy it.
    // `release` of a connection that is already back in the pool throws, and that one needs nothing.
    for (const { pool, clients } of pools.splice(0)) {
      for (const client of clients) {
        try {
          client.release(true);
        } catch {
          // already released
        }
      }
      await withinSeconds(3, pool.end()).catch(() => undefined);
    }
  });
  afterAll(async () => {
    await database?.drop();
  });

  const poolFailing = (failures: Partial<Record<Command, Error>>, connectionTimeoutMillis = 0): Pool => {
    const pool = new Pool({ connectionString: database.url, max: 1, connectionTimeoutMillis });
    const clients: PoolClient[] = [];
    pools.push({ pool, clients });
    pool.on('connect', (client: PoolClient) => {
      clients.push(client);
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      // biome-ignore lint/suspicious/noExplicitAny: replacing an overloaded driver method
      (client as any).query = (...args: unknown[]): unknown => {
        const first = args[0] as string | { text?: string; callback?: (error: Error) => void } | undefined;
        const text = (typeof first === 'string' ? first : (first?.text ?? '')).trim().toLowerCase();
        // By the first statement: after a COMMIT failure the package sends ROLLBACK in one message with a SELECT.
        const failure = failures[(text.split(';')[0] ?? '').trim() as Command];
        if (failure !== undefined && typeof first === 'object' && typeof first.callback === 'function') {
          // A query object (multi-statement) reports through its callback.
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
  const stored = async (pool: Pool, name: string): Promise<number> =>
    (await pool.query('SELECT 1 FROM dot WHERE name = $1', [name])).rowCount ?? 0;

  it('a COMMIT answered with ROLLBACK resolves like a success (both lines); the package refuses', async () => {
    const pool = poolFailing({});
    const db = drizzle({ client: pool });
    const work = (name: string) => async (tx: SqlExecutor & TransactionHandle) => {
      await tx.execute(sql`INSERT INTO dot VALUES (${name})`);
      // The work swallows a failed statement: the transaction is aborted, COMMIT answers ROLLBACK.
      await Promise.resolve(tx.execute(sql`SELECT 1 / 0`)).catch(() => undefined);
      return 'resolved';
    };
    await expect(db.transaction(work('drizzle.commit-rollback'))).resolves.toBe('resolved');
    expect(await stored(pool, 'drizzle.commit-rollback')).toBe(0);
    await expect(transactionKeepingFailure(db, work('package.commit-rollback'))).rejects.toBeInstanceOf(
      CommitRolledBackError,
    );
  });

  it('a failed BEGIN: 0.45 never returns the connection, 1.0 destroys it', async () => {
    const failure = new Error('begin refused');
    const pool = poolFailing({ begin: failure });
    const outcome = await drizzle({ client: pool })
      .transaction(async () => 'not reached')
      .catch((error: unknown) => error);
    expect(chainOf(outcome)).toContain(failure);
    expect({ checkedOut: checkedOut(pool), total: pool.totalCount }).toEqual(
      DRIZZLE_LINE === '1' ? { checkedOut: 0, total: 0 } : { checkedOut: 1, total: 1 },
    );
  });

  it('a COMMIT break followed by a failed ROLLBACK: 0.45 reports the ROLLBACK failure, 1.0 the COMMIT one; neither says "outcome unknown"', async () => {
    const commitBreak = Object.assign(new Error('terminating connection due to administrator command'), {
      code: '57P01',
    });
    const rollbackFailure = new Error('not queryable');
    const pool = poolFailing({ commit: commitBreak, rollback: rollbackFailure });
    const db = drizzle({ client: pool });
    const outcome = await db.transaction(async () => 'work done').catch((error: unknown) => error);
    const chain = chainOf(outcome);
    expect({ commit: chain.includes(commitBreak), rollback: chain.includes(rollbackFailure) }).toEqual(
      DRIZZLE_LINE === '1' ? { commit: true, rollback: false } : { commit: false, rollback: true },
    );
    expect(chain.some((error) => error instanceof CommitOutcomeUnknownError)).toBe(false);
    await expect(transactionKeepingFailure(db, async () => 'work done')).rejects.toBeInstanceOf(
      CommitOutcomeUnknownError,
    );
  });

  it('a failed ROLLBACK after a work failure: 0.45 returns the connection to the pool as healthy, 1.0 destroys it', async () => {
    const workFailure = new Error('work failed');
    const rollbackFailure = new Error('rollback failed');
    const pool = poolFailing({ rollback: rollbackFailure });
    const outcome = await drizzle({ client: pool })
      .transaction(async () => {
        throw workFailure;
      })
      .catch((error: unknown) => error);
    expect(chainOf(outcome)).toContain(DRIZZLE_LINE === '1' ? workFailure : rollbackFailure);
    expect({ checkedOut: checkedOut(pool), idle: pool.idleCount }).toEqual(
      DRIZZLE_LINE === '1' ? { checkedOut: 0, idle: 0 } : { checkedOut: 0, idle: 1 },
    );
  });

  it("an 'error' listener on the connection while the work runs: none on 0.45 (a server break would crash the process), one on 1.0", async () => {
    const pool = poolFailing({});
    const listeners = await drizzle({ client: pool }).transaction(async (tx) =>
      (tx as unknown as { session: { client: EventEmitter } }).session.client.listenerCount('error'),
    );
    expect(listeners).toBe(DRIZZLE_LINE === '1' ? 1 : 0);
  });

  it('a nested db.transaction on the same pool waits for a second connection (both lines): with max=1 it never gets one', async () => {
    const pool = poolFailing({}, 300);
    const db = drizzle({ client: pool });
    const outcome = await withinSeconds(
      5,
      db.transaction(async () => db.transaction(async () => 'inner')).catch((error: unknown) => error),
    );
    expect(String(chainOf(outcome).map((error) => (error as Error).message))).toMatch(
      /timeout exceeded when trying to connect/,
    );
  });
});
