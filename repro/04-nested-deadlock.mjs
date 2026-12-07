// 4. A nested call on the same pool. A function that opens its own transaction is called from inside
// another transaction with the same `db` (an audit helper, a service method reused by another one).
// The inner db.transaction asks the pool for a SECOND connection while the outer one holds the first.
// With as many concurrent callers as the pool has connections, every caller holds one and waits for
// another: the pool deadlocks, and nothing ever times out unless connectionTimeoutMillis is set.
import { describeError, freshDatabase, main, report, settleWithin } from './lib/harness.mjs';

const MAX = 5;
const WAIT_MS = 3_000;

await main(
  import.meta.url,
  `[4] Nested transaction on the same pool, ${MAX} concurrent callers, pool max ${MAX}`,
  async (ctx) => {
    const { drizzle, sql, pg, runtime } = ctx;
    const url = await freshDatabase(pg, `repro_nested_${ctx.line.replace('.', '_')}`);
    const setup = new pg.Pool({ connectionString: url, max: 1 });
    await setup.query('CREATE TABLE audit (n int)');

    const callers = (run) => Promise.allSettled(Array.from({ length: MAX }, (_, n) => run(n)));

    const beforePool = new pg.Pool({ connectionString: url, max: MAX });
    const beforeDb = drizzle({ client: beforePool });
    const audit = (n) =>
      beforeDb.transaction(async (inner) => inner.execute(sql`INSERT INTO audit VALUES (${n})`));
    const before = await settleWithin(
      WAIT_MS,
      callers((n) => beforeDb.transaction(async () => audit(n))),
    );
    report(
      'BEFORE',
      `drizzle db.transaction calling db.transaction inside, ${MAX} callers at once`,
      before.settled
        ? 'all callers settled'
        : `none of ${MAX} settled after ${WAIT_MS} ms; connections checked out: ${beforePool.totalCount - beforePool.idleCount}/${MAX}, callers waiting for a connection: ${beforePool.waitingCount}`,
      !before.settled && beforePool.waitingCount === MAX,
    );

    const afterPool = new pg.Pool({ connectionString: url, max: MAX });
    const afterDb = drizzle({ client: afterPool });
    const refused = await settleWithin(
      WAIT_MS,
      callers((n) =>
        runtime.transactionKeepingFailure(afterDb, async () =>
          runtime.transactionKeepingFailure(afterDb, async (inner) =>
            inner.execute(sql`INSERT INTO audit VALUES (${n})`),
          ),
        ),
      ),
    );
    const refusedErrors = refused.settled
      ? refused.value.filter((o) => o.status === 'rejected').map((o) => o.reason)
      : [];
    report(
      'AFTER',
      'transactionKeepingFailure inside transactionKeepingFailure (default nested: refuse)',
      refused.settled
        ? `${refusedErrors.length}/${MAX} rejected at once (${describeError(refusedErrors[0])}); checked out afterwards: ${afterPool.totalCount - afterPool.idleCount}`
        : `none settled after ${WAIT_MS} ms`,
      refused.settled &&
        refusedErrors.length === MAX &&
        refusedErrors.every((e) => e instanceof runtime.NestedTransactionError) &&
        afterPool.totalCount - afterPool.idleCount === 0,
    );

    const savepoint = await settleWithin(
      WAIT_MS,
      callers((n) =>
        runtime.transactionKeepingFailure(afterDb, async () =>
          runtime.transactionKeepingFailure(
            afterDb,
            async (inner) => inner.execute(sql`INSERT INTO audit VALUES (${n})`),
            { nested: runtime.NESTED_TRANSACTION.savepoint },
          ),
        ),
      ),
    );
    const audited = (await setup.query('SELECT count(*)::int AS n FROM audit')).rows[0].n;
    report(
      'AFTER',
      "the same with { nested: 'savepoint' }: the inner call becomes a SAVEPOINT on the outer connection",
      savepoint.settled
        ? `${savepoint.value.filter((o) => o.status === 'fulfilled').length}/${MAX} committed; audit rows: ${audited}`
        : `none settled after ${WAIT_MS} ms`,
      savepoint.settled && savepoint.value.every((o) => o.status === 'fulfilled') && audited === MAX,
    );
  },
);
