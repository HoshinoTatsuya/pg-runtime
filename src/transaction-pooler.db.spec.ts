import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool, type PoolClient } from 'pg';

import { CommitRolledBackError } from './commit-rolled-back.error';
import { COMMIT_PROBE } from './constants/commit-probe.constant';
import { ISOLATION_LEVEL } from './constants/isolation-level.constant';
import { SESSION_STATE_KIND } from './constants/session-state-kind.constant';
import { ManualTransactionControlError } from './manual-transaction-control.error';
import { PoolerIncompatibleError } from './pooler-incompatible.error';
import { SessionStateLeakError } from './session-state-leak.error';
import { createTestDatabase } from './testing/test-database';
import { transactionKeepingFailure } from './transaction-keeping-failure';
import { withAdvisoryLock } from './with-advisory-lock';
import { withSessionAdvisoryLock } from './with-session-advisory-lock';
import { withTenant } from './with-tenant';

const adminUrl = process.env.PG_TEST_URL;
const poolerUrl = process.env.PG_POOLER_URL;
const describePooler = adminUrl && poolerUrl ? describe : describe.skip;

jest.setTimeout(30_000);

/**
 * A real PgBouncer in transaction mode (`scripts/with-pgbouncer.sh`): the pooler has
 * ONE server connection per database, and everything session-level our
 * transaction left behind is seen by the next client of the pooler, the "neighbour". Every test has its own
 * database, that is, its own pooler server connection: the tests do not see each other.
 */
describePooler('transactionPooler on a real PgBouncer [requires PG_TEST_URL and PG_POOLER_URL]', () => {
  const role = `pooler_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let database: { url: string; drop(): Promise<void> };
  let pool: Pool;
  let url: string;

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE ${role} NOLOGIN`);
    await admin.end();
  });
  afterAll(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  });
  beforeEach(async () => {
    database = await createTestDatabase(adminUrl as string, [
      'CREATE TABLE rows (v int NOT NULL)',
      `GRANT ALL ON rows TO ${role}`,
    ]);
    const target = new URL(poolerUrl as string);
    target.pathname = new URL(database.url).pathname;
    url = target.toString();
    pool = new Pool({ connectionString: url, max: 2 });
  });
  afterEach(async () => {
    await pool?.end();
    await database?.drop();
  });

  /** A neighbour query: a separate pooler client, outside our transactions. */
  const neighbor = async <R>(text: string): Promise<{ row: R; pid: number }> => {
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      const { rows } = await client.query(`SELECT pg_backend_pid() AS pid, * FROM (${text}) AS probe`);
      const { pid, ...row } = rows[0] as { pid: number } & Record<string, unknown>;
      return { row: row as R, pid };
    } finally {
      await client.end();
    }
  };

  const run = <T>(work: (tx: never, client: PoolClient) => Promise<T>, options = {}) =>
    transactionKeepingFailure(drizzle({ client: pool }), work as never, {
      transactionPooler: true,
      ...options,
    }).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );

  const ourPid = async (): Promise<number> =>
    transactionKeepingFailure(
      drizzle({ client: pool }),
      async (_tx, client) =>
        (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid,
      { transactionPooler: true },
    ) as Promise<number>;

  // Forms the query text does not show (EXECUTE of a string in a DO block): they are caught by
  // the server connection state check after the transaction.
  it.each([
    [
      "DO $$BEGIN EXECUTE 'SET search_path = ' || 'leaked'; END$$",
      SESSION_STATE_KIND.setting,
      'search_path = leaked',
    ],
    [
      "DO $$BEGIN EXECUTE 'SELECT set_config(''work_mem'', ''7MB'', ' || 'false)'; END$$",
      SESSION_STATE_KIND.setting,
      'work_mem = 7168',
    ],
    [
      "DO $$BEGIN EXECUTE 'CREATE TEMP TABLE leak_' || 't (x int)'; END$$",
      SESSION_STATE_KIND.temporaryObject,
      'leak_t',
    ],
    [
      "DO $$BEGIN EXECUTE 'LISTEN leak_' || 'channel'; END$$",
      SESSION_STATE_KIND.listenChannel,
      'leak_channel',
    ],
    [
      "DO $$BEGIN EXECUTE 'SELECT pg_advisory_' || 'lock(4242)'; END$$",
      SESSION_STATE_KIND.advisoryLock,
      ':4242:',
    ],
  ])(
    'check: %s: SessionStateLeakError after COMMIT, the work is committed',
    async (statement, kind, item) => {
      const outcome = await run(async (_tx, client) => {
        await client.query('INSERT INTO public.rows VALUES (1)');
        await client.query(statement);
      });
      expect(outcome).toEqual({ error: expect.any(SessionStateLeakError) });
      const error = (outcome as { error: SessionStateLeakError }).error;
      expect([error.committed, error.verified]).toEqual([true, true]);
      expect(error.changes).toEqual([
        expect.objectContaining({ kind, change: 'appeared', item: expect.stringContaining(item) }),
      ]);
      const written = await neighbor<{ n: number }>('SELECT count(*)::int AS n FROM public.rows');
      expect(written.row).toEqual({ n: 1 });
    },
  );

  it('check: the session role (SET ROLE from inside DO): SessionStateLeakError', async () => {
    const outcome = await run(async (_tx, client) =>
      client.query(`DO $$BEGIN EXECUTE 'SET ROLE ${role}'; END$$`),
    );
    const error = (outcome as { error: SessionStateLeakError }).error;
    expect(error).toBeInstanceOf(SessionStateLeakError);
    expect(error.changes.map(({ kind, change }) => [kind, change])).toEqual([
      [SESSION_STATE_KIND.role, 'appeared'],
      [SESSION_STATE_KIND.role, 'disappeared'],
    ]);
  });

  it('check after ROLLBACK: the work took a session lock and failed: SessionStateLeakError, the work failure in cause', async () => {
    const failure = new Error('work failure');
    const outcome = await run(async (_tx, client) => {
      await client.query("DO $$BEGIN EXECUTE 'SELECT pg_advisory_' || 'lock(77)'; END$$");
      throw failure;
    });
    const error = (outcome as { error: SessionStateLeakError }).error;
    expect(error).toBeInstanceOf(SessionStateLeakError);
    expect([error.committed, error.cause]).toEqual([false, failure]);
    expect(error.changes).toEqual([
      expect.objectContaining({
        kind: SESSION_STATE_KIND.advisoryLock,
        item: expect.stringContaining(':77:'),
      }),
    ]);
  });

  it('the retry does not retry SessionStateLeakError even with retry.when → true: the work ran once', async () => {
    let calls = 0;
    const outcome = await run(
      async (_tx, client) => {
        calls += 1;
        await client.query("DO $$BEGIN EXECUTE 'LISTEN again_' || 'channel'; END$$");
      },
      { retry: { attempts: 3, backoffMs: 1, when: () => true } },
    );
    expect([calls, (outcome as { error: unknown }).error instanceof SessionStateLeakError]).toEqual([
      1,
      true,
    ]);
  });

  it('legitimate forms pass both the check and the filter: SET LOCAL, set_config(…, true) as a literal and a parameter, ON COMMIT DROP, an xact lock, localSettings, withTenant, SERIALIZABLE', async () => {
    const outcome = await run(
      async (tx: never, client) => {
        await client.query("SET LOCAL search_path = 'public'");
        await client.query("SELECT set_config('app.a', '1', true)");
        await client.query('SELECT set_config($1, $2, $3)', ['app.b', '2', true]);
        await client.query('CREATE TEMP TABLE scratch (x int) ON COMMIT DROP');
        await client.query('INSERT INTO scratch VALUES (1)');
        await client.query('SELECT pg_advisory_xact_lock(1)');
        await client.query('DECLARE c CURSOR FOR SELECT 1');
        await withTenant(tx as never, 'tenant-a');
        const { rows } = await client.query<{ tenant: string }>(
          "SELECT current_setting('app.tenant_id') AS tenant",
        );
        return rows[0]?.tenant;
      },
      { isolationLevel: ISOLATION_LEVEL.serializable, lockTimeoutMs: 1_000, localSettings: { 'app.c': '3' } },
    );
    expect(outcome).toEqual({ value: 'tenant-a' });
  });

  it('foreign state from before our transaction is not blamed on us: the neighbour left SET and LISTEN: our transaction passes', async () => {
    const pid = await ourPid();
    const dirty = new Client({ connectionString: url });
    await dirty.connect();
    try {
      await dirty.query("SET search_path = 'neighbor'; LISTEN neighbor_channel");
      const { rows } = await dirty.query<{ pid: number; path: string }>(
        "SELECT pg_backend_pid() AS pid, current_setting('search_path') AS path",
      );
      expect(rows[0]).toEqual({ pid, path: 'neighbor' });
    } finally {
      await dirty.end();
    }
    const outcome = await run(async (_tx, client) => client.query('INSERT INTO public.rows VALUES (2)'));
    expect(outcome).toEqual({ value: expect.anything() });
  });

  it('advisory locks: withAdvisoryLock (xact) behind a pooler passes, withSessionAdvisoryLock with transactionPooler is refused before connecting', async () => {
    const value = await withAdvisoryLock(drizzle({ client: pool }), 'job', async () => 'locked', {
      timeoutMs: 1_000,
      transactionPooler: true,
    });
    expect(value).toBe('locked');
    const before = pool.totalCount;
    await expect(
      withSessionAdvisoryLock(drizzle({ client: pool }), 'job', async () => 'never', {
        timeoutMs: 1_000,
        transactionPooler: true,
      }),
    ).rejects.toBeInstanceOf(PoolerIncompatibleError);
    expect(pool.totalCount).toBe(before);
    const locks = await neighbor<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()",
    );
    expect(locks.row).toEqual({ n: 0 });
  });

  /** The neighbour takes the freed server connection and leaves a setting on it. */
  const neighborDirties = async (): Promise<void> => {
    const dirty = new Client({ connectionString: url });
    await dirty.connect();
    try {
      await dirty.query("SET search_path = 'between'");
    } finally {
      await dirty.end();
    }
  };

  it('the work sent COMMIT itself, the neighbour managed to change the freed server connection: ManualTransactionControlError, not a false leak', async () => {
    const outcome = await run(async (tx: never) => {
      await (tx as { execute(q: unknown): Promise<unknown> }).execute(sql`COMMIT`);
      await neighborDirties();
    });
    expect(outcome).toEqual({ error: expect.any(ManualTransactionControlError) });
  });

  it('the work sent ROLLBACK itself and failed, the neighbour managed to change the server connection: ManualTransactionControlError with the original failure in cause, not a false leak', async () => {
    const failure = new Error('failure after its own ROLLBACK');
    const outcome = await run(async (tx: never) => {
      await (tx as { execute(q: unknown): Promise<unknown> }).execute(sql`ROLLBACK`);
      await neighborDirties();
      throw failure;
    });
    // Since 0.9.0: the work ended the transaction itself (25P01 on our ROLLBACK): manual
    // control, not its failure as is; whether it was COMMIT or ROLLBACK cannot be told by 25P01.
    expect(outcome).toEqual({ error: expect.any(ManualTransactionControlError) });
    expect(((outcome as { error: Error }).error as Error).cause).toBe(failure);
  });

  /** Replace the check text after COMMIT/ROLLBACK with a failing query (as if the check failed). */
  const failProbeAfter = (command: string): void => {
    pool.on('connect', (client: PoolClient) => {
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      // biome-ignore lint/suspicious/noExplicitAny: replacing an overloaded driver method
      (client as any).query = (...args: unknown[]): unknown => {
        const first = args[0] as { text?: unknown; submit?: unknown };
        if (typeof first?.submit === 'function' && String(first.text).startsWith(`${command};`)) {
          first.text = `${command}; SELECT 1/0`;
        }
        return original(...args);
      };
    });
  };

  it('the check after COMMIT failed: SessionStateLeakError verified=false, committed=true, not "COMMIT failed, not written"', async () => {
    failProbeAfter('COMMIT');
    const outcome = await run(async (_tx, client) => client.query('INSERT INTO public.rows VALUES (3)'));
    const error = (outcome as { error: SessionStateLeakError }).error;
    expect(error).toBeInstanceOf(SessionStateLeakError);
    expect([error.verified, error.committed, (error.probeError as { code?: string }).code]).toEqual([
      false,
      true,
      '22012',
    ]);
    expect((await neighbor<{ n: number }>('SELECT count(*)::int AS n FROM public.rows')).row).toEqual({
      n: 1,
    });
  });

  it('the check after ROLLBACK failed: SessionStateLeakError verified=false, the work failure in cause, the connection is not destroyed', async () => {
    failProbeAfter('ROLLBACK');
    const destroyed: unknown[] = [];
    const failure = new Error('work failure');
    const outcome = await run(
      async () => {
        throw failure;
      },
      { observer: { connectionDestroyed: (event: unknown) => destroyed.push(event) } },
    );
    const error = (outcome as { error: SessionStateLeakError }).error;
    expect(error).toBeInstanceOf(SessionStateLeakError);
    expect([error.verified, error.committed, error.cause]).toEqual([false, false, failure]);
    expect(destroyed).toEqual([]);
  });

  it('a failure of COMMIT itself (a deferred constraint): the original failure; ROLLBACK after it without a check (there is no transaction any more)', async () => {
    const admin = new Client({ connectionString: database.url });
    await admin.connect();
    await admin.query(
      'CREATE TABLE parent (id int PRIMARY KEY); ' +
        'CREATE TABLE child (parent int REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)',
    );
    await admin.end();
    const sent: string[] = [];
    pool.on('connect', (client: PoolClient) => {
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      // biome-ignore lint/suspicious/noExplicitAny: replacing an overloaded driver method
      (client as any).query = (...args: unknown[]): unknown => {
        const first = args[0] as string | { text?: string };
        sent.push(typeof first === 'string' ? first : String(first.text));
        return original(...args);
      };
    });
    const outcome = await run(async (_tx, client) => client.query('INSERT INTO child VALUES (1)'));
    expect((outcome as { error: { code?: string } }).error.code).toBe('23503');
    // No session state check after it; the level read (`COMMIT_PROBE`) is in the same message.
    expect(sent.filter((text) => text.startsWith('ROLLBACK'))).toEqual([COMMIT_PROBE.sql]);
  });

  it('a swallowed query failure (COMMIT answered ROLLBACK) without a leak: CommitRolledBackError, as without a pooler', async () => {
    const outcome = await run(async (_tx, client) => {
      await client.query('SELECT 1/0').catch(() => undefined);
    });
    expect(outcome).toEqual({ error: expect.any(CommitRolledBackError) });
  });

  it('SET TRANSACTION ISOLATION LEVEL as the first query of the work: server refusal 25001 (the first query is the snapshot); the isolationLevel option works', async () => {
    const outcome = await run(async (_tx, client) =>
      client.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE'),
    );
    expect((outcome as { error: { code?: string } }).error.code).toBe('25001');
    const level = await run(
      async (_tx, client) =>
        (await client.query<{ level: string }>("SELECT current_setting('transaction_isolation') AS level"))
          .rows[0]?.level,
      { isolationLevel: ISOLATION_LEVEL.serializable },
    );
    expect(level).toEqual({ value: 'serializable' });
  });

  it('sessionStateCheck: false leaves only the text filter: a bypass through DO passes, BEGIN and COMMIT without snapshots', async () => {
    const sent: string[] = [];
    pool.on('connect', (client: PoolClient) => {
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      // biome-ignore lint/suspicious/noExplicitAny: replacing an overloaded driver method
      (client as any).query = (...args: unknown[]): unknown => {
        const first = args[0] as string | { text?: string };
        sent.push(typeof first === 'string' ? first : String(first.text));
        return original(...args);
      };
    });
    const outcome = await run(
      async (_tx, client) => client.query("DO $$BEGIN EXECUTE 'LISTEN unchecked'; END$$"),
      {
        sessionStateCheck: false,
      },
    );
    expect(outcome).toEqual({ value: expect.anything() });
    expect(sent.filter((text) => /^(BEGIN|COMMIT)/.test(text))).toEqual(['BEGIN', 'COMMIT']);
    const blocked = await run(async (_tx, client) => client.query('CREATE TEMP TABLE still_text (x int)'), {
      sessionStateCheck: false,
    });
    expect(blocked).toEqual({ error: expect.any(PoolerIncompatibleError) });
  });

  it('sessionStateCheck without transactionPooler: refused before connecting', async () => {
    await expect(
      transactionKeepingFailure(drizzle({ client: pool }), async () => 'x', { sessionStateCheck: true }),
    ).rejects.toThrow('only together with transactionPooler');
    expect(pool.totalCount).toBe(0);
  });

  it('a work failure without a leak: the original failure, not wrapped', async () => {
    const failure = new Error('just a failure');
    const outcome = await run(async () => {
      throw failure;
    });
    expect(outcome).toEqual({ error: failure });
  });

  // Behind a pooler the client "pool connection" is not a server session: the SET of the connect
  // handler goes outside a transaction to the server connection the pooler gave
  // at that moment. The parameters the server reports to the client (ParameterStatus:
  // TimeZone, application_name, DateStyle, …) are remembered by PgBouncer for the client
  // and set on every server connection given to it; the others stay
  // on the server connection, with the neighbour, and are lost for the client. The check judges
  // the difference inside the transaction, so it counts neither as a leak.
  it('connect settings behind a pooler: those tracked by the pooler stay with the client, others stay on the server connection (the neighbour sees them); the check does not count them as a leak', async () => {
    const connectPool = new Pool({ connectionString: url, max: 1 });
    const connectErrors: unknown[] = [];
    connectPool.on('connect', (client: PoolClient) => {
      for (const statement of [
        "SET TIME ZONE 'Asia/Tokyo'",
        "SET application_name = 'conn-app'",
        "SET statement_timeout = '7s'",
      ]) {
        (client.query(statement) as unknown as Promise<unknown>).catch((error) => connectErrors.push(error));
      }
    });
    const SETTINGS =
      "SELECT current_setting('TimeZone') AS tz, current_setting('application_name') AS app, current_setting('statement_timeout') AS st";
    const read = () =>
      transactionKeepingFailure(
        drizzle({ client: connectPool }),
        async (_tx, client) =>
          (await client.query<{ tz: string; app: string; st: string }>(SETTINGS)).rows[0],
        { transactionPooler: true },
      );
    try {
      expect(await read()).toEqual({ tz: 'Asia/Tokyo', app: 'conn-app', st: '7s' });
      const seen = await neighbor<{ tz: string; app: string; st: string }>(SETTINGS);
      expect([seen.row.tz === 'Asia/Tokyo', seen.row.app, seen.row.st]).toEqual([false, '', '7s']);
      const other = new Client({ connectionString: url });
      await other.connect();
      try {
        await other.query("SET statement_timeout = '3s'");
      } finally {
        await other.end();
      }
      // The tracked ones came back to the client, the untracked one is foreign; the check sees no leak.
      expect(await read()).toEqual({ tz: 'Asia/Tokyo', app: 'conn-app', st: '3s' });
      expect(connectErrors).toEqual([]);
    } finally {
      await connectPool.end();
    }
  });
});
