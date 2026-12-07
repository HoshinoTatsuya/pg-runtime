// 6. drizzle-orm 1.0's own Postgres driver, drizzle-orm/postgres (not node-postgres). This package does
// not support it; the script shows what its db.transaction does on the three rows that remain on
// node-postgres in 1.0: a COMMIT answered with ROLLBACK, a nested call (and a plain query on the pool
// inside the transaction, the case of drizzle issue #1687), and a lost COMMIT answer. drizzle-orm 0.45
// has no such driver: on that line there is nothing to run.
import { describeError, freshDatabase, main, report, requiredEnv, settleWithin } from './lib/harness.mjs';
import { startPgProxy, targetOf } from './lib/pg-proxy.mjs';

await main(
  import.meta.url,
  "[6] drizzle-orm 1.0's own driver, drizzle-orm/postgres (not supported here)",
  async (ctx) => {
    if (ctx.line === '0.45') {
      console.log('  (drizzle-orm 0.45 has no drizzle-orm/postgres driver: nothing to run on this line)');
      return;
    }
    const { sql, pg } = ctx;
    const { drizzle } = ctx.load('drizzle-orm/postgres');
    const url = await freshDatabase(pg, 'repro_driver_1_0');
    const direct = new pg.Pool({ connectionString: url, max: 1 });
    await direct.query('CREATE TABLE orders (id text PRIMARY KEY)');
    const stored = async (id) => (await direct.query('SELECT 1 FROM orders WHERE id = $1', [id])).rowCount;
    // acquireTimeoutMillis: 0 waits for a connection without a limit, as pg-pool does by default: a refusal
    // below comes from the driver's guard, not from a timeout.
    const db = drizzle({ connection: { url, max: 2, acquireTimeoutMillis: 0 } });

    const swallowed = await settleWithin(
      3000,
      db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO orders VALUES ('swallowed')`);
        await Promise.resolve(tx.execute(sql`SELECT 1 / 0`)).catch(() => undefined);
        return 'order placed';
      }),
    );
    const swallowedRows = await stored('swallowed');
    report(
      'DRIVER',
      'db.transaction: INSERT, then a failed statement that the work catches (COMMIT is answered with ROLLBACK)',
      `${swallowed.error ? `rejected: ${describeError(swallowed.error)}` : `resolved with "${swallowed.value}"`}; rows stored: ${swallowedRows}`,
      swallowed.settled && swallowed.error !== undefined && swallowedRows === 0,
    );

    const nested = await settleWithin(
      3000,
      Promise.allSettled(
        [1, 2].map((n) =>
          db.transaction(async () => db.transaction(async (tx) => tx.execute(sql`SELECT ${n}`))),
        ),
      ),
    );
    const nestedRejected = nested.settled ? nested.value.filter((o) => o.status === 'rejected').length : 0;
    report(
      'DRIVER',
      'db.transaction calling db.transaction inside, 2 callers at once on max: 2',
      nested.settled
        ? `${nestedRejected}/2 rejected at once (${String(nested.value[0]?.reason?.message).slice(0, 72)}…)`
        : 'none settled after 3000 ms',
      nested.settled && nestedRejected === 2,
    );

    const plain = await settleWithin(
      3000,
      db.transaction(async () => db.execute(sql`SELECT 1`)),
    );
    report(
      'DRIVER',
      'a plain db.execute on the pool inside db.transaction',
      plain.settled
        ? plain.error
          ? `rejected at once: ${describeError(plain.error).slice(0, 88)}…)`
          : 'resolved'
        : 'still waiting after 3000 ms',
      plain.settled && plain.error !== undefined,
    );

    const proxy = await startPgProxy(targetOf(requiredEnv('REPRO_PG_URL')));
    try {
      const viaProxy = drizzle({ connection: { url: proxy.urlFor(url), max: 1 } });
      await viaProxy.execute(sql`SELECT 1`);
      const lost = await settleWithin(
        10_000,
        viaProxy.transaction(async (tx) => {
          await tx.execute(sql`INSERT INTO orders VALUES ('lost')`);
          proxy.state.commitsToCut = 1;
        }),
      );
      const reply = proxy.state.undeliveredReplies.at(-1);
      const lostRows = await stored('lost');
      report(
        'DRIVER',
        "db.transaction: INSERT, COMMIT executed, the server's answer lost",
        `${lost.settled ? (lost.error ? `rejected: ${describeError(lost.error)}` : 'resolved') : 'still waiting after 10000 ms'}; server answered COMMIT with "${reply}"; rows stored: ${lostRows}`,
        lost.settled && lost.error !== undefined && reply === 'COMMIT' && lostRows === 1,
      );
    } finally {
      await proxy.close();
    }
  },
);
