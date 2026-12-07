// 2. COMMIT answered with ROLLBACK. The work inserts a row, then a statement fails and the work
// catches that failure (a "best effort" step, a logging insert, a duplicate key it means to ignore).
// The transaction is now aborted, so Postgres answers COMMIT with ROLLBACK, not with an error.
// drizzle does not read COMMIT's command tag: db.transaction resolves as if the row were stored.
import { describeError, freshDatabase, main, report } from './lib/harness.mjs';

await main(
  import.meta.url,
  '[2] COMMIT answered with ROLLBACK after the work swallowed a failed statement',
  async (ctx) => {
    const { drizzle, sql, pg, runtime } = ctx;
    const url = await freshDatabase(pg, `repro_commit_${ctx.line.replace('.', '_')}`);
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    const db = drizzle({ client: pool });
    await db.execute(sql`CREATE TABLE orders (id text PRIMARY KEY)`);
    const stored = async (id) => (await pool.query('SELECT 1 FROM orders WHERE id = $1', [id])).rowCount;

    const work = (id) => async (tx) => {
      await tx.execute(sql`INSERT INTO orders VALUES (${id})`);
      // Swallowed failure: from here on the transaction is aborted.
      await Promise.resolve(tx.execute(sql`SELECT 1 / 0`)).catch(() => undefined);
      return `order ${id} placed`;
    };

    const before = await db.transaction(work('before')).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const beforeRows = await stored('before');
    report(
      'BEFORE',
      'drizzle db.transaction: INSERT, then a failed statement that the work catches',
      `${before.error ? `rejected: ${describeError(before.error)}` : `resolved with "${before.value}"`}; rows stored: ${beforeRows}`,
      before.error === undefined && beforeRows === 0,
    );

    const after = await runtime.transactionKeepingFailure(db, work('after')).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const afterRows = await stored('after');
    report(
      'AFTER',
      'transactionKeepingFailure, the same work',
      `${after.error ? `rejected: ${describeError(after.error)}` : `resolved with "${after.value}"`}; rows stored: ${afterRows}`,
      after.error instanceof runtime.CommitRolledBackError && afterRows === 0,
    );
    const stats = runtime.poolStats(pool);
    report(
      'AFTER',
      'the pool afterwards',
      `checked out: ${stats.inUse}, idle: ${stats.idle}`,
      stats.inUse === 0,
    );
  },
);
