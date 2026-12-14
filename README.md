# @hoshinotatsuya/pg-runtime

[![npm](https://img.shields.io/npm/v/@hoshinotatsuya/pg-runtime.svg)](https://www.npmjs.com/package/@hoshinotatsuya/pg-runtime)
[![CI](https://github.com/HoshinoTatsuya/pg-runtime/actions/workflows/ci.yml/badge.svg)](https://github.com/HoshinoTatsuya/pg-runtime/actions/workflows/ci.yml)

[Russian version](README.ru.md) · [Changelog](CHANGELOG.md)

drizzle's `db.transaction` over node-postgres resolves a transaction that Postgres rolled back, and in drizzle-orm
0.45 a failed BEGIN also leaks the pool connection and a failed ROLLBACK puts a broken connection back into the pool;
`transactionKeepingFailure` runs the same `tx` work so that you get the real outcome and the connection is either
healthy or destroyed.

```sh
pnpm add @hoshinotatsuya/pg-runtime drizzle-orm pg
```

<!-- example: examples/replace-db-transaction.ts -->
```ts
import { transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

// query_timeout bounds BEGIN/COMMIT on a frozen network; drizzle({ client }) works on drizzle-orm 0.45 and 1.0.
export const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10, query_timeout: 10_000 });
export const db = drizzle({ client: pool });

// Where you had db.transaction(async (tx) => ...): the same tx, the original failure, a healthy pool.
export const transfer = (from: number, to: number, amount: number) =>
  transactionKeepingFailure(db, async (tx) => {
    await tx.execute(sql`UPDATE accounts SET balance = balance - ${amount} WHERE id = ${from}`);
    await tx.execute(sql`UPDATE accounts SET balance = balance + ${amount} WHERE id = ${to}`);
  });
```

## Why not X?

| Instead of pg-runtime | What it does better | What it leaves to you |
|---|---|---|
| drizzle's own `db.transaction` on node-postgres | no extra dependency; drizzle-orm 1.0 fixed four of the seven failure paths below | 0.45: all seven failure paths below; 1.0: a COMMIT answered with ROLLBACK resolves as success (a drizzle issue, #6572); a COMMIT whose answer was lost is an ordinary error (true of any client that only waits for COMMIT's answer); a nested call on the same pool waits for a second connection (a usage mistake that drizzle does not report, #1687) |
| `drizzle-orm/postgres`, the Postgres driver that ships inside drizzle-orm 1.0 (from 1.0.0-rc.6) | first-party; its `db.transaction` throws when COMMIT is answered with ROLLBACK, and by default (`txGuard`) refuses any use of the pool inside the transaction callback, a plain `db.select` included, which this package cannot see; the connection is released in `finally`. Checked on 1.0.0-rc.6 with a script against Postgres 17.11, not with this package's suite | a lost COMMIT answer is an ordinary error (checked: the server answered `COMMIT`, the row was stored); no session-state guard behind a transaction pooler, no `withTenant`, no advisory locks with a timeout, no retries. This package does **not** support that driver |
| hand-written `pool.connect()` + `BEGIN` / `COMMIT` / `ROLLBACK`, as in the [node-postgres docs](https://node-postgres.com/features/transactions) | no dependency, every line in your code | that example calls `client.release()` without an argument even after ROLLBACK failed (a truthy argument [destroys the client](https://node-postgres.com/apis/pool); without one pg-pool drops the client only if it already knows its socket is gone), attaches no `'error'` listener to the checked-out client and does not look at what COMMIT answered; you get a raw `PoolClient`, not a drizzle `tx` |
| the transaction API of another client: postgres.js, Kysely (Neon serverless and PGlite not checked) | both reject a COMMIT answered with ROLLBACK by default: postgres.js 4 (`TRANSACTION_ROLLED_BACK`, since 4.0.0) and Kysely 0.29.8 / 0.28.19 (`AbortedTransactionError`, which also discards a client whose ROLLBACK failed); postgres.js 3 rejects `sql.begin` when any query in it failed, even a caught one (read in their published source) | a lost COMMIT answer is an ordinary error there too; this package works only with a node-postgres `Pool` under drizzle-orm 0.45 or 1.0 |

### Why not `db.transaction`?

What drizzle's node-postgres `db.transaction` does on each line. Every row is checked on both lines by
[`src/drizzle-own-transaction.db.spec.ts`](src/drizzle-own-transaction.db.spec.ts) (the suite runs once against
each line; the `'error'` row by counting listeners, not by crashing the process) and was read in
`node-postgres/session.js` of the published package. That file of 0.45.4 is byte-identical to 0.45.2, the 0.45
devDependency here. The Upstream column is the state of the issues and pull requests on 2026-12-07.

| `db.transaction` | drizzle-orm 0.45.4 | drizzle-orm 1.0.0-rc.6 | Upstream | `transactionKeepingFailure` |
|---|---|---|---|---|
| a failed BEGIN | the connection is never returned to the pool: `max` such failures hang every database call | fixed: the connection is destroyed | issues [#6341](https://github.com/drizzle-team/drizzle-orm/issues/6341), [#6114](https://github.com/drizzle-team/drizzle-orm/issues/6114) (closed, fixed in 1.0.0-rc.5), [#6622](https://github.com/drizzle-team/drizzle-orm/issues/6622) (the destroy: fixed in 1.0.0-rc.6 per its release notes; the issue is still open); for 0.45: PRs [#6242](https://github.com/drizzle-team/drizzle-orm/pull/6242), [#6348](https://github.com/drizzle-team/drizzle-orm/pull/6348) (both open) | the connection is destroyed |
| a COMMIT failure followed by a failed ROLLBACK | the ROLLBACK failure is thrown, the COMMIT failure is lost | fixed: the COMMIT failure is thrown | 1.0.0-rc.5 release notes; for 0.45: PR [#6348](https://github.com/drizzle-team/drizzle-orm/pull/6348) (open) | the original failure, or `CommitOutcomeUnknownError` (next rows) |
| a connection whose ROLLBACK failed | goes back to the pool as healthy while its socket still looks open (for example after a client-side `query_timeout`); pg-pool drops it only if the client already knows its socket is gone | fixed: released with the error, the pool destroys it | issues [#6114](https://github.com/drizzle-team/drizzle-orm/issues/6114), [#6341](https://github.com/drizzle-team/drizzle-orm/issues/6341) (closed, fixed in 1.0.0-rc.5); for 0.45: PR [#6120](https://github.com/drizzle-team/drizzle-orm/pull/6120) (open) | destroyed |
| the server closes the session while the work waits (`idle_in_transaction_session_timeout`, failover) | no `'error'` listener on the checked-out client: the unhandled `'error'` event crashes the process | fixed while the transaction runs: a listener records the break; the client is held until the callback settles | issue [#6437](https://github.com/drizzle-team/drizzle-orm/issues/6437) (closed, fixed in 1.0.0-rc.5); the held client: [#6701](https://github.com/drizzle-team/drizzle-orm/issues/6701) (open) | `TransactionConnectionLostError` with the server's cause, once the work returns; until then the client is held here too (see [Limits](#guarantees--limits)) |
| COMMIT answered with ROLLBACK (the work caught a failed query) | resolves as success, nothing is stored | the same | issue [#6572](https://github.com/drizzle-team/drizzle-orm/issues/6572) (open), PR [#6574](https://github.com/drizzle-team/drizzle-orm/pull/6574) (open) | `CommitRolledBackError` |
| COMMIT's answer is lost (the connection breaks, or `query_timeout` fires on a slow COMMIT) | a plain failure | the same | not a drizzle defect: any client that only waits for COMMIT's answer reports it this way | `CommitOutcomeUnknownError`: "may be committed", never retried ([when COMMIT's answer is lost](#when-commits-answer-is-lost)) |
| a nested `db.transaction` on the same pool | waits for a second connection: with `max` concurrent callers the pool deadlocks | the same | issue [#1687](https://github.com/drizzle-team/drizzle-orm/issues/1687), closed on 2026-09-24 by the drizzle team as a driver-level pool deadlock: "Nothing can be done about it on drizzle side" | `NestedTransactionError`, or a savepoint on request |

On drizzle-orm 1.0 over node-postgres the last three rows remain. drizzle 1.0 also ships its own driver,
`drizzle-orm/postgres` (row above): there a COMMIT answered with ROLLBACK is an error and pool use inside a
transaction is refused, so of these rows only the lost COMMIT answer remains, and this package does not support it.

**Reproduce it yourself.** [`repro/`](repro/README.md) runs drizzle's `db.transaction` and
`transactionKeepingFailure` side by side on drizzle-orm 0.45.4 and 1.0.0-rc.6 against a real Postgres 17 and
PgBouncer: a failed BEGIN, COMMIT answered with ROLLBACK, a break after COMMIT, a nested call, a session `SET` behind
the pooler. One command: `sh repro/run.sh`; `REPRO_PG_IMAGE=postgres:19-alpine sh repro/run.sh` runs it on 19.

## What it does

- Runs the work in a transaction on its own pool connection and gives back the original failure; the connection
  returns healthy or is destroyed ([`transactionKeepingFailure`](#transactionkeepingfailuredb-work-options)).
- Tells apart "rolled back", "may be committed" and "connection lost" with dedicated errors ([Errors](#errors)).
- Transaction-scoped timeouts and settings in one query, retries on serialization failures and deadlocks, an
  `AbortSignal` ([Options](#options-transactionoptions)).
- RLS tenant context for the current transaction only ([`withTenant`](#withtenanttx-tenantid-setting--apptenant_id)).
- Transaction and session advisory locks with a timeout ([Advisory locks](#advisory-locks)).
- Guards for PgBouncer / Odyssey in transaction mode: session-level statements are refused before they are sent,
  server session changes are detected after the transaction ([Behind a transaction pooler](#behind-a-transaction-pooler)).
- Optional cleanup of session state before the connection returns to the pool
  ([Session state](#session-state-of-pool-connections)).
- Nested calls on the same pool are refused or become savepoints, never a pool deadlock
  ([Raw SQL and savepoints](#raw-sql-and-savepoints)).

Everything is tested against a real Postgres (15–19) and a real PgBouncer, on drizzle-orm 0.45 and 1.0.

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [API](#api): [`transactionKeepingFailure`](#transactionkeepingfailuredb-work-options),
  [`withTenant`](#withtenanttx-tenantid-setting--apptenant_id), [advisory locks](#advisory-locks),
  [session state](#session-state-of-pool-connections), [transaction pooler](#behind-a-transaction-pooler),
  [`poolStats`](#poolstatspool--db), [errors](#errors), [constants and types](#constants-and-types)
- [Guarantees & limits](#guarantees--limits) · [Cost](#cost) · [Compatibility](#compatibility) ·
  [Failure behavior](#failure-behavior) · [Testing & development](#testing--development)

## Requirements

```sh
pnpm add -D @types/pg
```

Peer dependencies: `drizzle-orm >=0.45.2 <0.46 || >=1.0.0-rc.6 <1.0.0-rc.7`, `pg ^8.18.0`, and optionally
`@types/pg >=8.15.0`. Node.js ≥ 24. The package is CommonJS with separate declarations for `import` (`.d.mts`) and
`require` (`.d.ts`), so it works from CommonJS and ESM projects (`node16`, `nodenext`, `bundler`).

| | drizzle-orm 0.45 (`>=0.45.2 <0.46`) | drizzle-orm 1.0 (`>=1.0.0-rc.6 <1.0.0-rc.7`) |
|---|---|---|
| building the database | `drizzle({ client: pool })` or `drizzle(pool)` | `drizzle({ client: pool })` only: `drizzle(pool)` treats the pool as a config object and builds a new pool from default settings (tested) |
| relational queries in `tx` (`tx.query.*`) | from `schema` (`relations(...)`) | from `relations` (`defineRelations(...)`) |
| `casing` | a database option, inherited by `tx` | set where the tables are defined (`pgTableCreator(…, 'snake_case')`), not on the database; `tx` uses the database's dialect |
| module format of drizzle-orm | CommonJS and ESM | ESM only: this CommonJS package loads it with `require` of an ES module (Node.js ≥ 22.12, so any Node.js this package supports); a jest (CommonJS) test setup must transform drizzle-orm's files, as [`jest.drizzle-1.config.js`](jest.drizzle-1.config.js) does |
| what `db.transaction` still lacks | the seven rows of the table above | over node-postgres, the last three rows; drizzle's own `drizzle-orm/postgres` driver closes two of them (not supported here) |
| tested | the full suite, typecheck | the full suite (a second run), typecheck |

The package's own API is the same on both lines. The 1.0 range admits only the release candidate the suite runs
on: the package builds drizzle's transaction from drizzle's internals (`db._.session` and the `NodePgSession` /
`NodePgTransaction` constructors, as `db.transaction` does), and those have changed between release candidates.
A drizzle release that changes them breaks the package until it follows; the range moves only after the suite has
run on the new version (`src/peer-range.spec.ts` holds the range to the tested versions).

## Quick start

<!-- the code below is examples/quick-start.ts, type-checked and run against Postgres in the test suite -->
<!-- example: examples/quick-start.ts -->
```ts
import { CommitOutcomeUnknownError, transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable, serial, text } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';

export const orders = pgTable('orders', {
  id: serial('id').primaryKey(),
  customer: text('customer').notNull(),
  total: integer('total').notNull(),
});

export function createDb(connectionString: string) {
  // query_timeout is the only ceiling on BEGIN/COMMIT on a frozen network: always set it.
  const pool = new Pool({ connectionString, max: 10, query_timeout: 10_000 });
  return { pool, db: drizzle({ client: pool }) };
}

type Db = ReturnType<typeof createDb>['db'];

export async function placeOrder(db: Db, customer: string, total: number): Promise<number> {
  try {
    return await transactionKeepingFailure(db, async (tx) => {
      const [row] = await tx.insert(orders).values({ customer, total }).returning({ id: orders.id });
      if (row === undefined) {
        throw new Error('INSERT … RETURNING returned no row');
      }
      return row.id;
    });
  } catch (error) {
    if (error instanceof CommitOutcomeUnknownError) {
      // COMMIT was sent and its answer never came (a broken connection or query_timeout): the order MAY be stored.
      // Look it up by a business key before trying again.
    }
    throw error;
  }
}
```

That is all you need for the common case: pass the drizzle database (it must be built over a `Pool`), do the work
with `tx`, and handle `CommitOutcomeUnknownError` wherever "maybe committed" matters. Without options there are
no retries and no extra queries: BEGIN, your work, COMMIT.

### When COMMIT's answer is lost

COMMIT was sent and its answer did not arrive: the connection broke, or pg's client-side `query_timeout` fired while
the server was still executing a slow COMMIT (deferred triggers, synchronous replication, a stalled disk). The lost
answer cannot tell whether the transaction committed. The package decides only what it can prove:

- the server answered COMMIT with an error (a deferred constraint, `40001` at commit): that error, nothing written;
- the connection is still usable, and a ROLLBACK sent right after succeeds without warning 25P01 ("there is no
  transaction in progress"): the transaction was still open, COMMIT never ran, and you get the original failure. The
  same message reads `client_min_messages`: with `error` (a role, database or connection setting) the warning is
  never sent, so its absence proves nothing, and that case is `CommitOutcomeUnknownError` with a `detail` saying so
  (0.11 treated it as "never ran", tested since 0.12.0 in
  [`src/connection-failure.db.spec.ts`](src/connection-failure.db.spec.ts));
- anything else: `CommitOutcomeUnknownError`, never retried. The connection is destroyed when it is broken; after a
  client-side timeout followed by a clean ROLLBACK it goes back to the pool.

The package does not find out the outcome for you. Postgres can: record the transaction id in the work and ask
[`pg_xact_status()`](https://www.postgresql.org/docs/17/functions-info.html) about it on another connection
(`committed`, `aborted`, `in progress`; prepared transactions show as `in progress`, and NULL once the id is too old
for the server to remember). `pg_current_xact_id()` assigns an id if the transaction has none yet, so call it only
where the answer matters. The id means something only on the same cluster and timeline: the most common reason
for a lost answer is a restart or a failover, and after a failover to an asynchronous standby the transaction may
be gone; an id the new primary has not reached yet is an error ("transaction ID … is in the future"), and once it
has, `pg_xact_status()` answers about another transaction. Where a failover is possible, check the data itself (a
business key) before trusting the answer; the example turns a failed lookup into `unknown`. The test suite runs it
against a COMMIT slower than `query_timeout` (once committed, once refused at COMMIT), an id ahead of the server and
an unreachable server ([`src/examples.db.spec.ts`](src/examples.db.spec.ts)):

<!-- example: examples/commit-outcome.ts -->
```ts
import { CommitOutcomeUnknownError, transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';

import { type createDb, orders } from './quick-start';

type Handle = ReturnType<typeof createDb>;

/**
 * What Postgres remembers about a transaction: `pg_xact_status()`, or `unknown` when it cannot say
 * (the id is too old, or the lookup itself failed).
 */
export type OrderOutcome =
  | { status: 'committed'; id?: number }
  | { status: 'aborted' | 'in progress' | 'unknown' };

export async function placeOrderFindingOutcome(
  { db, pool }: Handle,
  customer: string,
  total: number,
): Promise<OrderOutcome> {
  let xid: string | undefined;
  try {
    const id = await transactionKeepingFailure(db, async (tx) => {
      // Assigns the transaction id now (the INSERT would anyway) and keeps it outside the transaction.
      const { rows } = await tx.execute<{ xid: string }>(sql`SELECT pg_current_xact_id()::text AS xid`);
      xid = rows[0]?.xid;
      const [row] = await tx.insert(orders).values({ customer, total }).returning({ id: orders.id });
      if (row === undefined) {
        throw new Error('INSERT … RETURNING returned no row');
      }
      return row.id;
    });
    return { status: 'committed', id };
  } catch (error) {
    if (!(error instanceof CommitOutcomeUnknownError) || xid === undefined) {
      throw error;
    }
    return { status: await transactionStatus(pool, xid) };
  }
}

/**
 * `pg_xact_status()` of a transaction id taken with `pg_current_xact_id()`, asked on any connection of
 * the pool (the one COMMIT went out on may be gone). The id means something only on the same cluster
 * and timeline: after a failover to an asynchronous standby the transaction may be gone, an id the new
 * primary has not reached yet is an error ("transaction ID … is in the future"), and once it has, the
 * answer is about another transaction. Where a failover is possible, check the data itself (a business
 * key) before trusting `committed` or `aborted`. A failed lookup is `unknown`, never a guess.
 */
export async function transactionStatus(
  pool: Handle['pool'],
  xid: string,
): Promise<'committed' | 'aborted' | 'in progress' | 'unknown'> {
  let status: string | null | undefined;
  try {
    const { rows } = await pool.query<{ status: string | null }>(
      'SELECT pg_xact_status($1::xid8) AS status',
      [xid],
    );
    status = rows[0]?.status;
  } catch {
    // The server is down or being replaced, or the id is ahead of it (a failover): the outcome is unknown.
    return 'unknown';
  }
  // committed: do not write it again; aborted: nothing stored, safe to retry;
  // in progress: COMMIT is still running (or the transaction is prepared), ask again later.
  if (status === 'committed' || status === 'aborted' || status === 'in progress') {
    return status;
  }
  return 'unknown';
}
```

## API

### `transactionKeepingFailure(db, work, options?)`

```text
transactionKeepingFailure<T, Db extends PoolDatabase, Tx extends TransactionHandle = TransactionOf<Db>>(
  db: Db, work: (tx: Tx, client: PoolClient) => Promise<T>, options?: TransactionOptions,
): Promise<T>
```

Runs `work` in a transaction on a dedicated pool connection and returns its result.

- `db` — `drizzle({ client: pool })` (anything with a pg `Pool` in `$client`; the pool is detected by shape, so two
  copies of `pg` in a monorepo are fine). Otherwise: `Error` before any query.
- `tx` — a drizzle transaction over the same connection; it inherits the database's dialect (`casing` on 0.45),
  relational config (`tx.query.*`: `schema` on 0.45, `relations` on 1.0), logger and cache. Its type is inferred
  from **your** database, so `async (tx) => tx.insert(...)` compiles without annotations. Declaring the root client
  type instead of a transaction does not compile.
- `client` — the transaction's `PoolClient`, for raw SQL with `$1…$n` in the same transaction. Calling
  `client.release()`/`client.end()` or querying through `client` or `tx` after the work returned is
  `TransactionClientMisuseError`.
- A nested `tx.transaction(...)` is a savepoint, as in drizzle.

The failure you get is always the original one (or `wrapFailure(stage, error)` of it), and the connection is
either back in the pool healthy or destroyed.

#### Options (`TransactionOptions`)

| Option | Default | Meaning |
|---|---|---|
| `isolationLevel` | server default | `ISOLATION_LEVEL.readCommitted` / `repeatableRead` / `serializable` |
| `readOnly` | `false` | `READ ONLY` |
| `deferrable` | `false` | `DEFERRABLE` (effective only in SERIALIZABLE READ ONLY; not validated on purpose — the level may come from server defaults) |
| `lockTimeoutMs`, `statementTimeoutMs`, `idleInTransactionTimeoutMs` | not set | transaction-scoped timeouts (`set_config(…, true)`, one query for all). Integers `> 0` and `≤ POSTGRES_LIMIT.MAX_TIMEOUT_MS`; `0` is refused (it means "no limit" in Postgres) |
| `localSettings` | not set | your own transaction-scoped parameters, e.g. `{ 'app.tenant_id': id }`, sent in the same query as the timeouts. The same name in two cases is refused |
| `retry` | off | `{ attempts, backoffMs = 25, on = ['serialization', 'deadlock'], when? }` — re-runs the **whole** work (see below) |
| `signal` | — | `AbortSignal`: a cancelled call does not connect; waiting for a pool connection and the pause between retries are interrupted. A running attempt is not interrupted |
| `wrapFailure` | identity | `(stage, error) => unknown` — convert the failure before it is thrown (e.g. into your ORM's error type) |
| `nested` | `'refuse'` | what a call inside the work of another transaction on the same pool does: `NESTED_TRANSACTION.refuse` (`NestedTransactionError`) or `.savepoint` |
| `rollbackTimeoutMs` | 5000 (`TRANSACTION_DEFAULTS.ROLLBACK_TIMEOUT_MS`) | ceiling on ROLLBACK and session cleanup; a silent connection is destroyed |
| `resetSession` | `false` | clean session state left by the work before the connection returns to the pool (see [Session state](#session-state-of-pool-connections)) |
| `sessionBaseline` | `'connect'` | what `resetSession` restores: `SESSION_BASELINE.connect` or `.defaults`. Only with `resetSession` |
| `transactionPooler` | `false` | guards for PgBouncer/Odyssey in transaction mode (see [Behind a transaction pooler](#behind-a-transaction-pooler)) |
| `sessionStateCheck` | `true` | the after-transaction state check under `transactionPooler`; only with `transactionPooler` |
| `resetAppSettings` | not set | your own parameters (`prefix.name`) reset to the session default after the work, before COMMIT |
| `observer` | — | `{ connectionAcquired({ waitMs }), connectionDestroyed({ stage, error }), attemptFailed({ attempt, stage, error, willRetry }) }` for metrics; observer failures are swallowed |

Every invalid option value is refused before a connection is taken. Under a savepoint, transaction-level options
(`isolationLevel`, `readOnly`, `deferrable`, the timeouts, `retry`, `localSettings`, `resetAppSettings`,
`resetSession`, `sessionBaseline`, `rollbackTimeoutMs`, `sessionStateCheck`) are refused: they belong to the outer
transaction. `observer` is not called for a savepoint (it has no connection or attempts of its own).

**Retries.** Off unless `retry` is set. A retry runs the work again from the start, so the work must be idempotent
and free of external side effects (HTTP calls, queue messages). Reasons (`RETRY_REASON`): `serialization`
(40001), `deadlock` (40P01), `lock-timeout` (55P03, also `AdvisoryLockTimeoutError`), `connection-before-work`
(no connection or BEGIN lost — safe even for non-idempotent work). `retry.when(error, stage)` adds your own
classification. SQLSTATE is found through `cause` chains (`DrizzleQueryError`, `wrapFailure`). The pause is full
jitter `random × backoffMs × 2^(attempt−1)`. Never retried: `CommitOutcomeUnknownError`,
`ManualTransactionControlError`, `SessionStateLeakError`, failures after `signal` was aborted.

<!-- example: examples/transaction-options.ts -->
```ts
import {
  ISOLATION_LEVEL,
  RETRY_REASON,
  TransactionRetryAbortedError,
  transactionKeepingFailure,
} from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

type Db = NodePgDatabase & { $client: Pool };

export async function transfer(db: Db, from: number, to: number, amount: number, signal: AbortSignal) {
  try {
    await transactionKeepingFailure(
      db,
      async (tx) => {
        await tx.execute(sql`UPDATE accounts SET balance = balance - ${amount} WHERE id = ${from}`);
        await tx.execute(sql`UPDATE accounts SET balance = balance + ${amount} WHERE id = ${to}`);
      },
      {
        isolationLevel: ISOLATION_LEVEL.serializable,
        lockTimeoutMs: 2_000, // SET LOCAL lock_timeout
        statementTimeoutMs: 30_000, // SET LOCAL statement_timeout
        idleInTransactionTimeoutMs: 60_000, // SET LOCAL idle_in_transaction_session_timeout
        // The WHOLE work runs again on each retry: keep it idempotent and free of external side effects.
        retry: { attempts: 3, backoffMs: 50, on: [RETRY_REASON.serialization, RETRY_REASON.deadlock] },
        signal, // stops waiting for a connection and between retries
        observer: {
          connectionAcquired: ({ waitMs }) => console.log('pool wait', waitMs),
          connectionDestroyed: ({ stage, error }) =>
            console.warn('connection destroyed', stage, error.message),
          attemptFailed: ({ attempt, willRetry }) => console.warn('attempt failed', attempt, willRetry),
        },
      },
    );
  } catch (error) {
    if (error instanceof TransactionRetryAbortedError && error.reason === signal.reason) {
      return; // cancelled between attempts; error.cause holds the last failure (e.g. 40001)
    }
    throw error;
  }
}

/** Work that changes session state (SET, LISTEN, temp tables) — clean the connection before it returns to the pool. */
export function withSessionCleanup(db: Db) {
  return transactionKeepingFailure(
    db,
    async (tx) => {
      await tx.execute(sql`SET search_path = reporting, public`);
      await tx.execute(sql`SELECT 1`);
    },
    { resetSession: true }, // restores the state the connection had after pool.on('connect')
  );
}
```

#### Raw SQL and savepoints

<!-- example: examples/raw-sql-and-savepoints.ts -->
```ts
import { NESTED_TRANSACTION, transactionKeepingFailure } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

type Db = NodePgDatabase & { $client: Pool };

export function markDone(db: Db, jobId: number) {
  // The second argument is the transaction's own PoolClient: raw SQL with $1…$n in the SAME transaction.
  // Never send BEGIN/COMMIT/ROLLBACK through it and never call client.release().
  return transactionKeepingFailure(db, async (tx, client) => {
    await client.query('UPDATE jobs SET status = $1 WHERE id = $2', ['done', jobId]);
    await tx.execute(sql`INSERT INTO job_events (job_id, kind) VALUES (${jobId}, 'done')`);
  });
}

export function auditInsideOuterTransaction(db: Db, jobId: number) {
  return transactionKeepingFailure(db, async () => {
    // A call inside the work of a transaction on the same pool throws NestedTransactionError by default.
    // With nested: savepoint it becomes a SAVEPOINT; its failure rolls back only the inner part.
    await transactionKeepingFailure(
      db,
      async (inner) => {
        await inner.execute(sql`INSERT INTO audit (job_id) VALUES (${jobId})`);
      },
      { nested: NESTED_TRANSACTION.savepoint },
    ).catch(() => undefined);
  });
}
```

### `withTenant(tx, tenantId, setting = 'app.tenant_id')`

Sets the RLS context for the **current transaction**: `set_config(setting, tenantId, true)`. A plain `SET` would
stay on the pool connection and reach the next caller. Refused before any query: a root client instead of a
transaction, an empty id, an id with NUL or a lone surrogate (`RangeError`), a setting name without a dot. The same
context without the extra query is `localSettings`.

<!-- example: examples/tenant-context.ts -->
```ts
import { transactionKeepingFailure, withTenant } from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

type Db = NodePgDatabase & { $client: Pool };

// RLS policy on the table, for example:
//   CREATE POLICY own ON notes USING (tenant = current_setting('app.tenant_id', true));
export function notesOf(db: Db, tenantId: string) {
  return transactionKeepingFailure(db, async (tx) => {
    await withTenant(tx, tenantId); // set_config('app.tenant_id', tenantId, true): this transaction only
    const result = await tx.execute<{ body: string }>(sql`SELECT body FROM notes ORDER BY body`);
    return result.rows.map((row) => row.body);
  });
}

// The same context without the extra round trip: sent together with the timeouts.
export function notesOfWithoutExtraQuery(db: Db, tenantId: string) {
  return transactionKeepingFailure(
    db,
    async (tx) => (await tx.execute<{ body: string }>(sql`SELECT body FROM notes`)).rows,
    { localSettings: { 'app.tenant_id': tenantId } },
  );
}
```

Tested under an application role without `SUPERUSER`/`BYPASSRLS` (a superuser bypasses RLS and would make such a
test meaningless): the next transaction on the same connection does not see the context.

### Advisory locks

- `withAdvisoryLock(db, key, work, { timeoutMs, pollMs?, signal?, ...transactionOptions })` —
  `pg_advisory_xact_lock` taken as the first statement of the work's transaction and released by its end (also on a
  dropped connection). Accepts every `transactionKeepingFailure` option except `nested`; `signal` also interrupts
  waiting for the lock, and a retry retakes the lock.
- `withSessionAdvisoryLock(db | pool, key, work, { timeoutMs, pollMs?, signal?, transactionPooler? })` — a session
  lock on a dedicated connection; the work runs **outside** a transaction (a long process with its own
  transactions) and receives the guarded client. After the work: `pg_advisory_unlock` with a 5 s ceiling; if it
  fails or reports "not held", the connection is destroyed and the server releases the lock with the session.
  An open or aborted transaction left by the work is `TransactionLeftOpenError`; a session break before the work
  returned is `AdvisoryLockLostError` (mutual exclusion was violated). Inside a transaction of the same pool:
  `NestedTransactionError`. With `transactionPooler: true`: `PoolerIncompatibleError` (a session lock cannot work
  behind a transaction pooler — use `withAdvisoryLock`).

Keys (`AdvisoryLockKey`): a safe integer, a `bigint` (int8) or a string (`hashtextextended(key, 0)`, 64 bits).
Not acquired within `timeoutMs` → `AdvisoryLockTimeoutError` (`key`, `timeoutMs`, `code = '55P03'`), the work does
not run. `pollMs` defaults to 50 (`TRANSACTION_DEFAULTS.ADVISORY_LOCK_POLL_MS`).

<!-- example: examples/advisory-locks.ts -->
```ts
import {
  AdvisoryLockTimeoutError,
  withAdvisoryLock,
  withSessionAdvisoryLock,
} from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

type Db = NodePgDatabase & { $client: Pool };

/** One invoice run per customer at a time; the lock is released by the end of the transaction. */
export async function runInvoicing(db: Db, customerId: number): Promise<'done' | 'busy'> {
  try {
    await withAdvisoryLock(
      db,
      `invoicing:${customerId}`, // string keys are hashed with hashtextextended (64 bits)
      async (tx) => {
        await tx.execute(sql`UPDATE invoices SET state = 'issued' WHERE customer_id = ${customerId}`);
      },
      { timeoutMs: 5_000 },
    );
    return 'done';
  } catch (error) {
    if (error instanceof AdvisoryLockTimeoutError) {
      return 'busy'; // another session holds the lock; the work did not run
    }
    throw error;
  }
}

/** A long process with its own transactions under a session lock held by a dedicated connection. */
export function rebuildSearchIndex(pool: Pool) {
  return withSessionAdvisoryLock(
    pool,
    'search-index-rebuild',
    async (client) => {
      await client.query('BEGIN');
      try {
        await client.query('DELETE FROM search_index');
        await client.query('INSERT INTO search_index SELECT id, body FROM documents');
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    },
    { timeoutMs: 60_000 },
  );
}
```

### Session state of pool connections

A transaction's connection belongs to the pool: after `release` the next caller gets it, together with everything
session-level the work left on it.

| Left by the work | Seen by the next owner |
|---|---|
| `SET` without `LOCAL`, `set_config(…, false)` | someone else's `search_path`, `statement_timeout`, `app.tenant_id` (RLS!) |
| `pg_advisory_lock` (session) | a lock nobody releases until the session ends |
| `LISTEN` | someone else's notifications |
| `CREATE TEMP TABLE`, `WITH HOLD` cursor | someone else's temporary objects |

Prefer transaction-scoped forms (`localSettings`, `withTenant`, `SET LOCAL`, `withAdvisoryLock`). If the work must
change the session, use `resetSession: true`: after the transaction one query runs `CLOSE ALL; SET SESSION
AUTHORIZATION DEFAULT; RESET ALL; UNLISTEN *; pg_advisory_unlock_all(); DISCARD TEMP; DISCARD SEQUENCES` (that is
`DISCARD ALL` without `DEALLOCATE ALL`, which would break pg's named prepared statements), then restores the
baseline. If cleanup fails, the connection is destroyed.

`sessionBaseline: 'connect'` (default) restores the state the connection had when it entered its first
`resetSession` transaction — what `pool.on('connect')` set (`search_path`, `TimeZone`, `SET ROLE`, `LISTEN`) is
kept. The snapshot is taken once per connection in the same message as BEGIN, so there is no extra round trip.
`'defaults'` resets to session defaults. Limits of `'connect'`:

- custom parameters (`app.*`) set with `SET` in the connect handler are **not** restored — Postgres does not list
  them in `pg_settings`. Set them through startup options (`options: '-c app.x=…'`) or per transaction;
- a temporary object, `WITH HOLD` cursor or session lock already present after connect fails the first such
  transaction (cleanup would drop it irreversibly);
- the connect handler must queue its queries synchronously, as pg-pool documents.

### Behind a transaction pooler

Behind PgBouncer or Odyssey in **transaction mode** a server connection goes to another client after every
transaction, and session state the pooler does not track goes along. PgBouncer restores only the parameters it
tracks (`application_name`, `client_encoding`, `DateStyle`, `TimeZone`, `search_path` on Postgres 18 and a few more,
plus connect-time values of `track_extra_parameters`); custom `app.*` parameters, `statement_timeout`, `work_mem` and the rest stay on the
server connection. Listing a parameter in `track_extra_parameters` does not fix that for `SET`: PgBouncer then
restores the value a client passed at connect time (startup packet or `options`), but learns about a `SET` after
connecting only for parameters the server reports to the client (ParameterStatus), and custom `app.*` parameters,
`statement_timeout` and `work_mem` are not among them, so such a `SET` still leaks ([PgBouncer
docs](https://www.pgbouncer.org/config.html#track_extra_parameters)). `server_reset_query_always = 1` makes PgBouncer run `DISCARD ALL` after every transaction: the
leak becomes a loss of state for every client, at the price of one more statement per transaction. `transactionPooler: true` adds two lines of defence:

1. **Before sending, by query text** — `PoolerIncompatibleError` (`problems: string[]`), the query never reaches
   the server: `SET`/`RESET` without `LOCAL` (including `SET ROLE`, `SET SESSION AUTHORIZATION`), `LISTEN`/
   `UNLISTEN`, `PREPARE`, `DEALLOCATE`, `DISCARD`, `LOAD`, `WITH HOLD` cursors, temporary objects that outlive the
   transaction, session advisory locks and `pg_advisory_unlock_all()`, `dblink_connect`,
   `pg_replication_origin_session_setup`, `set_config` whose `is_local` is not proven `true` (a literal or the
   **value** of a `$n` parameter), named prepared statements. Comments and string contents are not parsed as
   code; `$…$` bodies are code only where Postgres executes them (`DO`, function bodies, `EXECUTE`). Unparseable
   text is refused.
2. **After the transaction, by server state** — `SessionStateLeakError` (`changes: { kind, item, change }[]`,
   `committed`, `verified`, `probeError`). Snapshots go in the same message as BEGIN and as COMMIT/ROLLBACK, so
   they come from the same server connection with no extra round trips. Only the difference is reported, so state
   left by other pooler clients is not blamed on you. This catches built-in parameters changed from DO blocks,
   functions and `EXECUTE 'SET …'` (`SET ROLE`, `search_path`), but not custom parameters (`app.*`) set that way:
   Postgres does not list them in `pg_settings` (see the list below; `resetAppSettings` covers them).
   Never retried; with `committed: true` the work is already committed.

Allowed forms pass both lines: `SET LOCAL`, `SET TRANSACTION`, `set_config(…, true)`, `CREATE TEMP TABLE … ON
COMMIT DROP`, `pg_advisory_xact_lock`, cursors without `WITH HOLD`, `localSettings`, `withTenant`,
`withAdvisoryLock`, any `isolationLevel`. Because the first statement of the transaction is the snapshot, use the
`isolationLevel` option instead of `SET TRANSACTION ISOLATION LEVEL` in the work; `SET TRANSACTION SNAPSHOT` is not
supported. `resetSession` is refused under `transactionPooler` (cleaning server connections is the pooler's job).

`assertPoolerCompatible(pool | db)` checks at startup that no session startup parameters (`options`,
`statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`) are configured — in the pool config, the
connection string, `PGOPTIONS` or `pg.defaults` — because a pooler rejects or silently drops them. It reads them
with pg's own code (`pg/lib/connection-parameters`).

`resetAppSettings: ['app.x', …]` lets a wrapper library reset its own parameters after the work: the package sends
`set_config(name, NULL, false)` itself (bypassing the filter that would refuse it from the work) for each name
present in the session. Skipped when the transaction is already aborted (ROLLBACK cleans up anyway).

<!-- example: examples/transaction-pooler.ts -->
```ts
import {
  assertPoolerCompatible,
  PoolerIncompatibleError,
  SessionStateLeakError,
  transactionKeepingFailure,
} from '@hoshinotatsuya/pg-runtime';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

// Behind PgBouncer/Odyssey in transaction mode. Fails at startup on startup parameters
// (options, statement_timeout, PGOPTIONS, pg.defaults) that the pooler rejects or silently drops.
export function createPoolerDb(connectionString: string) {
  const pool = new Pool({ connectionString, max: 20, query_timeout: 10_000 });
  assertPoolerCompatible(pool);
  return drizzle({ client: pool });
}

export async function touch(db: ReturnType<typeof createPoolerDb>, id: number) {
  try {
    await transactionKeepingFailure(
      db,
      async (tx) => {
        await tx.execute(sql`SET LOCAL work_mem = '64MB'`); // allowed: transaction-scoped
        await tx.execute(sql`UPDATE items SET touched_at = now() WHERE id = ${id}`);
      },
      { transactionPooler: true, resetAppSettings: ['app.request_reason'] },
    );
  } catch (error) {
    if (error instanceof PoolerIncompatibleError) {
      // A session-level statement (SET without LOCAL, LISTEN, PREPARE, …) was refused before it was sent;
      // error.problems names it, error.queryError?.query is the statement when it went through tx.
    }
    if (error instanceof SessionStateLeakError) {
      // The work changed server session state bypassing the text filter (DO block, function, EXECUTE).
      // error.committed tells whether the work was committed; error.changes lists what changed.
    }
    throw error;
  }
}
```

**Finding a leaked setting.** Where a wrong value shows up, run
`SELECT current_setting('app.tenant_id', true) AS v, (now() = statement_timestamp()) AS own_tx`
as a standalone statement without parameters, outside any transaction of your own (psql, or `pool.query(text)` with
no values). It relies on the simple query protocol: with bind parameters (the extended protocol: Parse, Bind,
Execute) Postgres restarts `statement_timestamp()` on each message, so `own_tx` comes out false even in a
transaction of its own; inside your own `BEGIN` it is false by definition. Run that way:
`own_tx = true`: the statement runs in its own transaction, so a non-empty `v` is session state left on the server
connection (look for `SET` without `LOCAL`); `own_tx = false`: the connection you were given already had an open
transaction, left by an earlier user of your own pool (look for a missing `COMMIT` or a leaked BEGIN). PgBouncer in
transaction mode never hands a server connection with an open transaction to another client, so behind it the open
transaction is still your own pool's. [`repro/05-pooler-session-set.mjs`](repro/05-pooler-session-set.mjs) shows the
first case behind PgBouncer.

What the guards do **not** catch (documented so nobody relies on it):

- custom parameters (`app.*`) set through DO/functions/`EXECUTE` — Postgres hides them from `pg_settings` and
  `SHOW ALL`; use `resetAppSettings`;
- sequence state (`currval`/`lastval`) — every insert into a `serial` column leaves it;
- after `set_config('app.x', …, true)` the parameter stays **declared** with an empty value: a neighbour's
  `current_setting('app.x', true)` returns `''`, not NULL. Write RLS policies with `NULLIF(…, '')`;
- a session lock re-taken that another pooler client already held (`pg_locks` has no counter);
- `LOAD`, `dblink`/`postgres_fdw` connections, replication origins — text only;
- transactions the work ended itself and failed COMMITs — nothing to compare against;
- connect-handler `SET`s of parameters the pooler does not track (`statement_timeout`, `work_mem`, `search_path`
  below Postgres 18) stay on the server connection — set them per role/database or per transaction.

Cost: the state check adds no round trips, but its two snapshots cost server time. In five rounds per drizzle line on
2026-12-07 (one INSERT per transaction, conditions in [Cost](#cost)) the median transaction with one caller went from
0.43 ms to 1.77–1.81 ms, and what remained was a quarter of `db.transaction`'s throughput with one caller and about a
third with 10 or 50. The snapshots read `pg_locks`, which costs every session on a busy server: keep the check off the
hot paths of a loaded database. The text filter alone (`sessionStateCheck: false`) came out within the round-to-round
noise.

### `poolStats(pool | db)`

Returns `{ total, idle, inUse, waiting }` for the pg pool — together with `observer`, this separates "the database
is slow" from "the pool is too small".

### Errors

Error messages are written in English; match on classes and fields, not on message text.

An error the package raises from inside a query (`PoolerIncompatibleError`, `TransactionClientMisuseError` for a
query through a `tx` whose work has ended) reaches the caller of `transactionKeepingFailure`, `withAdvisoryLock`,
`withTenant` and a nested (savepoint) call as itself, so `instanceof` works, also when the query went through `tx`.
drizzle wraps whatever its query threw in its `DrizzleQueryError`; the package takes its own error out of that
wrapper and keeps drizzle's one as `error.queryError` (`query` is the statement, `params` its parameters). The
property is not enumerable: its `cause` is the error itself. Only the package's own errors are unwrapped: a server
error through `tx` stays drizzle's `DrizzleQueryError` with the server error in `cause`, and your own wrapper (or a
`wrapFailure` result) is thrown as it is. A query through `tx` called outside these functions (a promise that
outlived the work) still rejects with drizzle's error, the package's one in its `cause`.

| Class | When | Fields | Retried |
|---|---|---|---|
| `CommitRolledBackError` | the server answered COMMIT with ROLLBACK (the work swallowed a failed query) | `cause`: the server error that aborted the transaction (the last one other than `25P02` among the queries sent through `tx` or the work's connection), when the package saw it | no |
| `CommitOutcomeUnknownError` | COMMIT was sent and its answer did not arrive (the connection broke or `query_timeout` fired): **may be committed** ([details](#when-commits-answer-is-lost)) | `cause`, `detail` (why the package could not tell, when it knows) | never |
| `TransactionConnectionLostError` | the server closed the session during the transaction (thrown once the work returns) | `stage`, `cause`, `workError` | only if lost before the work started, with `retry.on: ['connection-before-work']` |
| `AdvisoryLockLostError` | session lost during `withSessionAdvisoryLock` work | `lock`, `stage`, `cause`, `workError` | no |
| `TransactionLeftOpenError` | `withSessionAdvisoryLock` work left a transaction open or aborted | `lock`, `cause` | no |
| `AdvisoryLockTimeoutError` | lock not acquired within `timeoutMs`; the work did not run | `key`, `timeoutMs`, `code = '55P03'` | with `retry.on: ['lock-timeout']` |
| `NestedTransactionError` | a call inside a transaction on the same pool | — | no |
| `TransactionClientMisuseError` | `release()`/`end()` in the work, or a query after the work ended | `misuse` (`CLIENT_MISUSE`), `queryError` | no |
| `ManualTransactionControlError` | the work sent `COMMIT`/`ROLLBACK` itself (detected by warning 25P01) | `cause` | never |
| `TransactionRetryAbortedError` | `signal` aborted during the pause between retries | `reason`, `cause` (last failure) | — |
| `TransactionCallbackError` | `retry.when` or `wrapFailure` threw | `callback`, `callbackError`, `cause` | no |
| `PoolerIncompatibleError` | session-level statement or setting under `transactionPooler` | `problems`, `queryError` | no |
| `SessionStateLeakError` | server session state changed during the transaction | `changes`, `committed`, `verified`, `probeError` | never |
| `Error` / `RangeError` | invalid arguments or options, database not over a pool | — | — |

### Constants and types

Constants (deep-frozen): `ISOLATION_LEVEL`, `NESTED_TRANSACTION`, `RETRY_REASON`, `RETRYABLE_SQLSTATE`,
`SESSION_BASELINE`, `SESSION_STATE_KIND`, `CLIENT_MISUSE`, `TRANSACTION_STAGE` (`BEGIN` / `work` / `COMMIT` — the
stage passed to `wrapFailure`, `retry.when` and the observer), `TRANSACTION_COMMAND`, `TRANSACTION_DEFAULTS`
(`ROLLBACK_TIMEOUT_MS = 5000`, `ADVISORY_LOCK_POLL_MS = 50`, `TENANT_SETTING = 'app.tenant_id'`), `POSTGRES_LIMIT`
(`MAX_TIMEOUT_MS`), `TIMER_LIMIT` (`MAX_DELAY_MS`).

Types: `TransactionOptions`, `RetryOptions`, `RetryReason`, `TransactionObserver`, `TransactionStage`,
`NestedTransaction`, `SessionBaseline`, `SessionStateChange`, `SessionStateKind`, `AdvisoryLockKey`,
`AdvisoryLockOptions`, `AdvisoryXactLockOptions`, `ClientMisuse`, `PoolDatabase`, `PoolStats`, `SqlExecutor`,
`TransactionHandle`, `TransactionOf<Db>` (the transaction type of your database).

## Guarantees & limits

Guaranteed (each item has a test on a real database, and the test was shown to fail when the fix is removed):

- the connection is returned to the pool healthy or destroyed — never returned with an open transaction, a failed
  rollback, a session lock or (with `resetSession`) the work's session state;
- the failure you receive is the original one; "committed or not" is never guessed — when it is unknown you get
  `CommitOutcomeUnknownError`;
- transaction-scoped settings never reach the next owner of the connection;
- no work runs twice unless you enabled `retry`, and outcomes that a retry could duplicate are never retried.

Limits:

- **Set `query_timeout` on the pool.** BEGIN and COMMIT, like the work's queries, have no ceiling of their own; on a
  frozen network only pg's `query_timeout` bounds them (without it a call hangs until the OS TCP timeout). It is a
  client-side timer for every query, the work's included: the server keeps running the statement, and the
  connection stays busy until it ends. Set it above your slowest legitimate query (or per query), pair it with a
  server-side `statement_timeout` and TCP keepalive (`keepAlive`), and expect a COMMIT slower than it to come out as
  `CommitOutcomeUnknownError`.
- **Savepoints are subtransactions.** `nested: 'savepoint'` and drizzle's `tx.transaction()` each open one; more than
  64 in one transaction overflow the per-backend cache (`PGPROC_MAX_CACHED_SUBXIDS` in Postgres'
  `src/include/storage/proc.h`) and slow down visibility checks on a busy server. Where `INSERT … ON CONFLICT DO
  NOTHING` does the job, it needs no savepoint.
- `COMMIT; BEGIN` inside the work is not detected: our COMMIT closes the second transaction.
- Detecting manual `COMMIT`/`ROLLBACK` relies on warning 25P01; with `client_min_messages = error` on the role it
  is not visible.
- Two copies of this package in one process do not see each other's transactions (nesting detection uses
  `AsyncLocalStorage` per copy).
- `signal` does not interrupt a running attempt: the work must listen to it itself.
- A running work is not abandoned. If it waits for something that never answers, the connection stays checked out
  even after the server ended the session, and `TransactionConnectionLostError` comes only once the work returns
  (drizzle 1.0 holds the client the same way, issue #6701). Checked on 2026-12-07 with 0.11.0 on both drizzle lines:
  the server ended the session after 300 ms, the call was still pending after 2000 ms with one connection checked
  out. Bound what the work waits for yourself: the transaction timeouts can end the session on the server, but they
  do not make the work return.
- Odyssey is not tested (no official image); PgBouncer 1.26.1 is.
- **It depends on drizzle's internals.** It builds drizzle's transaction from drizzle's internal session
  (`db._.session`) and the `NodePgSession` / `NodePgTransaction` constructors, as `db.transaction` does; a drizzle
  release that changes them breaks it until the package follows. The peer range admits only tested drizzle versions
  ([Requirements](#requirements)).
- **Only node-postgres.** drizzle-orm 1.0's own `drizzle-orm/postgres` driver, postgres.js, Neon serverless and PGlite
  are not supported.
- **It is new.** The first release was on 2026-11-21, it has one maintainer, and its API is pre-1.0 and still
  changes (see the CHANGELOG): pin the version.

## Cost

Transactions per second, [`bench/capacity.cjs`](bench/capacity.cjs) on 2026-12-07: the median of five rounds, in
brackets the lowest and highest round. Raw output of every round and the summaries:
[`bench/results/2026-12-07/`](bench/results/2026-12-07/).

| drizzle-orm 0.45.4 | 1 caller | 10 callers | 50 callers |
|---|---|---|---|
| drizzle `db.transaction` | 2,077 (1,837–2,125) | 5,964 (5,208–6,213) | 5,932 (4,910–6,303) |
| `transactionKeepingFailure` | 2,047 (1,818–2,121) | 6,160 (5,529–6,424) | 6,045 (5,257–6,322) |
| + 3 transaction timeouts | 1,568 (1,423–1,609) | 4,573 (3,905–4,865) | 4,415 (4,071–4,916) |
| + `transactionPooler`, text filter only | 2,030 (1,921–2,133) | 6,035 (5,430–6,240) | 5,870 (5,256–6,251) |
| + `transactionPooler` with the state check | 518 (430–536) | 2,137 (2,056–2,171) | 2,120 (1,929–2,221) |
| + `resetSession` (defaults) | 1,578 (1,497–1,647) | 4,708 (4,348–4,787) | 4,483 (4,043–4,917) |
| + `resetSession` (connect baseline) | 1,560 (1,254–1,623) | 4,577 (3,641–4,711) | 4,427 (4,222–4,562) |

| drizzle-orm 1.0.0-rc.6 | 1 caller | 10 callers | 50 callers |
|---|---|---|---|
| drizzle `db.transaction` | 2,100 (1,935–2,160) | 5,896 (5,216–6,375) | 5,985 (5,708–6,338) |
| `transactionKeepingFailure` | 2,122 (1,942–2,144) | 5,864 (5,406–6,391) | 6,266 (5,548–6,413) |
| + 3 transaction timeouts | 1,566 (1,167–1,634) | 4,275 (3,929–4,860) | 4,401 (4,242–4,815) |
| + `transactionPooler`, text filter only | 1,875 (1,712–2,204) | 5,598 (4,990–6,260) | 5,615 (5,104–6,193) |
| + `transactionPooler` with the state check | 512 (480–574) | 2,019 (1,803–2,120) | 2,039 (1,666–2,228) |
| + `resetSession` (defaults) | 1,593 (1,316–1,633) | 4,211 (4,045–4,804) | 4,312 (4,282–4,909) |
| + `resetSession` (connect baseline) | 1,545 (1,200–1,585) | 4,328 (3,958–4,698) | 4,286 (3,775–4,691) |

Conditions: an Apple M4 laptop (macOS, Docker 29.9.3 in Docker Desktop), Node.js 24.22.1, Postgres 17.11 in Docker
connected directly: **no PgBouncer, also for the `transactionPooler` rows**, which measure the package's own work (the
text filter, the state snapshots), not a pooler. pg-runtime 0.12.0 (0.13.0, which adds one rejection handler per
query of the work, showed no difference against it: see below) with pg 8.23.1 and the drizzle-orm lines of
`repro/` (`BENCH_LINE`), a pool of 10, one INSERT per transaction. Every round measures every variant for 30 s after
2 s of warm-up on an emptied table, in an order shuffled per round and concurrency (seeded, printed); each round is
a separate process, and the two lines took turns. The `resetSession` rows use a pool whose connect handler sets
`search_path`, `TimeZone` and `application_name`.

The highest round of one cell is a median of 19% above its lowest, and up to 40% above it (1.0.0-rc.6, three
timeouts, one caller: 1,167–1,634), so read the table as ranges:

- The wrapper came out within 5% of `db.transaction` in both directions on both lines, with overlapping rounds. Its
  cost is not visible in this measurement.
- The pooler text filter alone: within about 2% on 0.45.4 (−2.3% with one caller), 5–11% lower on 1.0.0-rc.6,
  rounds overlapping. If it costs
  something, it is less than about a tenth of a one-INSERT transaction.
- Three timeouts and `resetSession` each add one query per transaction and left 71–79% of the throughput. A
  transaction with more work pays the same one query, so a smaller share; that was not measured.
- The session state check is the expensive one: the median transaction with one caller went from 0.43 ms to
  1.77–1.81 ms, and what remained was a quarter of the throughput with one caller (24–25%) and about a third with 10
  or 50 (34–36%). Where that is too much, `sessionStateCheck: false` keeps the text filter alone.
- Above the pool's `max`, transactions queue for connections.

0.13.0 against 0.12.0, on drizzle-orm 0.45.4 on 2026-12-08, three alternating rounds each with 10 s cells
([`bench/results/2026-12-08/`](bench/results/2026-12-08/)): the wrapper's median moved by +0.5% to +2.1% and the other
variants by −3.7% to +7.9%, while the baseline, which runs no package code, moved by −1.6% to +3.3% between the two
sets of rounds. No difference this measurement can see. (The machine was faster that day; compare within the set.)

What an idle laptop database cannot show:

- The state check reads catalog views twice per transaction, `pg_locks` among them. Postgres warns that locking the
  lock manager "could have some impact on database performance if this view is very frequently accessed"
  ([`pg_locks`](https://www.postgresql.org/docs/17/view-pg-locks.html)): on a busy server that cost lands on every
  session, not only on this client. Keep the check for tests, staging and low-rate paths; on the hot paths of a loaded
  database use `sessionStateCheck: false`.
- Why three timeouts cost a round trip while the snapshots do not: the timeouts go as `set_config($1, $2, true)` with
  bind parameters (the extended protocol), and only the simple query protocol carries several statements in one
  message, without parameters. The package does not splice option values into SQL text, so the settings are a query
  of their own; the snapshots are constant SQL and ride along with BEGIN and COMMIT.

Reproduce: `sh repro/run.sh` (installs both drizzle lines with this checkout's build), then
`BENCH_LINE=repro/lines/drizzle-0.45 scripts/with-postgres.sh node bench/capacity.cjs` (or `drizzle-1.0`; without
`BENCH_LINE` it measures `dist/` with the repository's devDependencies) and
`node bench/capacity.cjs --summary <outputs>`. Expect your own machine and run to differ.

## Compatibility

- Node.js ≥ 24.
- Postgres 15, 16, 17, 18, 19 (the full suite runs on each, with PgBouncer 1.26.1 in front; 19 checked on 19.0, the
  reproductions too). Postgres below 15 is not tested.
- drizzle-orm `>=0.45.2 <0.46` and `>=1.0.0-rc.6 <1.0.0-rc.7` (the full suite and the typecheck run against 0.45.2 and
  1.0.0-rc.6; differences in [Requirements](#requirements)), pg `^8.18.0`, TypeScript 5.9 – 7 (the consumer matrix
  covers `commonjs`, `node16`, `nodenext`, `bundler` + ESM, `nodenext` + ESM, latest drizzle-orm/pg, TypeScript 7;
  ts-jest 29 included; it installs drizzle-orm 0.45 and 1.0.0-rc.6, CommonJS and ESM consumers on each).

## Failure behavior

The package fails closed: anything it cannot prove safe is refused, not let through.

- Invalid options, an unknown enum value, an empty tenant id, a database not over a pool — an error before a
  connection is taken.
- Under `transactionPooler`, query text that cannot be parsed is refused; `set_config` with an `is_local` that is
  not provably `true` is refused.
- A connection whose state is uncertain (failed ROLLBACK, failed cleanup, unanswered unlock, timed-out poll) is
  destroyed rather than reused.
- An unknown COMMIT outcome is reported as unknown, not as failure or success.

## Testing & development

```sh
pnpm install
pnpm test               # starts postgres:17 and PgBouncer 1.26.1 in docker, runs the suite in groups, twice
pnpm run test:consumers # packs the package and compiles it in throwaway consumer projects
pnpm typecheck          # sources and examples/, against drizzle-orm 0.45 and 1.0
pnpm lint
pnpm build
sh repro/run.sh         # the reproductions of the "Why not db.transaction?" table, see repro/README.md
```

`pnpm test` needs Docker. It runs Jest through `jest-groups`: groups of at most 300 tests, at most two workers,
strictly one group after another, and fails on skipped tests. The suite runs twice, one run after the other
([`scripts/test-drizzle-lines.sh`](scripts/test-drizzle-lines.sh)): against drizzle-orm 0.45 (the root
devDependency) and against 1.0 (the workspace package `test-deps/drizzle-1`,
[`jest.drizzle-1.config.js`](jest.drizzle-1.config.js)). Specs for one line only are named `*.drizzle-045.*` or live
in `test-deps/drizzle-1/specs`. With `PG_TEST_URL` and `PG_POOLER_URL` set (a Postgres superuser URL and the same
database through PgBouncer in transaction mode with one server connection per database) no Docker is started; `PG_TEST_IMAGE` selects another Postgres image. `test:consumers` needs network access to the
npm registry.

## Security

Report vulnerabilities privately, as described in [SECURITY.md](./SECURITY.md); please do not open a public issue for one.

## License

[MIT](LICENSE) © 2026 Hoshino Tatsuya
