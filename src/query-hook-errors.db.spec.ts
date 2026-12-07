import { DrizzleQueryError, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { CLIENT_MISUSE } from './constants/client-misuse.constant';
import { NESTED_TRANSACTION } from './constants/nested-transaction.constant';
import { PoolerIncompatibleError } from './pooler-incompatible.error';
import { createTestDatabase } from './testing/test-database';
import { TransactionClientMisuseError } from './transaction-client-misuse.error';
import { transactionKeepingFailure } from './transaction-keeping-failure';
import type { TransactionHandle } from './types/transaction-handle.type';
import { withAdvisoryLock } from './with-advisory-lock';
import { withTenant } from './with-tenant';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

const REFUSED_SET = "SET work_mem = '64MB'";
const SET_PROBLEM = 'SET without LOCAL stays on the server connection';

/**
 * An error the package raises from inside a query sent through `tx` (drizzle wraps whatever its query
 * threw in DrizzleQueryError, on both drizzle-orm lines) reaches the caller of the package's functions
 * as the package's error; drizzle's one stays reachable as its `queryError`. Errors that are not the
 * package's own query refusals are never unwrapped.
 */
describeDb(
  'package errors raised inside a query reach the caller as themselves [requires PG_TEST_URL]',
  () => {
    let database: { url: string; drop(): Promise<void> };
    let pool: Pool;
    let db: ReturnType<typeof drizzle>;

    beforeAll(async () => {
      database = await createTestDatabase(adminUrl as string, ['CREATE TABLE marks (name text NOT NULL)']);
      pool = new Pool({ connectionString: database.url, max: 2 });
      db = drizzle({ client: pool });
    });
    afterAll(async () => {
      await pool?.end();
      await database?.drop();
    });
    afterEach(async () => {
      await pool.query('DELETE FROM marks');
    });

    const refusedSet = async (
      tx: TransactionHandle & { execute(query: ReturnType<typeof sql>): Promise<unknown> },
    ) => {
      await tx.execute(sql.raw(REFUSED_SET));
    };

    it("transactionKeepingFailure: a SET refused through tx is PoolerIncompatibleError; drizzle's error is its non-enumerable queryError", async () => {
      const outcome = await transactionKeepingFailure(db, refusedSet, { transactionPooler: true }).catch(
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(PoolerIncompatibleError);
      const refusal = outcome as PoolerIncompatibleError;
      expect(refusal.problems).toEqual([SET_PROBLEM]);
      expect(refusal.queryError).toBeInstanceOf(DrizzleQueryError);
      expect([refusal.queryError?.query, refusal.queryError?.cause]).toEqual([REFUSED_SET, refusal]);
      // queryError.cause is the error itself: an enumerable property would be a cycle for loggers.
      expect(Object.getOwnPropertyDescriptor(refusal, 'queryError')?.enumerable).toBe(false);
      expect(() => JSON.stringify(refusal)).not.toThrow();
    });

    it('a SET refused through the raw client: PoolerIncompatibleError as it was thrown, without queryError', async () => {
      const outcome = await transactionKeepingFailure(
        db,
        async (_tx, client) => {
          await client.query(REFUSED_SET);
        },
        { transactionPooler: true },
      ).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(PoolerIncompatibleError);
      expect([
        (outcome as PoolerIncompatibleError).problems,
        (outcome as PoolerIncompatibleError).queryError,
      ]).toEqual([[SET_PROBLEM], undefined]);
    });

    it("wrapFailure and retry.when get the package's error, not drizzle's wrapper", async () => {
      const seen: unknown[] = [];
      const outcome = await transactionKeepingFailure(db, refusedSet, {
        transactionPooler: true,
        retry: {
          attempts: 2,
          when: (error) => {
            seen.push(error);
            return false;
          },
        },
        wrapFailure: (_stage, error) => {
          seen.push(error);
          return error;
        },
      }).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(PoolerIncompatibleError);
      expect(seen).toEqual([outcome, outcome]);
    });

    it('withAdvisoryLock: the refusal reaches its caller as PoolerIncompatibleError', async () => {
      const outcome = await withAdvisoryLock(db, 'query-hook-errors', refusedSet, {
        transactionPooler: true,
        timeoutMs: 1_000,
      }).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(PoolerIncompatibleError);
      expect((outcome as PoolerIncompatibleError).queryError?.query).toBe(REFUSED_SET);
    });

    it('nested savepoint: the inner call rejects with PoolerIncompatibleError, the outer transaction commits', async () => {
      const inner = await transactionKeepingFailure(
        db,
        async (tx) => {
          await tx.execute(sql`INSERT INTO marks VALUES ('outer')`);
          return transactionKeepingFailure(db, refusedSet, {
            nested: NESTED_TRANSACTION.savepoint,
            transactionPooler: true,
          }).catch((error: unknown) => error);
        },
        { transactionPooler: true },
      );
      expect(inner).toBeInstanceOf(PoolerIncompatibleError);
      expect((inner as PoolerIncompatibleError).queryError?.query).toBe(REFUSED_SET);
      expect((await pool.query('SELECT name FROM marks')).rows).toEqual([{ name: 'outer' }]);
    });

    it("a tx kept from an ended transaction, used in the next one's work: TransactionClientMisuseError to the caller", async () => {
      let stale: { execute(query: ReturnType<typeof sql>): Promise<unknown> } | undefined;
      await transactionKeepingFailure(db, async (tx) => {
        stale = tx;
      });
      const outcome = await transactionKeepingFailure(db, async () => {
        await stale?.execute(sql`INSERT INTO marks VALUES ('stale')`);
      }).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(TransactionClientMisuseError);
      expect((outcome as TransactionClientMisuseError).misuse).toBe(CLIENT_MISUSE.afterEnd);
      expect((outcome as TransactionClientMisuseError).queryError).toBeInstanceOf(DrizzleQueryError);
      expect((await pool.query('SELECT name FROM marks')).rows).toEqual([]);
    });

    it("withTenant on a tx kept past its transaction: TransactionClientMisuseError, not drizzle's wrapper", async () => {
      let stale: Parameters<typeof withTenant>[0] | undefined;
      await transactionKeepingFailure(db, async (tx) => {
        stale = tx;
      });
      const outcome = await withTenant(stale as Parameters<typeof withTenant>[0], 'tenant-a').catch(
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(TransactionClientMisuseError);
      expect((outcome as TransactionClientMisuseError).queryError?.cause).toBe(outcome);
    });

    it("a server error through tx is not the package's: drizzle's DrizzleQueryError with the server error in cause", async () => {
      const outcome = await transactionKeepingFailure(db, async (tx) => {
        await tx.execute(sql`SELECT 1 / 0`);
      }).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(DrizzleQueryError);
      expect(((outcome as DrizzleQueryError).cause as { code?: string } | undefined)?.code).toBe('22012');
    });

    it.each([
      ["drizzle's error", (error: unknown) => error],
      ['the refusal itself', (error: unknown) => (error as Error).cause],
    ])("the caller's own wrapper around %s is thrown as it is", async (_name, wrapped) => {
      let own: Error | undefined;
      const outcome = await transactionKeepingFailure(
        db,
        async (tx) => {
          try {
            await refusedSet(tx);
          } catch (error) {
            own = new Error('touch failed', { cause: wrapped(error) });
            throw own;
          }
        },
        { transactionPooler: true },
      ).catch((error: unknown) => error);
      expect(own).toBeDefined();
      expect(outcome).toBe(own);
    });

    it('a DrizzleQueryError around an error the package did not throw from a query is thrown as it is', async () => {
      const foreign = new DrizzleQueryError(
        'SELECT 1',
        [],
        new PoolerIncompatibleError(['made by the work']),
      );
      const outcome = await transactionKeepingFailure(db, async () => {
        throw foreign;
      }).catch((error: unknown) => error);
      expect(outcome).toBe(foreign);
    });
  },
);
