# Changelog

All notable changes to `@hoshinotatsuya/pg-runtime` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package uses
[Semantic Versioning](https://semver.org/) with the pre-1.0 convention: a **minor** bump may break the API,
a **patch** bump never does. Every breaking release has a "Migration" subsection.

## [0.13.2] - 2026-12-14

### Documentation

- `SECURITY.md`: how to report a vulnerability privately (a GitHub private security advisory), what to
  expect and which versions get fixes; both READMEs link it.

### Tests

- Two retry-cancellation specs (`cancellation in the pause between retries`, `a retry pause above the timer
  limit is clamped`) started their abort timer at the start of the test, so on a busy machine the abort
  could land in the attempt instead of the pause and the spec failed with the 40001 `DatabaseError`. The
  abort is now scheduled from `observer.attemptFailed`, which runs right before the pause. Checked by
  mutation: a pause that ignores the signal, an abort not wrapped in `TransactionRetryAbortedError` and
  an unclamped pause each fail a spec.

## [0.13.1] - 2026-12-08

No change in behaviour: the support statement, the reproductions and CI (two source comments now say 15–19).

### Changed

- Postgres 19 is supported and tested: the full suite (both drizzle lines, PgBouncer 1.26.1 in front) and all six
  reproductions passed on PostgreSQL 19.0 (`postgres:19-alpine`). The README (English and Russian) says 15–19
  instead of "15–18; 19 is not tested yet"; Postgres below 15 is still not tested.
- CI: `19` in the Postgres matrix of the `test` job; the `repro` job runs the reproductions a second time on
  `postgres:19-alpine`.
- `repro/compose.yml`: `REPRO_PG_IMAGE` replaces the Postgres image (the default stays 17.11 pinned by digest), and
  `repro/run.sh` prints the server version the run got (`SHOW server_version`), so a run on another image says
  which server it measured. Documented in `repro/README.md`.

## [0.13.0] - 2026-12-08

### Added

- **`CommitRolledBackError.cause`: the query that aborted the transaction.** When the work catches a failed query
  and returns, Postgres answers COMMIT with ROLLBACK; the error used to say only that, leaving the caller to guess
  which statement failed. It now carries, in `cause`, the last server error (a SQLSTATE other than `25P02`) of a
  query sent through `tx` or the work's connection: a failure inside a savepoint that was rolled back comes before
  it and is not reported, and the `25P02` failures after the abort are skipped. The package attaches one rejection
  handler to each such query's promise; the promise the work gets is the same one. Measured against 0.12.0 on
  drizzle-orm 0.45.4 (three alternating rounds each, `bench/results/2026-12-08/`): the wrapper's median moved by
  +0.5% to +2.1%, within the −1.6% to +3.3% that the baseline itself moved. Spec on a real database on both
  drizzle lines (`src/transaction-keeping-failure.db.spec.ts`); mutations (no cause, `25P02` counted) turn it red.
- `repro/06-drizzle-postgres-driver.mjs`: what drizzle-orm 1.0's own driver, `drizzle-orm/postgres`, does on the
  three rows that remain on node-postgres in 1.0 (it rejects a COMMIT answered with ROLLBACK, refuses pool use
  inside a transaction, and reports a lost COMMIT answer as an ordinary error, the row stored). This package does
  not support that driver; the script shows the difference.

### Changed

- **(breaking) The drizzle-orm 1.0 peer range is `>=1.0.0-rc.6 <1.0.0-rc.7`** (was `<2`). The package builds
  drizzle's transaction from drizzle's internals (`db._.session`, the `NodePgSession` / `NodePgTransaction`
  constructors), which have changed between release candidates; the range now admits only the release candidate
  the suite runs on, and `src/peer-range.spec.ts` holds it there. The 0.45 range is unchanged.
- `examples/commit-outcome.ts`: the `pg_xact_status()` lookup is `transactionStatus()`, and a failed lookup (the
  server unreachable, or an id ahead of the server as after a failover to an asynchronous standby: "transaction ID …
  is in the future") is `unknown` instead of an exception. Specs on both drizzle lines.
- README (English and Russian): "Why not X?" has a row for `drizzle-orm/postgres` and an honest row for postgres.js
  and Kysely, which already reject a COMMIT answered with ROLLBACK by default (postgres.js 4, Kysely 0.29.8 /
  0.28.19); a transaction id means something only on the same cluster and timeline (failover); listing a parameter
  in PgBouncer's `track_extra_parameters` does not track a `SET` after connecting unless the server reports that
  parameter, so `SET app.*` still leaks; the limits name the dependency on drizzle's internals, the unsupported
  `drizzle-orm/postgres` driver and the package's age; the cost section states the round-to-round spread against
  the lower round (a median of 19%, up to 40%).
- The JSDoc of `transactionKeepingFailure` lists the four defects drizzle-orm 1.0 fixed, as the README does.

### Migration

- A project on a drizzle-orm 1.0 release candidate other than rc.6 gets a peer-dependency warning (or error, with
  strict peers): stay on rc.6 until the package moves, or override knowingly.

## [0.12.0] - 2026-12-07

### Fixed

- **A committed transaction was reported as an ordinary failure when `client_min_messages = error`.** After COMMIT
  without a server answer (a broken connection, or pg's client-side `query_timeout` on a slow COMMIT) the package
  sends ROLLBACK on the same connection and treats "succeeded without warning 25P01" as "COMMIT never reached the
  server", throwing the original failure. With `client_min_messages = error` (set on a role, a database or the
  connection) the warning is never sent, so a COMMIT the server had executed was reported as the plain timeout, and a
  caller that retries failed transactions wrote it twice. Measured on Postgres 17.11 with a deferred trigger that makes
  COMMIT take 450 ms and `query_timeout: 300`. The ROLLBACK now goes in one message with
  `SELECT current_setting('client_min_messages')`; when that level suppresses warnings, or cannot be read, the outcome
  is `CommitOutcomeUnknownError`. Spec on a real database on both drizzle lines (`src/connection-failure.db.spec.ts`,
  a slow COMMIT outliving `query_timeout`, with the default level and with `error`).

### Changed

- **(breaking, message text only)** `CommitOutcomeUnknownError`'s message no longer says that the connection broke:
  it says that COMMIT was sent and its answer did not arrive (the connection broke or the client timed out). In the
  timeout case the connection is healthy and goes back to the pool, which the old text contradicted. The new
  `detail` field says why the package could not tell the outcome (`client_min_messages = error`), when it knows.
- README (English and Russian): a section "When COMMIT's answer is lost" with what the package can prove and a
  `pg_xact_status()` recipe for finding out the outcome (`examples/commit-outcome.ts`, run by the test suite on both
  drizzle lines against a COMMIT slower than `query_timeout`: once committed, once refused at COMMIT); the `query_timeout` limit names its side effects
  (client-side only, the server keeps running the statement) and its companions (`statement_timeout`, keepalive);
  savepoints are subtransactions (more than 64 overflow the per-backend cache); the diagnostic query for a leaked
  setting holds only over the simple query protocol and outside your own transaction, and its `own_tx = false`
  points at your own pool (PgBouncer never hands an open transaction to another client); the pooler section names
  the parameters PgBouncer does track and `server_reset_query_always`; PostgreSQL 19 is named as not tested yet; the
  `db.transaction` table cites issue #1687 (closed by the drizzle team) for the nested call and no longer calls a
  lost COMMIT answer a drizzle defect.
- `bench/capacity.cjs`: rounds with the variant order shuffled per round and concurrency (seeded, printed), 30 s
  cells after 2 s of warm-up on an emptied table, a summary with the median and the lowest and highest round,
  `BENCH_LINE` to run against the drizzle-orm 0.45.4 / 1.0.0-rc.6 lines of `repro/`, `BENCH_FIRST_ROUND` to run each
  round as its own process, and `--summary <outputs>` to summarize saved rounds. The README's cost section now comes
  from five rounds per drizzle line (2026-12-07; raw output in `bench/results/2026-12-07/`), says that the
  `transactionPooler` rows are measured without PgBouncer, names the `pg_locks` reads of the state check (keep it off
  the hot paths of a loaded database), and explains why the transaction timeouts cost a round trip of their own.
- `repro/compose.yml`: Postgres pinned by tag and digest to 17.11 (`postgres:17.11-alpine@sha256:…`; the mutable
  `17-alpine` tag already points at 17.12);
  `repro/README.md` regenerated from a run of 0.12.0.

### Migration

- Code that matched `CommitOutcomeUnknownError`'s message text must match the class (as the README always
  advised). Code that relied on "no 25P01 means not committed" under `client_min_messages = error` now gets
  `CommitOutcomeUnknownError` for those cases, as it should have.

## [0.11.1] - 2026-12-07

Documentation only: no code changes.

### Changed

- README (English and Russian): the cost numbers are replaced by a new "Cost" section with the two runs of
  `bench/capacity.cjs` of 2026-12-07 (Apple M4, Node.js 24.22.1, Postgres 17.11 in Docker, drizzle-orm 0.45.2,
  pg 8.18.0, pool 10, one INSERT per transaction), the conditions and the run-to-run noise (with 10 callers
  `db.transaction` itself differed by 28% between the runs). The old figures (2.2 / 8.9 / 8.9 and 1.8–2.1 / 4.8–4.9 /
  5.4–5.5 k tx/s) did not match these runs. The claim "timeouts cost a few percent for ten queries" is removed: it
  was not measured.
- README: `TransactionConnectionLostError` comes once the work returns; a work that never returns holds the
  connection, as drizzle 1.0 does (#6701). Named in the failure table, the errors table and the limits.
- README: the after-transaction state check under `transactionPooler` catches built-in parameters changed from DO
  blocks, functions and `EXECUTE`, not custom `app.*` parameters set that way (they are not in `pg_settings`).
- README: a connection whose ROLLBACK failed goes back to the pool as healthy on drizzle 0.45 only while its socket
  still looks open; pg-pool drops a client that already knows its socket is gone.
- README: the Upstream column of the `db.transaction` table is brought to the state of 2026-12-07 (#6341, #6114 and
  #6437 closed as fixed in 1.0.0-rc.5, #6622 in rc.6, PR #6574 for #6572).

## [0.11.0] - 2026-12-07

### Changed

- **(breaking)** An error the package raises from inside a query (`PoolerIncompatibleError`,
  `TransactionClientMisuseError` for a query through a `tx` whose work has ended) now reaches the caller of
  `transactionKeepingFailure`, `withAdvisoryLock`, `withTenant` and a nested (savepoint) call as itself, also when the
  query went through `tx`. It used to arrive as the `cause` of drizzle's `DrizzleQueryError` (drizzle wraps whatever
  its query threw), so `error instanceof PoolerIncompatibleError`, as the README's pooler example wrote it, was false.
  drizzle's error is kept as the new non-enumerable `queryError` field (`query`, `params`; its `cause` is the error
  itself). `wrapFailure`, `retry.when` and the observer see the unwrapped error too. Only the package's own query
  refusals are unwrapped: a server error through `tx`, a `DrizzleQueryError` around any other error and the
  caller's own wrappers are thrown as before. The same on drizzle-orm 0.45 and 1.0; specs on a real database on
  both lines (`src/query-hook-errors.db.spec.ts`).

### Migration

- Code that checked `error.cause instanceof PoolerIncompatibleError` (or `TransactionClientMisuseError`) on what
  these functions threw must check `error instanceof PoolerIncompatibleError`. A walk of the `cause` chain that
  starts at the error itself needs no change. The statement text that used to be in drizzle's message is in
  `error.queryError?.query`.
- A query through `tx` after the work ended, called outside the package's functions (a promise that outlived the
  work), still rejects with drizzle's `DrizzleQueryError`, the package's error in its `cause`: there is no call of
  the package around it to unwrap it.

### Added

- `repro/`: the README's "Why not db.transaction?" table as scripts you can run (`sh repro/run.sh`): a failed
  BEGIN, COMMIT answered with ROLLBACK, a break after COMMIT, a nested call on the same pool, a session `SET`
  behind PgBouncer, each with drizzle's `db.transaction` next to `transactionKeepingFailure`, on drizzle-orm 0.45.4
  and 1.0.0-rc.6, against Postgres 17 and PgBouncer 1.26.1. A script exits non-zero when an outcome differs from the
  documented one; the CI job `repro` runs them. Not part of the npm package.
- The consumer matrix (`test:consumers`, run before publishing) installs drizzle-orm 1.0.0-rc.6 too: CommonJS
  consumers (`commonjs`, `nodenext`, with ts-jest) and ESM consumers (`bundler`, `nodenext`, TypeScript 6 and 7).

### Fixed (documentation)

- The pooler example in the README (`error instanceof PoolerIncompatibleError`) now holds when the refused
  statement went through `tx` (see Changed); a spec runs it on a real database on each drizzle-orm line, and the
  Errors section lists `queryError` and says which errors are unwrapped and which are not.
- README: "Reproduce it yourself" link, and the diagnostic query for a leaked session setting behind a pooler
  (`current_setting(…)` with `now() = statement_timestamp()`).

## [0.10.0] - 2026-11-29

### Added

- drizzle-orm 1.0 support: the peer range is `>=0.45.2 <0.46 || >=1.0.0-rc.6 <2`. The behaviour is the same on
  both lines; the one place that differs (0.45 keeps the relational schema in `session.schema`, 1.0 keeps the
  relations config in `session.relations`, and its transaction constructor takes a fifth argument) is a single
  internal adapter typed from the installed drizzle-orm, without casts to `any`. A database not built by
  `drizzle(...)` now gets the defaults of the installed line (a fresh `drizzle({ client: pool })`) instead of
  defaults written for 0.45.
- `pnpm test` runs the suite twice, one run after the other, each through jest-groups: against drizzle-orm 0.45.2
  and against 1.0.0-rc.6 (the workspace package `test-deps/drizzle-1`, `jest.drizzle-1.config.js`);
  `pnpm typecheck` also checks the sources, specs and examples against 1.0 (`tsconfig.drizzle-1.json`).
- `src/drizzle-own-transaction.db.spec.ts`: drizzle's own `db.transaction` on each line, defect by defect, the
  evidence behind the new "Why not db.transaction?" table in the README.
- README: a first screen (the problem in one sentence, install, a 15-line example from
  `examples/replace-db-transaction.ts`, "Why not X?" with a per-line table and upstream links, "What it does"),
  a requirements table for both drizzle-orm lines, a contents list; the reference material is unchanged below it.

### Changed

- **(breaking)** All error messages, log lines, warnings, code comments and test names are now in English
  (they used to be in Russian). Anyone who matched message text must update the match, or better, match on the
  error class, `code` and fields, as the README recommends. Behaviour and the API are unchanged.
- The examples and messages use `drizzle({ client: pool })`: drizzle-orm 1.0 reads the pool only from that form,
  and `drizzle(pool)` there builds a separate pool from default settings.

### Migration

- Replace matches on Russian message fragments with the English text, or switch them to `instanceof` checks and
  error fields.
- On drizzle-orm 1.0, build the database with `drizzle({ client: pool })`, not `drizzle(pool)`.

## [0.9.1] - 2026-11-21

### Changed

- First public release as `@hoshinotatsuya/pg-runtime`, MIT; documentation in English (`README.md`) and
  Russian (`README.ru.md`), this changelog; no functional changes.
- README code samples live in `examples/*.ts`: they are type-checked against the real API by
  `pnpm typecheck`, the README is checked to quote them verbatim, and two of them run against a real
  Postgres in the test suite.
- Dev dependencies: `@hoshinotatsuya/arch-gates` 0.12.2, `@hoshinotatsuya/jest-groups` 0.7.2.
- CI moved to GitHub Actions (`ci.yml`: typecheck, lint, tests on Postgres + PgBouncer, consumer matrix,
  build; `release.yml`: npm trusted publishing on a `vX.Y.Z` tag).

## [0.9.0] - 2026-11-21

New refusals where there used to be a silent success. Breaking changes are marked **(breaking)**.

### Fixed

- `withSessionAdvisoryLock` no longer returns a connection with an open transaction to the pool. After the
  work, a parameterless simple-protocol query `SELECT now() <> statement_timestamp()` detects an open or
  aborted (25P02) transaction; the connection is destroyed (the server rolls back and releases the lock) and
  the call fails with `TransactionLeftOpenError` (the work's own failure, if any, is in `cause`). One extra
  query per call. **(breaking)**
- A server-side session break during `withSessionAdvisoryLock` work is `AdvisoryLockLostError` (a subclass of
  `TransactionConnectionLostError`, stage `work`), not a silent success: the server had released the lock and
  another session could take it before the work returned. **(breaking)**
- A manual `COMMIT`/`ROLLBACK` inside the work followed by a failure is `ManualTransactionControlError` (the
  work's failure in `cause`) and is never retried — previously each retry re-ran the work after a partial
  commit. **(breaking)**
- `connection-before-work` retries no longer repeat what a retry cannot fix: programming errors (`TypeError`,
  `RangeError`, `ReferenceError` in the chain) and connection refusals of class 28 (password, role, pg_hba) and
  3D000 (no database). 53300 and 57P03 are still retried.
- A throwing `retry.when` or `wrapFailure` callback yields `TransactionCallbackError` (`callback`,
  `callbackError`, original failure in `cause`); `attemptFailed` is still reported, no retry. **(breaking)**
- A query of a rolled-back savepoint that outlived it (timer, forgotten `await`) is
  `TransactionClientMisuseError` instead of a write into the outer transaction; both paths (raw client and the
  savepoint's `tx.execute`) are closed, including a `client.query` reference taken in advance.
- The work cannot remove the package's connection listeners: `removeAllListeners`/`off`/`removeListener`
  through the work's client remove only listeners added through it. Listeners the work added and did not
  remove are removed when the work ends (transaction, savepoint, session lock).
- `withTenant` requires a transaction: type `SqlExecutor & TransactionHandle` and a runtime `rollback` check.
  A tenant id, `localSettings` values and string lock keys containing NUL or a lone surrogate are a
  `RangeError` before any query (the driver used to replace lone surrogates with U+FFFD, so two different
  tenants or keys could collide). **(breaking)**
- A `null`/`undefined` database in every entry point is a clear "the database must be over a pg pool" error,
  not a `TypeError`.
- Error messages are built without throwing on values without a prototype, throwing `Symbol.toPrimitive` or
  `message` getters; `toError` keeps the original value in `cause`.
- `$…$` quote detection is linear (7 500 quoted strings used to cost ×70 the time of 750).

### Documented limits

- The pool's `query_timeout` is mandatory: BEGIN and COMMIT have no ceiling of their own.
- `COMMIT; BEGIN` inside the work is not detected.

### Migration

- `withSessionAdvisoryLock` work must close its own transactions (`COMMIT`/`ROLLBACK` in `finally`); handle
  `TransactionLeftOpenError` and `AdvisoryLockLostError` (or `TransactionConnectionLostError`).
- Do not control the transaction inside the work: `ManualTransactionControlError` is never retried.
- Call `withTenant` only with the work's `tx`, not with the root `db`.
- Do not pass NUL or lone surrogates in tenant ids, `localSettings` and lock keys.
- A failure of your `retry.when`/`wrapFailure` now arrives as `TransactionCallbackError.callbackError`.
- Set `query_timeout` on the pool.

## [0.8.0] - 2026-11-17

Second external audit: every claim was re-checked by an executable probe; true claims fixed, false ones pinned
by tests.

### Fixed

- Advisory-lock polling (`pg_try_*`) honours `timeoutMs` and `signal`; on a frozen network the connection is
  destroyed instead of hanging until the OS TCP timeout. `pg_advisory_unlock` has a 5 s ceiling.
- `withSessionAdvisoryLock` guards the work's client like a transaction does: `release()` and `end()` are
  `TransactionClientMisuseError`. **(breaking)**
- `withSessionAdvisoryLock` inside the work of a transaction on the same pool is `NestedTransactionError`
  (it would wait for a second connection while the transaction holds the first). **(breaking)**
- `client.end()` inside transaction work is `TransactionClientMisuseError` (`CLIENT_MISUSE.end`); the
  transaction is rolled back on a healthy connection.
- `retry.on: ['lock-timeout']` also retries `AdvisoryLockTimeoutError` of `withAdvisoryLock` (it now carries
  `code = '55P03'`).
- `$…$` strings are data except where Postgres executes them (`DO`, function bodies, `EXECUTE` in PL/pgSQL);
  inside executable bodies a statement also starts after `BEGIN`/`THEN`/`ELSE`/`LOOP`.
- `assertPoolerCompatible` reads startup parameters with pg's own code: host-less connection strings,
  `PGOPTIONS` and `pg.defaults` are now checked. **(breaking)**
- `localSettings` with the same parameter spelled in two cases is refused. **(breaking)**
- `withTenant` accepts multi-part parameter names (`app.context.tenant_id`).
- A baseline that `resetSession` cannot restore fails at stage `work` (ROLLBACK, healthy connection) instead of
  being treated as a BEGIN failure.
- Under a savepoint, `transactionPooler: true` without it on the outer transaction is refused.
- `withSessionAdvisoryLock` accepts a pg `Pool` as well as drizzle over it.
- `retryDelayMs` no longer returns `NaN` for attempt ≥ 1025; a late `release()` after a cancelled pool wait no
  longer causes an unhandled rejection.

### Migration

Do not call `client.release()`/`client.end()` from `withSessionAdvisoryLock` work; do not call it inside a
transaction of the same pool; remove `PGOPTIONS`/`pg.defaults.*_timeout` behind a transaction pooler; do not
spell one parameter twice in `localSettings`.

## [0.7.2] - 2026-11-17

### Fixed

- Declarations for ESM consumers: the build emits a `.d.mts` next to each `.d.ts`, and `exports` serves
  `.d.mts` under `import` and `.d.ts` under `require` (same JS). ESM consumers used to get TS2345 on
  `withTenant(tx)` with their own `db.transaction`.
- The consumer matrix gained `nodenext-esm`, latest drizzle-orm/pg and TypeScript 7 cases.

## [0.7.1] - 2026-11-17

### Added

- `resetAppSettings: string[]`: the package itself resets the listed custom parameters (`prefix.name`) to the
  session default after the work and before COMMIT (`set_config(name, NULL, false)`, only for parameters
  present in the session). Meant for wrapper libraries whose own parameter could be left session-wide by user
  work under a transaction pooler.

## [0.7.0] - 2026-11-16

### Changed

- **(breaking)** `transactionPooler: true` is stricter. Refused before sending: temporary objects that outlive
  the transaction, `set_config` whose `is_local` is not proven `true` (literal or parameter **value**),
  statements hidden behind comments inside strings, `DEALLOCATE`, `LOAD`, `pg_advisory_unlock_all()`,
  `dblink_connect`, `pg_replication_origin_session_setup`. Unparseable text is refused.
- New second line of defence: the server connection state is snapshotted in the same message as BEGIN and as
  COMMIT/ROLLBACK; a difference is `SessionStateLeakError` (`changes`, `committed`, `verified`, `probeError`,
  kinds in `SESSION_STATE_KIND`). `sessionStateCheck: false` turns it off.
- `withSessionAdvisoryLock` with `transactionPooler: true` is refused.
- **(breaking)** `resetSession: true` restores the state after `pool.on('connect')` (`sessionBaseline:
  'connect'`, default) instead of session defaults; `'defaults'` keeps the old behaviour. Temporary objects,
  WITH HOLD cursors or session locks present after connect fail the first such transaction. The `role`
  snapshot column now has two items (`current_user = …`, `session_user = …`).

### Migration

Rewrite refused statements to transaction-scoped forms (`ON COMMIT DROP`, `SET LOCAL`,
`set_config(…, true)`, `pg_advisory_xact_lock`); use the `isolationLevel` option instead of
`SET TRANSACTION ISOLATION LEVEL` as the first statement; treat `SessionStateLeakError` as a programming error
(with `committed: true` do not retry). Use `sessionBaseline: 'defaults'` for the old cleanup.

## [0.6.1] - 2026-11-15

### Changed

- `TIMER_LIMIT` moved to its own module; the root export is unchanged.

## [0.6.0] - 2026-11-15

### Added

- `TransactionConnectionLostError`: a server-side session break no longer crashes the process with an
  unhandled `'error'` event.
- `CommitOutcomeUnknownError` for a connection lost after COMMIT was sent; never retried.
- `NestedTransactionError` for a nested call on the same pool (it used to deadlock the pool);
  `nested: NESTED_TRANSACTION.savepoint` for a savepoint instead.
- `rollbackTimeoutMs` (default 5 s), `TransactionRetryAbortedError`, `retry.on` (`RETRY_REASON`) and
  `retry.when`, `withTenant` and `localSettings`, `withAdvisoryLock` and `withSessionAdvisoryLock`,
  `observer` and `poolStats`, `resetSession` and `transactionPooler`.

### Migration

Catch `TransactionRetryAbortedError` (with `reason === signal.reason`) instead of comparing to
`signal.reason`; treat `CommitOutcomeUnknownError` as "maybe committed"; move independent transactions out of
the work or use `nested: savepoint`; handle `TransactionConnectionLostError`.

## [0.5.0] - 2026-11-15

### Changed

- **(breaking)** The default transaction type comes from the consumer's database (`TransactionOf<Db>`),
  `PlainTransaction` is removed; type parameters are `<T, Db, Tx>`.
- Consumer matrix (`pnpm run test:consumers`), `exports` map gate, deep-frozen exported dictionaries.

### Migration

Replace `PlainTransaction` with `TransactionOf<typeof db>`. Annotated work is unchanged.

## [0.4.1] - 2026-11-15

### Changed

- Transaction timeouts are sent in one query instead of one per setting.

## [0.4.0] - 2026-11-15

### Changed

- Retries on 40001/40P01 without `backoffMs` wait (base 25 ms, ×2 per attempt, full jitter) instead of
  retrying immediately. An explicit `backoffMs: 0` still means no pause.

## [0.3.3] - 2026-11-15

### Fixed

- The guarded client exposes own instance properties unbound, so `jest.spyOn(client, 'query')` works.

## [0.3.2] - 2026-11-14

### Fixed

- `tx.*` is guarded like the raw client: a query through `tx` after the work returned is
  `TransactionClientMisuseError` instead of an autocommit outside the transaction.

## [0.3.0] - 2026-11-14

### Changed

- The transaction inherits the database's dialect (`casing`), schema (`tx.query.*`), logger and cache, like
  `db.transaction`.
- `client.release()` inside the work and `client.query` after the end are `TransactionClientMisuseError`.
- `signal` cancels before connecting, while waiting for a pool connection and between retries.

### Migration

Transaction queries now go through the database logger and cache; `release()` from the work throws.

## [0.2.0] - 2026-11-14

### Added

- Transaction options: `isolationLevel`, `readOnly`, `deferrable`, `lockTimeoutMs`, `statementTimeoutMs`,
  `idleInTransactionTimeoutMs` (transaction-scoped `set_config`), `retry` on 40001/40P01,
  `ManualTransactionControlError`, pool detection by shape instead of `instanceof`.

## [0.1.0] – [0.1.4] - 2026-11-10

### Added

- `transactionKeepingFailure`: BEGIN inside `try`, the original failure is rethrown, a connection whose
  rollback failed is destroyed, COMMIT answered with ROLLBACK is `CommitRolledBackError`; structural types
  (`PoolDatabase`, `TransactionHandle`, 0.1.2); the transaction's `PoolClient` as the second argument of the
  work (0.1.4).
