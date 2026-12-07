// 3. The connection is lost after COMMIT was sent. The proxy delivers COMMIT, the server executes it
// and answers, and the connection is closed before the answer reaches the client. The row IS stored,
// but drizzle reports an ordinary failure: a caller that retries on failure writes it twice.
// The honest answer is "outcome unknown": the client cannot know whether COMMIT ran.
import { describeError, freshDatabase, main, report, requiredEnv } from './lib/harness.mjs';
import { startPgProxy, targetOf } from './lib/pg-proxy.mjs';

await main(import.meta.url, '[3] The connection is lost after COMMIT was sent', async (ctx) => {
  const { drizzle, sql, pg, runtime } = ctx;
  const url = await freshDatabase(pg, `repro_lost_${ctx.line.replace('.', '_')}`);
  const direct = new pg.Pool({ connectionString: url, max: 1 });
  await direct.query('CREATE TABLE payments (id text PRIMARY KEY)');
  const stored = async (id) => (await direct.query('SELECT 1 FROM payments WHERE id = $1', [id])).rowCount;
  const proxy = await startPgProxy(targetOf(requiredEnv('REPRO_PG_URL')));

  const work = (id) => async (tx) => {
    await tx.execute(sql`INSERT INTO payments VALUES (${id})`);
    proxy.state.commitsToCut = 1;
  };

  const beforePool = new pg.Pool({ connectionString: proxy.urlFor(url), max: 1 });
  // drizzle 0.45 attaches no 'error' listener to the connection it checks out, so the break would
  // crash this process with an unhandled 'error' event (the README's fourth row). The listener lets
  // the script show what the CALLER receives; it does not change what db.transaction returns.
  beforePool.on('connect', (client) => client.on('error', () => undefined));
  const before = await drizzle({ client: beforePool })
    .transaction(work('before'))
    .then(
      () => ({}),
      (error) => ({ error }),
    );
  const beforeReply = proxy.state.undeliveredReplies.at(-1);
  const beforeRows = await stored('before');
  report(
    'BEFORE',
    "drizzle db.transaction: INSERT, COMMIT executed, the server's answer lost",
    `${before.error ? `rejected: ${describeError(before.error)}` : 'resolved'}; outcome-unknown error: ${before.error instanceof runtime.CommitOutcomeUnknownError ? 'yes' : 'no'}; server answered COMMIT with "${beforeReply}"; rows stored: ${beforeRows}`,
    before.error !== undefined &&
      !(before.error instanceof runtime.CommitOutcomeUnknownError) &&
      beforeReply === 'COMMIT' &&
      beforeRows === 1,
  );

  const afterPool = new pg.Pool({ connectionString: proxy.urlFor(url), max: 1 });
  const after = await runtime.transactionKeepingFailure(drizzle({ client: afterPool }), work('after')).then(
    () => ({}),
    (error) => ({ error }),
  );
  const afterReply = proxy.state.undeliveredReplies.at(-1);
  const afterRows = await stored('after');
  report(
    'AFTER',
    'transactionKeepingFailure, the same break',
    `${after.error ? `rejected: ${describeError(after.error)}` : 'resolved'}; server answered COMMIT with "${afterReply}"; rows stored: ${afterRows}`,
    after.error instanceof runtime.CommitOutcomeUnknownError && afterReply === 'COMMIT' && afterRows === 1,
  );
  const stats = runtime.poolStats(afterPool);
  report(
    'AFTER',
    'the pool afterwards (the broken connection is gone)',
    `total: ${stats.total}, checked out: ${stats.inUse}`,
    stats.inUse === 0,
  );
  report(
    'PROXY',
    'COMMITs whose answer was cut (the fault really happened on both sides)',
    `${proxy.state.undeliveredReplies.length}`,
    proxy.state.undeliveredReplies.length === 2,
  );
});
