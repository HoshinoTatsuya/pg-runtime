'use strict';
/**
 * Measuring transaction overhead. Run:
 * `pnpm build && scripts/with-postgres.sh node bench/capacity.cjs`.
 *
 * Compared with drizzle's `db.transaction` on the same work (one
 * INSERT): what the library costs on top of it, at what concurrency, and what
 * the transaction timeouts cost.
 */
const { performance } = require('node:perf_hooks');
const { drizzle } = require('drizzle-orm/node-postgres');
const { sql } = require('drizzle-orm');
const { Pool } = require('pg');
const { transactionKeepingFailure } = require('../dist/index.js');

const pct = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};

async function measure(concurrency, total, body) {
  const latencies = [];
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < total) {
        next++;
        const t0 = performance.now();
        await body();
        latencies.push(performance.now() - t0);
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  return `${Math.round(total / seconds)}/s, p50 ${pct(latencies, 50).toFixed(2)} ms, p99 ${pct(latencies, 99).toFixed(2)} ms`;
}

async function main() {
  const url = process.env.PG_TEST_URL;
  if (!url) {
    throw new Error('PG_TEST_URL is not set: run through scripts/with-postgres.sh');
  }
  const pool = new Pool({ connectionString: url, max: 10 });
  const db = drizzle(pool);
  // A pool on which the application sets parameters on connect: session cleanup
  // (`resetSession`) to the defaults and to the state after connect runs on it.
  const connectPool = new Pool({ connectionString: url, max: 10 });
  connectPool.on('connect', (client) => {
    client.query("SET search_path TO public; SET TIME ZONE 'UTC'; SET application_name = 'bench'").catch(() => undefined);
  });
  const connectDb = drizzle(connectPool);
  await pool.query('DROP TABLE IF EXISTS bench_rows; CREATE TABLE bench_rows (id bigserial PRIMARY KEY, v int)');
  const work = async (tx) => {
    await tx.execute(sql`INSERT INTO bench_rows (v) VALUES (1)`);
  };
  const variants = [
    ['drizzle db.transaction (baseline)', () => db.transaction(work)],
    ['transactionKeepingFailure', () => transactionKeepingFailure(db, work)],
    [
      'transactionKeepingFailure + 3 timeouts',
      () =>
        transactionKeepingFailure(db, work, {
          lockTimeoutMs: 2_000,
          statementTimeoutMs: 30_000,
          idleInTransactionTimeoutMs: 60_000,
        }),
    ],
    // Behind a pooler: the text filter and the server connection state check
    // (the snapshot in the same message as BEGIN and COMMIT, without extra round trips).
    ['transactionKeepingFailure + transactionPooler', () => transactionKeepingFailure(db, work, { transactionPooler: true })],
    [
      'transactionKeepingFailure + transactionPooler without the check',
      () => transactionKeepingFailure(db, work, { transactionPooler: true, sessionStateCheck: false }),
    ],
    // Session cleanup: to the defaults (`RESET ALL` and the rest in one
    // query) and to the state after connect (the same + restoring the snapshot,
    // the snapshot is taken once per connection in the same message as BEGIN).
    ['resetSession, pool with connect: defaults', () => transactionKeepingFailure(connectDb, work, { resetSession: true, sessionBaseline: 'defaults' })],
    ['resetSession, pool with connect: connect', () => transactionKeepingFailure(connectDb, work, { resetSession: true })],
  ];
  for (const concurrency of [1, 10, 50]) {
    console.log(`## concurrency ${concurrency}, pool 10`);
    for (const [label, body] of variants) {
      await measure(concurrency, 500, body);
      console.log(`${label}: ${await measure(concurrency, 3_000, body)}`);
    }
  }
  await pool.end();
  await connectPool.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
