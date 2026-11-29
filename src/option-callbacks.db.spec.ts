import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { NESTED_TRANSACTION } from './constants/nested-transaction.constant';
import { createTestDatabase } from './testing/test-database';
import { withinSeconds } from './testing/within-seconds';
import { TransactionCallbackError } from './transaction-callback.error';
import { transactionKeepingFailure } from './transaction-keeping-failure';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

jest.setTimeout(30_000);

/**
 * The option callbacks (`retry.when`, `wrapFailure`) threw: what goes out is a refusal
 * naming the callback, with the original attempt failure in `cause`, not a bare error
 * of the callback without WHAT failed; the attempt observer is called.
 */
describeDb('transaction option callbacks throw [requires PG_TEST_URL]', () => {
  let database: { url: string; drop(): Promise<void> };
  let pool: Pool;

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string);
    pool = new Pool({ connectionString: database.url, max: 1 });
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it('retry.when threw: TransactionCallbackError (retry.when), the work failure in cause, attemptFailed called, connection healthy', async () => {
    const workError = new Error('work failure');
    const callbackError = new Error('when is broken');
    const failed: Array<[number, boolean, unknown]> = [];
    const failure = await withinSeconds(
      5,
      transactionKeepingFailure(
        drizzle({ client: pool }),
        async () => {
          throw workError;
        },
        {
          retry: {
            attempts: 3,
            on: [],
            when: () => {
              throw callbackError;
            },
          },
          observer: {
            attemptFailed: ({ attempt, willRetry, error }) => failed.push([attempt, willRetry, error]),
          },
        },
      ),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TransactionCallbackError);
    expect((failure as TransactionCallbackError).callback).toBe('retry.when');
    expect((failure as TransactionCallbackError).callbackError).toBe(callbackError);
    expect((failure as Error).cause).toBe(workError);
    expect(failed).toEqual([[1, false, workError]]);
    expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
  });

  it.each([
    ['the outer transaction', false],
    ['a savepoint', true],
  ])(
    'wrapFailure threw (%s): TransactionCallbackError (wrapFailure), the work failure in cause',
    async (_name, nested) => {
      const workError = new Error('work failure');
      const callbackError = new Error('wrapFailure is broken');
      const wrapFailure = (): never => {
        throw callbackError;
      };
      const db = drizzle({ client: pool });
      const run = (): Promise<unknown> =>
        nested
          ? transactionKeepingFailure(db, () =>
              transactionKeepingFailure(
                db,
                async () => {
                  throw workError;
                },
                { nested: NESTED_TRANSACTION.savepoint, wrapFailure },
              ).catch((error: unknown) => ({ inner: error })),
            )
          : transactionKeepingFailure(
              db,
              async () => {
                throw workError;
              },
              { wrapFailure },
            ).catch((error: unknown) => ({ inner: error }));
      const { inner } = (await withinSeconds(5, run())) as { inner: unknown };
      expect(inner).toBeInstanceOf(TransactionCallbackError);
      expect((inner as TransactionCallbackError).callback).toBe('wrapFailure');
      expect((inner as TransactionCallbackError).callbackError).toBe(callbackError);
      expect((inner as Error).cause).toBe(workError);
      expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
    },
  );
});
