// 1. A failed BEGIN. drizzle-orm 0.45 sends BEGIN before its try block, so when BEGIN fails the
// connection is never released: after `max` such failures every database call waits forever.
// Here BEGIN is never answered (the proxy swallows it, like a stalled network) and pg's own
// query_timeout turns that into an error, exactly what the README recommends to configure.
import { describeError, freshDatabase, main, report, requiredEnv, settleWithin } from './lib/harness.mjs';
import { startPgProxy, targetOf } from './lib/pg-proxy.mjs';

const MAX = 10;
const QUERY_TIMEOUT_MS = 500;
const WAIT_MS = 3_000;

await main(
  import.meta.url,
  `[1] A failed BEGIN: ${MAX} failures on a pool of max ${MAX}, then one more query`,
  async (ctx) => {
    const { drizzle, sql, pg, runtime } = ctx;
    const url = await freshDatabase(pg, `repro_begin_${ctx.line.replace('.', '_')}`);
    const proxy = await startPgProxy(targetOf(requiredEnv('REPRO_PG_URL')));

    const attempt = async (transaction) => {
      const pool = new pg.Pool({
        connectionString: proxy.urlFor(url),
        max: MAX,
        query_timeout: QUERY_TIMEOUT_MS,
      });
      const db = drizzle({ client: pool });
      proxy.state.swallowBegin = true;
      const outcomes = await Promise.allSettled(
        Array.from({ length: MAX }, () => transaction(db, async (tx) => tx.execute(sql`SELECT 1`))),
      );
      proxy.state.swallowBegin = false;
      const failed = outcomes.filter((o) => o.status === 'rejected');
      const checkedOut = pool.totalCount - pool.idleCount;
      const eleventh = await settleWithin(WAIT_MS, db.execute(sql`SELECT 1 AS ok`));
      return { failed: failed.length, firstError: failed[0]?.reason, checkedOut, eleventh, pool };
    };

    const before = await attempt((db, work) => db.transaction(work));
    const hangs = ctx.line === '0.45';
    report(
      'BEFORE',
      `drizzle db.transaction x${MAX}, every BEGIN unanswered (query_timeout ${QUERY_TIMEOUT_MS} ms)`,
      `${before.failed}/${MAX} failed (${describeError(before.firstError)}); connections still checked out: ${before.checkedOut}/${MAX}`,
      before.failed === MAX && before.checkedOut === (hangs ? MAX : 0),
    );
    report(
      'BEFORE',
      `then one plain query, db.execute(SELECT 1), with the network healthy again`,
      before.eleventh.settled
        ? `answered${before.eleventh.error ? ` with an error: ${describeError(before.eleventh.error)}` : ': ok'}`
        : `still waiting after ${WAIT_MS} ms (waiting for a connection: ${before.pool.waitingCount})`,
      hangs ? !before.eleventh.settled : before.eleventh.settled && !before.eleventh.error,
    );

    const after = await attempt((db, work) => runtime.transactionKeepingFailure(db, work));
    report(
      'AFTER',
      `transactionKeepingFailure x${MAX}, the same unanswered BEGINs`,
      `${after.failed}/${MAX} failed (${describeError(after.firstError)}); connections still checked out: ${after.checkedOut}/${MAX}`,
      after.failed === MAX && after.checkedOut === 0,
    );
    report(
      'AFTER',
      `then one plain query, db.execute(SELECT 1)`,
      after.eleventh.settled
        ? `answered${after.eleventh.error ? ` with an error: ${describeError(after.eleventh.error)}` : ': ok'}`
        : `still waiting after ${WAIT_MS} ms`,
      after.eleventh.settled && !after.eleventh.error,
    );
    report(
      'PROXY',
      'BEGINs swallowed by the proxy (the fault really happened on both sides)',
      `${proxy.state.swallowedBegins}`,
      proxy.state.swallowedBegins === 2 * MAX,
    );
  },
);
