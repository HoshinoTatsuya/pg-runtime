'use strict';
/**
 * Measuring transaction overhead: what `transactionKeepingFailure` and its options cost on top of
 * drizzle's `db.transaction` on the same work (one INSERT), at 1, 10 and 50 concurrent callers.
 *
 * Run against the repository's own build and devDependencies:
 *   pnpm build && scripts/with-postgres.sh node bench/capacity.cjs
 * or against one of the repro lines (drizzle-orm 0.45.4 or 1.0.0-rc.6 with pg 8.23.1 and the package
 * unpacked by `sh repro/run.sh`):
 *   BENCH_LINE=repro/lines/drizzle-0.45 scripts/with-postgres.sh node bench/capacity.cjs
 *
 * Method, so that one noisy cell cannot pass for a difference between variants:
 *  - BENCH_ROUNDS rounds (default 5); every round measures every variant at every concurrency;
 *    BENCH_FIRST_ROUND (default 1) numbers them, so that rounds can run as separate processes
 *    (one at a time, never two at once) and still get their own orders;
 *  - within a round the variants run in a different order at each concurrency (a shuffle seeded by
 *    the round and the concurrency, printed), so autovacuum, checkpoints and thermal throttling do
 *    not always land on the same variant;
 *  - a cell is BENCH_CELL_SECONDS of transactions (default 30) after 2 s of warm-up, on an emptied
 *    table (TRUNCATE before every cell, outside the measured time);
 *  - the summary gives, per cell, the median over the rounds and the lowest and highest round.
 *    `node bench/capacity.cjs --summary <output>...` prints the same summary over the rounds of
 *    saved outputs (every output must come from the same versions and conditions: it checks the
 *    header lines).
 *
 * Postgres is connected directly, without a pooler, also for the `transactionPooler` rows: those
 * rows measure the package's own work (the text filter, the state snapshots), not PgBouncer.
 */
const { createRequire } = require('node:module');
const { existsSync, readFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { performance } = require('node:perf_hooks');

const SUMMARY_ONLY = process.argv[2] === '--summary';
const LINE = process.env.BENCH_LINE === undefined ? undefined : resolve(process.env.BENCH_LINE);
const load = LINE === undefined ? require : createRequire(join(LINE, 'package.json'));

const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 5);
const FIRST_ROUND = Number(process.env.BENCH_FIRST_ROUND ?? 1);
const CELL_SECONDS = Number(process.env.BENCH_CELL_SECONDS ?? 30);
const WARMUP_SECONDS = 2;
const CONCURRENCY = [1, 10, 50];
const LABELS = {
  baseline: 'drizzle db.transaction (baseline)',
  wrapper: 'transactionKeepingFailure',
  timeouts: 'transactionKeepingFailure + 3 timeouts',
  pooler: 'transactionKeepingFailure + transactionPooler',
  filterOnly: 'transactionKeepingFailure + transactionPooler without the check',
  resetDefaults: 'resetSession, pool with connect: defaults',
  resetConnect: 'resetSession, pool with connect: connect',
};

/** The version of an installed package, found from its resolved entry point. */
function versionOf(name) {
  let dir = dirname(load.resolve(name));
  while (dir !== dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8'));
      if (parsed.name === name) {
        return parsed.version;
      }
    }
    dir = dirname(dir);
  }
  return 'unknown';
}

/** mulberry32: a small seeded generator, so the order of a round can be reproduced. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(items, seed) {
  const random = seeded(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const pct = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
const median = (values) => pct(values, 50);

/** Transactions for `seconds`, `concurrency` callers at once; throughput and latency percentiles. */
async function measure(concurrency, seconds, body) {
  const latencies = [];
  const deadline = performance.now() + seconds * 1000;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() < deadline) {
        const t0 = performance.now();
        await body();
        latencies.push(performance.now() - t0);
      }
    }),
  );
  const elapsed = (performance.now() - started) / 1000;
  return { tps: latencies.length / elapsed, p50: pct(latencies, 50), p99: pct(latencies, 99), count: latencies.length };
}

/** Per cell (concurrency and variant): the median over the rounds, the lowest and highest round. */
function printSummary(results) {
  console.log('# summary: transactions per second, median of the rounds [lowest-highest round]; median p50 latency');
  for (const concurrency of CONCURRENCY) {
    console.log(`## concurrency ${concurrency}, pool 10`);
    for (const label of Object.values(LABELS)) {
      const cells = results.get(`${concurrency}\u0000${label}`) ?? [];
      if (cells.length === 0) {
        throw new Error(`no rounds for "${label}" at concurrency ${concurrency}`);
      }
      const tps = cells.map((cell) => cell.tps);
      console.log(
        `${label}: ${Math.round(median(tps))}/s [${Math.round(Math.min(...tps))}-${Math.round(Math.max(...tps))}], ` +
          `p50 ${median(cells.map((cell) => cell.p50)).toFixed(2)} ms, ${cells.length} rounds`,
      );
    }
  }
}

/** The summary over saved outputs: their rounds must be distinct and their version lines equal. */
function summarize(files) {
  const results = new Map();
  const headers = new Set();
  const rounds = new Set();
  for (const file of files) {
    let concurrency;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.startsWith('# Node.js ')) {
        headers.add(line);
      }
      const round = /^## round (\d+), concurrency (\d+):/.exec(line);
      if (round !== null) {
        if (rounds.has(`${round[1]}/${round[2]}`)) {
          throw new Error(`${file}: round ${round[1]} at concurrency ${round[2]} appears twice`);
        }
        rounds.add(`${round[1]}/${round[2]}`);
        concurrency = Number(round[2]);
        continue;
      }
      const cell = /^(.+): (\d+)\/s, p50 ([\d.]+) ms, p99 ([\d.]+) ms, (\d+) transactions$/.exec(line);
      if (cell !== null && concurrency !== undefined) {
        const key = `${concurrency}\u0000${cell[1]}`;
        results.set(key, [...(results.get(key) ?? []), { tps: Number(cell[2]), p50: Number(cell[3]) }]);
      }
    }
  }
  if (headers.size !== 1) {
    throw new Error(`the outputs come from different versions or conditions:\n${[...headers].join('\n')}`);
  }
  console.log([...headers][0]);
  console.log(`# ${files.length} outputs, rounds ${[...new Set([...rounds].map((r) => r.split('/')[0]))].join(', ')}`);
  printSummary(results);
}

async function main() {
  if (SUMMARY_ONLY) {
    summarize(process.argv.slice(3));
    return;
  }
  const { drizzle } = load('drizzle-orm/node-postgres');
  const { sql } = load('drizzle-orm');
  const { Pool } = load('pg');
  const { transactionKeepingFailure } =
    LINE === undefined ? require('../dist/index.js') : load('@hoshinotatsuya/pg-runtime');
  const url = process.env.PG_TEST_URL;
  if (!url) {
    throw new Error('PG_TEST_URL is not set: run through scripts/with-postgres.sh');
  }
  const pool = new Pool({ connectionString: url, max: 10 });
  const db = drizzle({ client: pool });
  // A pool on which the application sets parameters on connect: session cleanup
  // (`resetSession`) to the defaults and to the state after connect runs on it.
  const connectPool = new Pool({ connectionString: url, max: 10 });
  connectPool.on('connect', (client) => {
    client.query("SET search_path TO public; SET TIME ZONE 'UTC'; SET application_name = 'bench'").catch(() => undefined);
  });
  const connectDb = drizzle({ client: connectPool });
  const server = (await pool.query('SHOW server_version')).rows[0].server_version;
  console.log(
    `# Node.js ${process.versions.node}, drizzle-orm ${versionOf('drizzle-orm')}, pg ${versionOf('pg')}, ` +
      `@hoshinotatsuya/pg-runtime ${LINE === undefined ? `${require('../package.json').version} (dist)` : versionOf('@hoshinotatsuya/pg-runtime')}, ` +
      `Postgres ${server}, connected directly (no pooler)`,
  );
  console.log(
    `# rounds ${FIRST_ROUND}-${FIRST_ROUND + ROUNDS - 1}, ${CELL_SECONDS} s per cell after ${WARMUP_SECONDS} s of warm-up, pool max 10`,
  );
  await pool.query('DROP TABLE IF EXISTS bench_rows; CREATE TABLE bench_rows (id bigserial PRIMARY KEY, v int)');
  const work = async (tx) => {
    await tx.execute(sql`INSERT INTO bench_rows (v) VALUES (1)`);
  };
  const variants = [
    [LABELS.baseline, () => db.transaction(work)],
    [LABELS.wrapper, () => transactionKeepingFailure(db, work)],
    [
      LABELS.timeouts,
      () =>
        transactionKeepingFailure(db, work, {
          lockTimeoutMs: 2_000,
          statementTimeoutMs: 30_000,
          idleInTransactionTimeoutMs: 60_000,
        }),
    ],
    // The text filter and the server connection state check (the snapshot in the same message as
    // BEGIN and COMMIT, without extra round trips), measured without a pooler in front.
    [LABELS.pooler, () => transactionKeepingFailure(db, work, { transactionPooler: true })],
    [
      LABELS.filterOnly,
      () => transactionKeepingFailure(db, work, { transactionPooler: true, sessionStateCheck: false }),
    ],
    // Session cleanup: to the defaults (`RESET ALL` and the rest in one
    // query) and to the state after connect (the same + restoring the snapshot,
    // the snapshot is taken once per connection in the same message as BEGIN).
    [LABELS.resetDefaults, () => transactionKeepingFailure(connectDb, work, { resetSession: true, sessionBaseline: 'defaults' })],
    [LABELS.resetConnect, () => transactionKeepingFailure(connectDb, work, { resetSession: true })],
  ];
  const results = new Map();
  for (let round = FIRST_ROUND; round < FIRST_ROUND + ROUNDS; round++) {
    for (const concurrency of CONCURRENCY) {
      const order = shuffled(variants, round * 1000 + concurrency);
      console.log(`## round ${round}, concurrency ${concurrency}: ${order.map(([label]) => variants.findIndex(([l]) => l === label) + 1).join(' ')}`);
      for (const [label, body] of order) {
        await pool.query('TRUNCATE bench_rows');
        await measure(concurrency, WARMUP_SECONDS, body);
        const cell = await measure(concurrency, CELL_SECONDS, body);
        const key = `${concurrency}\u0000${label}`;
        results.set(key, [...(results.get(key) ?? []), cell]);
        console.log(
          `${label}: ${Math.round(cell.tps)}/s, p50 ${cell.p50.toFixed(2)} ms, p99 ${cell.p99.toFixed(2)} ms, ${cell.count} transactions`,
        );
      }
    }
  }
  console.log('');
  printSummary(results);
  await pool.end();
  await connectPool.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
