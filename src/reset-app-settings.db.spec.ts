import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool, type PoolClient } from 'pg';

import { CommitRolledBackError } from './commit-rolled-back.error';
import { SESSION_STATE_KIND } from './constants/session-state-kind.constant';
import { PoolerIncompatibleError } from './pooler-incompatible.error';
import { SessionStateLeakError } from './session-state-leak.error';
import { createTestDatabase } from './testing/test-database';
import { transactionKeepingFailure } from './transaction-keeping-failure';

const adminUrl = process.env.PG_TEST_URL;
const poolerUrl = process.env.PG_POOLER_URL;
const describeDb = adminUrl ? describe : describe.skip;
const describePooler = adminUrl && poolerUrl ? describe : describe.skip;

jest.setTimeout(30_000);

/** The database default of the library setting: what a fresh session sees. */
const DB_DEFAULT = 'db-default';

/** The schema of the suite database: a library setting with a default on the database. */
const SETUP = [
  'CREATE TABLE rows (v int NOT NULL)',
  `DO $$BEGIN EXECUTE format('ALTER DATABASE %I SET lib.marker = %L', current_database(), '${DB_DEFAULT}'); END$$`,
];

/** The user's work leaves the library setting in the session, bypassing the text filter. */
const LEAK_IN_DO = "DO $$BEGIN EXECUTE 'SELECT set_config(''lib.marker'', ''leaked'', ' || 'false)'; END$$";

/**
 * The options of the wrapper library: its own setting for the transaction and its reset at the end
 * of the work. A variable, not a literal in the call: the suite also compiles on code without
 * the option, where it simply has no effect (that is how "red before the fix" was observed).
 */
const libraryOptions = (transactionPooler: boolean) => ({
  transactionPooler,
  localSettings: { 'lib.marker': 'library' },
  resetAppSettings: ['lib.marker'],
});

/** A wrapper library over `transactionKeepingFailure`: the user's work inside its transaction. */
const withLibrary = <T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  transactionPooler: boolean,
  extra: Record<string, unknown> = {},
): Promise<{ value: T } | { error: unknown }> => {
  const options = { ...libraryOptions(transactionPooler), ...extra };
  return transactionKeepingFailure(drizzle({ client: pool }), (_tx, client) => work(client), options).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
};

/**
 * `resetAppSettings` on a real PgBouncer in transaction mode: ONE server
 * connection per database, the "neighbour" is a second client of the pooler on the same server
 * connection. The consumer scenario: a wrapper library sets its own setting for the
 * transaction and at the end of the work must reset its session value:
 * the user's work could have left it bypassing the text (`EXECUTE` in DO), and
 * the state check does not see own settings. Before 0.7.1 the reset was rejected by the pooler
 * filter itself (`set_config(…, false)` in any form), and the library had to go
 * around the connection wrapper.
 */
describePooler('resetAppSettings behind PgBouncer [requires PG_TEST_URL and PG_POOLER_URL]', () => {
  let database: { url: string; drop(): Promise<void> };
  let pool: Pool;
  let url: string;

  beforeEach(async () => {
    database = await createTestDatabase(adminUrl as string, SETUP);
    const target = new URL(poolerUrl as string);
    target.pathname = new URL(database.url).pathname;
    url = target.toString();
    pool = new Pool({ connectionString: url, max: 1 });
  });
  afterEach(async () => {
    await pool?.end();
    await database?.drop();
  });

  /** A query by a separate client: `through` is the pooler (the neighbour) or the server directly (a fresh session). */
  const look = async (
    through: string,
    text: string,
  ): Promise<{ row: Record<string, unknown>; pid: number }> => {
    const client = new Client({ connectionString: through });
    await client.connect();
    try {
      const { rows } = await client.query(`SELECT pg_backend_pid() AS pid, * FROM (${text}) AS probe`);
      const { pid, ...row } = rows[0] as { pid: number } & Record<string, unknown>;
      return { row, pid };
    } finally {
      await client.end();
    }
  };

  const MARKER = "SELECT current_setting('lib.marker', true) AS marker";

  it('the consumer scenario: a value left by the work bypassing the text does not reach the neighbour: the neighbour sees the same as a fresh session', async () => {
    let ourPid = 0;
    const outcome = await withLibrary(
      pool,
      async (client) => {
        ourPid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
        await client.query('INSERT INTO public.rows VALUES (1)');
        await client.query(LEAK_IN_DO);
        return 'done';
      },
      true,
    );
    expect(outcome).toEqual({ value: 'done' });
    const seen = await look(url, `${MARKER}, (SELECT count(*)::int FROM public.rows) AS written`);
    const fresh = await look(database.url, MARKER);
    // The neighbour is on the same server connection: otherwise the check proves nothing.
    expect(seen.pid).toBe(ourPid);
    expect(seen.row).toEqual({ marker: DB_DEFAULT, written: 1 });
    expect(fresh.row).toEqual({ marker: DB_DEFAULT });
  });

  it('the reset does not declare a setting that was not in the session: the neighbour sees NULL, like a fresh session', async () => {
    const outcome = await withLibrary(pool, async () => 'done', true, {
      localSettings: {},
      resetAppSettings: ['lib.never_set'],
    });
    expect(outcome).toEqual({ value: 'done' });
    const seen = await look(url, "SELECT current_setting('lib.never_set', true) AS never");
    const fresh = await look(database.url, "SELECT current_setting('lib.never_set', true) AS never");
    expect([seen.row, fresh.row]).toEqual([{ never: null }, { never: null }]);
  });

  // The counterpart: the same reset form from the user's work is still refused by the filter,
  // and the library option does not open it.
  it.each([
    ['RESET lib.marker', []],
    ["SELECT set_config('lib.marker', NULL, false)", []],
    ["SELECT set_config('lib.marker', '', false)", []],
    ['SELECT set_config($1, NULL, $2)', ['lib.marker', false]],
  ])(
    'the user work with the same reset (%s): PoolerIncompatibleError, it did not reach the server',
    async (text, values) => {
      let sent = false;
      const outcome = await withLibrary(
        pool,
        async (client) => {
          await client.query(text, values);
          sent = true;
        },
        true,
      );
      expect(outcome).toEqual({ error: expect.any(PoolerIncompatibleError) });
      expect(sent).toBe(false);
    },
  );

  it('the reset does not mask the check: a Postgres setting left bypassing the text is still SessionStateLeakError', async () => {
    const outcome = await withLibrary(
      pool,
      async (client) => {
        await client.query(LEAK_IN_DO);
        await client.query(
          "DO $$BEGIN EXECUTE 'SELECT set_config(''work_mem'', ''7MB'', ' || 'false)'; END$$",
        );
      },
      true,
    );
    expect(outcome).toEqual({ error: expect.any(SessionStateLeakError) });
    const error = (outcome as { error: SessionStateLeakError }).error;
    expect([error.committed, error.changes]).toEqual([
      true,
      [
        expect.objectContaining({
          kind: SESSION_STATE_KIND.setting,
          change: 'appeared',
          item: 'work_mem = 7168',
        }),
      ],
    ]);
    // The own setting is reset here too: the reset runs before COMMIT, and the check after it.
    expect((await look(url, MARKER)).row).toEqual({ marker: DB_DEFAULT });
  });

  it('the work caught a query failure and returned success: the reset in an aborted transaction does not replace CommitRolledBackError', async () => {
    const outcome = await withLibrary(
      pool,
      async (client) => {
        await client.query('INSERT INTO public.rows VALUES (1)');
        await client.query('SELECT 1 / 0').catch(() => undefined);
        return 'returned success';
      },
      true,
    );
    expect(outcome).toEqual({ error: expect.any(CommitRolledBackError) });
    expect((await look(url, 'SELECT count(*)::int AS written FROM public.rows')).row).toEqual({ written: 0 });
  });
});

/**
 * Without a pooler: the same reset on a pool connection (max=1: the next transaction
 * gets the same connection), on its own and together with the `resetSession` cleanup.
 */
describeDb('resetAppSettings without a pooler [requires PG_TEST_URL]', () => {
  let database: { url: string; drop(): Promise<void> };
  let pool: Pool;

  beforeEach(async () => {
    database = await createTestDatabase(adminUrl as string, SETUP);
  });
  afterEach(async () => {
    await pool?.end();
    await database?.drop();
  });

  const next = async (): Promise<Record<string, unknown> | undefined> =>
    transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
      const { rows } = await client.query(
        "SELECT current_setting('lib.marker', true) AS marker, current_setting('search_path') AS path",
      );
      return rows[0] as Record<string, unknown>;
    });

  it('the work set the library setting at session level: the next owner of the connection sees the database default', async () => {
    pool = new Pool({ connectionString: database.url, max: 1 });
    const outcome = await withLibrary(
      pool,
      async (client) => {
        await client.query("SELECT set_config('lib.marker', 'leaked', false)");
        return 'done';
      },
      false,
    );
    expect(outcome).toEqual({ value: 'done' });
    expect(await next()).toEqual({ marker: DB_DEFAULT, path: '"$user", public' });
  });

  it('together with resetSession (the connect baseline): the connect settings stay, the library setting is reset', async () => {
    pool = new Pool({ connectionString: database.url, max: 1 });
    pool.on('connect', (client) => {
      client.query('SET search_path = pg_catalog, public').catch(() => undefined);
    });
    const outcome = await withLibrary(
      pool,
      async (client) => {
        await client.query("SELECT set_config('lib.marker', 'leaked', false)");
        await client.query("SET search_path = 'leaked'");
        return 'done';
      },
      false,
      { resetSession: true },
    );
    expect(outcome).toEqual({ value: 'done' });
    expect(await next()).toEqual({ marker: DB_DEFAULT, path: 'pg_catalog, public' });
    expect(pool.totalCount).toBe(1);
  });

  it.each([
    [['work_mem'], 'a Postgres setting without a prefix'],
    [['lib.'], 'an incomplete name'],
    [['lib.marker; DROP TABLE rows'], 'not a name'],
    [[''], 'an empty name'],
    [[1], 'not a string'],
    ['lib.marker', 'not an array'],
  ] as const satisfies ReadonlyArray<readonly [unknown, string]>)(
    'resetAppSettings %j (%s): refused before connecting',
    async (names, _why) => {
      pool = new Pool({ connectionString: database.url, max: 1 });
      const outcome = await withLibrary(pool, async () => 'not reached', false, { resetAppSettings: names });
      expect(outcome).toEqual({
        error: expect.objectContaining({ message: expect.stringContaining('resetAppSettings') }),
      });
      expect(pool.totalCount).toBe(0);
    },
  );

  it('under a savepoint: refused: a reset in the middle of the outer transaction would remove its settings', async () => {
    pool = new Pool({ connectionString: database.url, max: 1 });
    const outcome = await transactionKeepingFailure(drizzle({ client: pool }), async () => {
      const inner = { nested: 'savepoint' as const, resetAppSettings: ['lib.marker'] };
      return transactionKeepingFailure(drizzle({ client: pool }), async () => 'not reached', inner).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    });
    expect(outcome).toEqual({
      error: expect.objectContaining({ message: expect.stringContaining('resetAppSettings') }),
    });
  });
});
