# Reproductions: `db.transaction` next to `transactionKeepingFailure`

Every row of the README's ["Why not `db.transaction`?"](../README.md#why-not-dbtransaction) table that is still
open, plus the BEGIN leak that drizzle-orm 1.0 fixed and the session `SET` behind PgBouncer, as a script you can run.
Each script runs twice, once per drizzle-orm line (0.45.4 and 1.0.0-rc.6), each time in a fresh process:

- **BEFORE** is drizzle's own `db.transaction` (or, for the pooler, the plain `SET`);
- **AFTER** is this package, `transactionKeepingFailure`, with the same work against the same database.

Every outcome is printed and compared with the documented one (`[as expected]` / `[UNEXPECTED]`). A script exits
non-zero when any outcome differs, above all when the AFTER side stops behaving, so a regression turns CI red (the
`repro` job in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)).

This folder is not part of the npm package.

## Run

```sh
pnpm install        # once, in the repository root
sh repro/run.sh     # all reproductions; `sh repro/run.sh 03` runs the ones whose file name contains 03
```

Another Postgres: `REPRO_PG_IMAGE=postgres:19-alpine sh repro/run.sh` (any image; the default stays the pinned
17.11). The line after `starting Postgres and PgBouncer` names the version the run actually got, asked from the
server. All six scripts behaved as documented on 17.11 and on 19.0 (`postgres:19-alpine`, 2026-12-08).

Needs Node.js >= 24, pnpm, and Docker with compose. `run.sh`:

1. builds the package from this checkout (`pnpm run build`, `npm pack`) and unpacks it into
   `repro/lines/drizzle-0.45/node_modules` and `repro/lines/drizzle-1.0/node_modules`, so on each line the package
   loads that line's drizzle-orm (each script checks the version it actually got);
2. installs [`package-lock.json`](package-lock.json) with `npm ci` (pg 8.23.1, drizzle-orm 0.45.4 and 1.0.0-rc.6,
   exact versions; nothing here touches the library's own dependencies or lockfile);
3. starts [`compose.yml`](compose.yml): Postgres 17.11 (`postgres:17.11-alpine`, pinned by digest) and PgBouncer 1.26.1 in transaction mode with one
   server connection per database, on ports Docker picks, and prints the server version the run got;
4. runs `NN-*.mjs` one after another, removes the containers, and exits non-zero if any script failed.

A single script runs against an already running server too:
`REPRO_PG_URL=postgres://… REPRO_POOLER_URL=postgres://… node repro/02-commit-rolled-back.mjs` (both lines) or
`… node repro/02-commit-rolled-back.mjs 1.0` (one line); the package must be unpacked into the line folders first.

Faults are injected by [`lib/pg-proxy.mjs`](lib/pg-proxy.mjs), a TCP proxy that reads the Postgres protocol so a
fault is tied to a statement instead of a moment: it swallows BEGIN (a stalled network for exactly that statement)
or lets COMMIT through and closes the connection before the server's answer gets back. Nothing in drizzle, pg or
the package is patched.

## What each script shows

| Script | Fault | BEFORE, drizzle-orm 0.45.4 | BEFORE, drizzle-orm 1.0.0-rc.6 | AFTER, both lines |
|---|---|---|---|---|
| [`01-begin-fails.mjs`](01-begin-fails.mjs) | 10 BEGINs never answered on a pool of `max: 10` with `query_timeout: 500` | all 10 connections stay checked out; the 11th query waits forever | fixed: connections destroyed, the 11th query answers | connections destroyed, the 11th query answers |
| [`02-commit-rolled-back.mjs`](02-commit-rolled-back.mjs) | the work catches a failed statement, so COMMIT is answered with ROLLBACK | resolves with the work's value; 0 rows stored | the same | `CommitRolledBackError`; 0 rows stored |
| [`03-lost-after-commit.mjs`](03-lost-after-commit.mjs) | the server executes COMMIT, its answer is lost | an ordinary error; the row **is** stored | the same | `CommitOutcomeUnknownError`; the row is stored; the broken connection is gone |
| [`04-nested-deadlock.mjs`](04-nested-deadlock.mjs) | 5 callers at once, each calls `db.transaction` inside `db.transaction`, pool `max: 5` | every caller holds one connection and waits for a second: nothing settles | the same | `NestedTransactionError` at once; with `nested: 'savepoint'` all 5 commit |
| [`05-pooler-session-set.mjs`](05-pooler-session-set.mjs) | behind PgBouncer: instance A runs `SET app.tenant_id` inside a transaction, instance B queries next | B reads A's tenant | the same | the `SET` is refused before it is sent; `withTenant` sets it for the transaction only |
| [`06-drizzle-postgres-driver.mjs`](06-drizzle-postgres-driver.mjs) | drizzle 1.0's own driver, `drizzle-orm/postgres` (not node-postgres): the work catches a failed statement; a nested call; a plain query on the pool inside a transaction; a lost COMMIT answer | no such driver: nothing to run | rejects the COMMIT answered with ROLLBACK; refuses the nested call and the plain query at once (`txGuard`); a lost COMMIT answer is an ordinary error, the row **is** stored | not supported by this package: there is no AFTER side |

Notes:

- **01** is the defect drizzle-orm 1.0 fixed; it is here so you can see the difference between the lines. On 0.45 the
  failure is not about the timeout: any BEGIN failure (a break, a restarted server) leaks the connection the same way.
- **03**: drizzle-orm 0.45 attaches no `'error'` listener to the connection it checks out, so this break would also
  crash the process with an unhandled `'error'` event (the README's fourth row). The script attaches a no-op listener
  for the BEFORE side so you can see what the caller receives; delete that line to see the crash.
- **06** is not about this package: it shows what drizzle-orm 1.0's own driver already does on the rows that remain on
  node-postgres in 1.0, so the comparison in the README's "Why not X?" table can be checked. `DRIVER` marks its lines.
- **05** prints the diagnostic query for a leaked setting,
  `SELECT current_setting('app.tenant_id', true) AS v, (now() = statement_timestamp()) AS own_tx`:
  run as a standalone statement without parameters (the simple query protocol), outside a transaction of your own:
  with bind parameters Postgres restarts `statement_timestamp()` on Bind and Execute, and `own_tx` comes out false
  even in the statement's own transaction. Run that way, `own_tx = true` means the statement runs in its own
  transaction, so a non-empty `v` is session state left on the server connection (look for `SET` without `LOCAL`);
  `own_tx = false` means the connection already had an open transaction, left by an earlier user of the same pg
  `Pool` (PgBouncer in transaction mode never hands a server connection with an open transaction to another
  client). After `withTenant` the neighbour sees `''`, not NULL: `set_config(…, true)` leaves the parameter
  declared with an empty value, which is why RLS policies should use `NULLIF(…, '')`. The refused `SET` went through `tx`,
  so drizzle wrapped it in its `DrizzleQueryError`; the caller still gets `PoolerIncompatibleError` itself, with
  drizzle's error in `queryError`.

## Expected output

Copied from a run on 2026-12-08 on macOS (Docker Desktop) with package version 0.13.0 and Postgres 17.11; CI prints
the same apart from the compose project name:

```text
$ sh repro/run.sh
building the package from this checkout
$ rimraf dist && tsc -p tsconfig.build.json && node scripts/emit-esm-types.cjs
installing repro/package-lock.json
starting Postgres and PgBouncer (docker compose project pg-runtime-repro-91848)
PostgreSQL 17.11, PgBouncer in transaction mode in front

[1] A failed BEGIN: 10 failures on a pool of max 10, then one more query
  drizzle-orm 0.45.4, @hoshinotatsuya/pg-runtime 0.13.0
  BEFORE drizzle db.transaction x10, every BEGIN unanswered (query_timeout 500 ms)
         -> 10/10 failed (DrizzleQueryError (cause: Error: Query read timeout)); connections still checked out: 10/10   [as expected]
  BEFORE then one plain query, db.execute(SELECT 1), with the network healthy again
         -> still waiting after 3000 ms (waiting for a connection: 1)   [as expected]
  AFTER  transactionKeepingFailure x10, the same unanswered BEGINs
         -> 10/10 failed (Error: Query read timeout); connections still checked out: 0/10   [as expected]
  AFTER  then one plain query, db.execute(SELECT 1)
         -> answered: ok   [as expected]
  PROXY  BEGINs swallowed by the proxy (the fault really happened on both sides)
         -> 20   [as expected]
  OK

[1] A failed BEGIN: 10 failures on a pool of max 10, then one more query
  drizzle-orm 1.0.0-rc.6, @hoshinotatsuya/pg-runtime 0.13.0
  BEFORE drizzle db.transaction x10, every BEGIN unanswered (query_timeout 500 ms)
         -> 10/10 failed (DrizzleQueryError (cause: Error: Query read timeout)); connections still checked out: 0/10   [as expected]
  BEFORE then one plain query, db.execute(SELECT 1), with the network healthy again
         -> answered: ok   [as expected]
  AFTER  transactionKeepingFailure x10, the same unanswered BEGINs
         -> 10/10 failed (Error: Query read timeout); connections still checked out: 0/10   [as expected]
  AFTER  then one plain query, db.execute(SELECT 1)
         -> answered: ok   [as expected]
  PROXY  BEGINs swallowed by the proxy (the fault really happened on both sides)
         -> 20   [as expected]
  OK

[2] COMMIT answered with ROLLBACK after the work swallowed a failed statement
  drizzle-orm 0.45.4, @hoshinotatsuya/pg-runtime 0.13.0
  BEFORE drizzle db.transaction: INSERT, then a failed statement that the work catches
         -> resolved with "order before placed"; rows stored: 0   [as expected]
  AFTER  transactionKeepingFailure, the same work
         -> rejected: CommitRolledBackError (cause: DatabaseError: division by zero); rows stored: 0   [as expected]
  AFTER  the pool afterwards
         -> checked out: 0, idle: 1   [as expected]
  OK

[2] COMMIT answered with ROLLBACK after the work swallowed a failed statement
  drizzle-orm 1.0.0-rc.6, @hoshinotatsuya/pg-runtime 0.13.0
  BEFORE drizzle db.transaction: INSERT, then a failed statement that the work catches
         -> resolved with "order before placed"; rows stored: 0   [as expected]
  AFTER  transactionKeepingFailure, the same work
         -> rejected: CommitRolledBackError (cause: DatabaseError: division by zero); rows stored: 0   [as expected]
  AFTER  the pool afterwards
         -> checked out: 0, idle: 1   [as expected]
  OK

[3] The connection is lost after COMMIT was sent
  drizzle-orm 0.45.4, @hoshinotatsuya/pg-runtime 0.13.0
  BEFORE drizzle db.transaction: INSERT, COMMIT executed, the server's answer lost
         -> rejected: DrizzleQueryError (cause: Error: Client has encountered a connection error and is not queryable); outcome-unknown error: no; server answered COMMIT with "COMMIT"; rows stored: 1   [as expected]
  AFTER  transactionKeepingFailure, the same break
         -> rejected: CommitOutcomeUnknownError (cause: Error: Connection terminated unexpectedly); server answered COMMIT with "COMMIT"; rows stored: 1   [as expected]
  AFTER  the pool afterwards (the broken connection is gone)
         -> total: 0, checked out: 0   [as expected]
  PROXY  COMMITs whose answer was cut (the fault really happened on both sides)
         -> 2   [as expected]
  OK

[3] The connection is lost after COMMIT was sent
  drizzle-orm 1.0.0-rc.6, @hoshinotatsuya/pg-runtime 0.13.0
  BEFORE drizzle db.transaction: INSERT, COMMIT executed, the server's answer lost
         -> rejected: DrizzleQueryError (cause: Error: Connection terminated unexpectedly); outcome-unknown error: no; server answered COMMIT with "COMMIT"; rows stored: 1   [as expected]
  AFTER  transactionKeepingFailure, the same break
         -> rejected: CommitOutcomeUnknownError (cause: Error: Connection terminated unexpectedly); server answered COMMIT with "COMMIT"; rows stored: 1   [as expected]
  AFTER  the pool afterwards (the broken connection is gone)
         -> total: 0, checked out: 0   [as expected]
  PROXY  COMMITs whose answer was cut (the fault really happened on both sides)
         -> 2   [as expected]
  OK

[4] Nested transaction on the same pool, 5 concurrent callers, pool max 5
  drizzle-orm 0.45.4, @hoshinotatsuya/pg-runtime 0.13.0
  BEFORE drizzle db.transaction calling db.transaction inside, 5 callers at once
         -> none of 5 settled after 3000 ms; connections checked out: 5/5, callers waiting for a connection: 5   [as expected]
  AFTER  transactionKeepingFailure inside transactionKeepingFailure (default nested: refuse)
         -> 5/5 rejected at once (NestedTransactionError: transactionKeepingFailure inside the work of a transaction of the same pool: the inner call would wait for a second connection while the outer one holds the first, a pool deadlock. For a nested transaction use tx.transaction(...) or the option nested: NESTED_TRANSACTION.savepoint; for an independent one, a call outside the work); checked out afterwards: 0   [as expected]
  AFTER  the same with { nested: 'savepoint' }: the inner call becomes a SAVEPOINT on the outer connection
         -> 5/5 committed; audit rows: 5   [as expected]
  OK

[4] Nested transaction on the same pool, 5 concurrent callers, pool max 5
  drizzle-orm 1.0.0-rc.6, @hoshinotatsuya/pg-runtime 0.13.0
  BEFORE drizzle db.transaction calling db.transaction inside, 5 callers at once
         -> none of 5 settled after 3000 ms; connections checked out: 5/5, callers waiting for a connection: 5   [as expected]
  AFTER  transactionKeepingFailure inside transactionKeepingFailure (default nested: refuse)
         -> 5/5 rejected at once (NestedTransactionError: transactionKeepingFailure inside the work of a transaction of the same pool: the inner call would wait for a second connection while the outer one holds the first, a pool deadlock. For a nested transaction use tx.transaction(...) or the option nested: NESTED_TRANSACTION.savepoint; for an independent one, a call outside the work); checked out afterwards: 0   [as expected]
  AFTER  the same with { nested: 'savepoint' }: the inner call becomes a SAVEPOINT on the outer connection
         -> 5/5 committed; audit rows: 5   [as expected]
  OK

[5] Session SET behind PgBouncer (transaction mode, one server connection)
  drizzle-orm 0.45.4, @hoshinotatsuya/pg-runtime 0.13.0
  BEFORE instance A: db.transaction with SET app.tenant_id = 'tenant-a'; then instance B runs the diagnostic query
         -> B sees v = 'tenant-a', own_tx = true -> session state left on the server connection by A   [as expected]
  AFTER  the same work in transactionKeepingFailure(..., { transactionPooler: true })
         -> rejected before sending: PoolerIncompatibleError: incompatible with a pooler in transaction mode: SET without LOCAL stays on the server connection; problems: ["SET without LOCAL stays on the server connection"]; queryError.query: "SET app.tenant_id = 'tenant-a'"; B sees v = NULL, own_tx = true   [as expected]
  AFTER  withTenant(tx, 'tenant-a') instead (set_config(..., true): this transaction only)
         -> inside the transaction v = 'tenant-a'; B sees v = '', own_tx = true   [as expected]
  OK

[5] Session SET behind PgBouncer (transaction mode, one server connection)
  drizzle-orm 1.0.0-rc.6, @hoshinotatsuya/pg-runtime 0.13.0
  BEFORE instance A: db.transaction with SET app.tenant_id = 'tenant-a'; then instance B runs the diagnostic query
         -> B sees v = 'tenant-a', own_tx = true -> session state left on the server connection by A   [as expected]
  AFTER  the same work in transactionKeepingFailure(..., { transactionPooler: true })
         -> rejected before sending: PoolerIncompatibleError: incompatible with a pooler in transaction mode: SET without LOCAL stays on the server connection; problems: ["SET without LOCAL stays on the server connection"]; queryError.query: "SET app.tenant_id = 'tenant-a'"; B sees v = NULL, own_tx = true   [as expected]
  AFTER  withTenant(tx, 'tenant-a') instead (set_config(..., true): this transaction only)
         -> inside the transaction v = 'tenant-a'; B sees v = '', own_tx = true   [as expected]
  OK

[6] drizzle-orm 1.0's own driver, drizzle-orm/postgres (not supported here)
  drizzle-orm 0.45.4, @hoshinotatsuya/pg-runtime 0.13.0
  (drizzle-orm 0.45 has no drizzle-orm/postgres driver: nothing to run on this line)
  OK

[6] drizzle-orm 1.0's own driver, drizzle-orm/postgres (not supported here)
  drizzle-orm 1.0.0-rc.6, @hoshinotatsuya/pg-runtime 0.13.0
  DRIVER db.transaction: INSERT, then a failed statement that the work catches (COMMIT is answered with ROLLBACK)
         -> rejected: Error: COMMIT rolled back the transaction, because a statement in it failed earlier and its error was caught. Nothing in the transaction was saved.; rows stored: 0   [as expected]
  DRIVER db.transaction calling db.transaction inside, 2 callers at once on max: 2
         -> 2/2 rejected at once (@drizzle/postgres: this pool was used INSIDE its own transaction() callb…)   [as expected]
  DRIVER a plain db.execute on the pool inside db.transaction
         -> rejected at once: DrizzleQueryError (cause: Error: @drizzle/postgres: this pool was used INSIDE its own tr…)   [as expected]
  DRIVER db.transaction: INSERT, COMMIT executed, the server's answer lost
         -> rejected: Error: connection terminated unexpectedly; server answered COMMIT with "COMMIT"; rows stored: 1   [as expected]
  OK

reproductions: all 6 behaved as documented
```
