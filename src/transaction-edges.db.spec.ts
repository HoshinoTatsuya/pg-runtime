import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool, type PoolClient } from 'pg';

import { APP_SETTINGS_RESET_SQL } from './constants/app-settings-reset.constant';
import { CLIENT_MISUSE } from './constants/client-misuse.constant';
import { NESTED_TRANSACTION } from './constants/nested-transaction.constant';
import { RETRY_REASON } from './constants/retry-reason.constant';
import { SESSION_BASELINE } from './constants/session-baseline.constant';
import { SESSION_PROBE_SQL } from './constants/session-probe.constant';
import { TRANSACTION_STAGE } from './constants/transaction-stage.constant';
import { isConnectionFailure } from './is-connection-failure';
import { ManualTransactionControlError } from './manual-transaction-control.error';
import { PoolerIncompatibleError } from './pooler-incompatible.error';
import { createTestDatabase } from './testing/test-database';
import { withinSeconds } from './testing/within-seconds';
import { TransactionClientMisuseError } from './transaction-client-misuse.error';
import { transactionKeepingFailure } from './transaction-keeping-failure';
import type { TransactionObserver } from './types/transaction-observer.type';
import { withTenant } from './with-tenant';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

jest.setTimeout(30_000);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** An observer that records events as strings. */
const recorder = (): { events: string[]; observer: TransactionObserver } => {
  const events: string[] = [];
  return {
    events,
    observer: {
      connectionAcquired: () => events.push('acquired'),
      attemptFailed: ({ attempt, stage, willRetry }) =>
        events.push(`failed ${attempt} ${stage} ${willRetry}`),
      connectionDestroyed: ({ stage }) => events.push(`destroyed ${stage}`),
    },
  };
};

/**
 * Edge cases of a transaction on a real database: the work disposing of the connection,
 * options under a savepoint, the stage of failures of the package queries inside
 * a transaction, the role baseline and forms that the server itself judges.
 */
describeDb('transactionKeepingFailure: edge cases [requires PG_TEST_URL]', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const login = `edge_login_${suffix}`;
  const group = `edge_group_${suffix}`;
  let database: { url: string; drop(): Promise<void> };
  const pools: Pool[] = [];

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string, ['CREATE TABLE edge (name text PRIMARY KEY)']);
    const admin = new Client({ connectionString: database.url });
    await admin.connect();
    try {
      await admin.query(`CREATE ROLE ${group} NOLOGIN`);
      await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD 'p' IN ROLE ${group}`);
      await admin.query(`ALTER ROLE ${login} SET role = '${group}'`);
      await admin.query(`GRANT ALL ON edge TO ${group}`);
    } finally {
      await admin.end();
    }
  });
  afterAll(async () => {
    for (const pool of pools) {
      await pool.end().catch(() => undefined);
    }
    await database?.drop();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP ROLE IF EXISTS ${login}`);
    await admin.query(`DROP ROLE IF EXISTS ${group}`);
    await admin.end();
  });

  const newPool = (connect: readonly string[] = [], url: string = database.url): Pool => {
    const pool = new Pool({ connectionString: url, max: 1 });
    if (connect.length > 0) {
      pool.on('connect', (client) => {
        for (const statement of connect) {
          void client.query(statement);
        }
      });
    }
    pools.push(pool);
    return pool;
  };
  const names = async (pool: Pool): Promise<string[]> =>
    (await pool.query<{ name: string }>('SELECT name FROM edge ORDER BY name')).rows.map((row) => row.name);

  it.each([
    ['retry by code 40001', 'code', { attempts: 3 }],
    ['retry.when always true', 'when', { attempts: 3, on: [], when: () => true }],
  ] as const)(
    'a manual COMMIT, then throw (%s): ManualTransactionControlError with the work error in cause, no retry',
    async (_name, kind, retry) => {
      const pool = newPool();
      const tag = `manual.throw.${kind}`;
      const { events, observer } = recorder();
      const workError = Object.assign(new Error('failure after a manual COMMIT'), { code: '40001' });
      let calls = 0;
      const failure = await withinSeconds(
        10,
        transactionKeepingFailure(
          drizzle({ client: pool }),
          async (_tx, client) => {
            calls += 1;
            await client.query('INSERT INTO edge VALUES ($1)', [`${tag}.${calls}`]);
            await client.query('COMMIT');
            throw workError;
          },
          { retry: { ...retry, backoffMs: 0 }, observer },
        ),
      ).catch((error: unknown) => error);
      try {
        expect(failure).toBeInstanceOf(ManualTransactionControlError);
        expect((failure as Error).cause).toBe(workError);
        expect(calls).toBe(1);
        expect(events).toEqual(['acquired', 'failed 1 work false']);
        // The part before the manual COMMIT is committed separately: that is what the refusal says.
        expect((await names(pool)).filter((name) => name.startsWith(tag))).toEqual([`${tag}.1`]);
        expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
      } finally {
        // The table is shared by the suite: the committed part must not get into other checks.
        await pool.query('DELETE FROM edge WHERE name LIKE $1', [`${tag}.%`]);
      }
    },
  );

  it('client.end() from the work: TransactionClientMisuseError: the transaction is rolled back with ROLLBACK, connection healthy in the pool', async () => {
    const pool = newPool();
    const failure = await withinSeconds(
      5,
      transactionKeepingFailure(drizzle({ client: pool }), async (tx, client) => {
        await tx.execute(sql`INSERT INTO edge VALUES ('end.x')`);
        await client.end();
      }),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TransactionClientMisuseError);
    expect((failure as TransactionClientMisuseError).misuse).toBe(CLIENT_MISUSE.end);
    expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
    expect(await names(pool)).toEqual([]);
  });

  it('under a savepoint, transactionPooler: true without it on the outer one: refused; set on the outer one: the protection works', async () => {
    const pool = newPool();
    const refused = await transactionKeepingFailure(drizzle({ client: pool }), () =>
      transactionKeepingFailure(drizzle({ client: pool }), async () => 'nested', {
        nested: NESTED_TRANSACTION.savepoint,
        transactionPooler: true,
      }),
    ).catch((error: unknown) => error);
    expect((refused as Error).message).toContain('transactionPooler: true under a savepoint');
    // The counterpart: the outer one is protected: the nested one with the same flag passes, and the filter rejects SET in it.
    const guarded = await transactionKeepingFailure(
      drizzle({ client: pool }),
      () =>
        transactionKeepingFailure(
          drizzle({ client: pool }),
          async (_tx, client: PoolClient) => {
            await client.query('SET work_mem = 1024');
          },
          { nested: NESTED_TRANSACTION.savepoint, transactionPooler: true },
        ),
      { transactionPooler: true },
    ).catch((error: unknown) => error);
    expect(guarded).toBeInstanceOf(PoolerIncompatibleError);
    expect([pool.totalCount, pool.idleCount]).toEqual([1, 1]);
  });

  it('observer under a savepoint is not called (the connection and attempts belong to the outer one), the option is not rejected', async () => {
    const pool = newPool();
    const outer = recorder();
    const inner = recorder();
    await transactionKeepingFailure(
      drizzle({ client: pool }),
      () =>
        transactionKeepingFailure(drizzle({ client: pool }), async () => 'x', {
          nested: NESTED_TRANSACTION.savepoint,
          observer: inner.observer,
        }),
      { observer: outer.observer },
    );
    expect([outer.events, inner.events]).toEqual([['acquired'], []]);
  });

  it('a baseline the cleanup cannot restore (a temporary table from connect): refused at the work stage: ROLLBACK, no destruction and no retry as a break', async () => {
    const pool = newPool(['CREATE TEMP TABLE conn_tmp (x int)']);
    const { events, observer } = recorder();
    const failure = await transactionKeepingFailure(drizzle({ client: pool }), async () => 'not reached', {
      resetSession: true,
      retry: { attempts: 3, on: [RETRY_REASON.connectionBeforeWork], backoffMs: 1 },
      observer,
    }).catch((error: unknown) => error);
    expect((failure as Error).message).toContain(
      'resetSession cannot return the connection to its state after connect',
    );
    expect(events).toEqual(['acquired', `failed 1 ${TRANSACTION_STAGE.work} false`]);
    // The same connection (not destroyed) and without an open transaction.
    const state = await pool.query<{ temp: string | null; open: boolean }>(
      "SELECT to_regclass('pg_temp.conn_tmp')::text AS temp, transaction_timestamp() <> statement_timestamp() AS open",
    );
    expect([pool.totalCount, state.rows[0]]).toEqual([1, { temp: 'conn_tmp', open: false }]);
  });

  it('a resetAppSettings reset failure is the work stage (the transaction is still open): ROLLBACK, the row is not committed, connection healthy', async () => {
    const pool = newPool();
    pool.on('connect', (client) => {
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      // biome-ignore lint/suspicious/noExplicitAny: replacing an overloaded driver method
      (client as any).query = (...args: unknown[]): unknown =>
        args[0] === APP_SETTINGS_RESET_SQL ? original('SELECT 1/0') : original(...args);
    });
    const { events, observer } = recorder();
    const failure = await transactionKeepingFailure(
      drizzle({ client: pool }),
      async (tx) => {
        await tx.execute(sql`INSERT INTO edge VALUES ('reset.x')`);
      },
      { resetAppSettings: ['lib.marker'], observer },
    ).catch((error: unknown) => error);
    expect((failure as { code?: unknown }).code).toBe('22012');
    expect(events).toEqual(['acquired', `failed 1 ${TRANSACTION_STAGE.work} false`]);
    expect([pool.totalCount, pool.idleCount, await names(pool)]).toEqual([1, 1, []]);
  });

  it("sessionBaseline: 'defaults' keeps the role from ALTER ROLE … SET role: the cleanup restores it, not the logged-in user", async () => {
    const url = new URL(database.url);
    url.username = login;
    url.password = 'p';
    const pool = newPool([], url.toString());
    const currentUser = async (): Promise<string> =>
      transactionKeepingFailure(drizzle({ client: pool }), async (_tx, client) => {
        return (await client.query<{ u: string }>('SELECT current_user::text AS u')).rows[0]?.u as string;
      });
    // Control: a fresh session runs under the role from ALTER ROLE, not under the logged-in one.
    expect(await currentUser()).toBe(group);
    await transactionKeepingFailure(
      drizzle({ client: pool }),
      async (_tx, client) => {
        await client.query("SELECT set_config('role', 'none', false)");
        expect((await client.query<{ u: string }>('SELECT current_user::text AS u')).rows[0]?.u).toBe(login);
      },
      { resetSession: true, sessionBaseline: SESSION_BASELINE.defaults },
    );
    expect([await currentUser(), pool.totalCount]).toEqual([group, 1]);
  });

  it('session snapshot: role and session_authorization are not visible in pg_settings: they are restored only by the explicit roles block', async () => {
    const pool = newPool();
    const client = await pool.connect();
    try {
      await client.query(`SET ROLE ${group}`);
      const { rows } = await client.query<{ setting: string[]; role: string[] }>(SESSION_PROBE_SQL);
      expect(rows[0]?.setting.filter((item) => /^(role|session_authorization) = /.test(item))).toEqual([]);
      expect(rows[0]?.role).toContain(`current_user = ${group}`);
      await client.query('RESET ROLE');
    } finally {
      client.release();
    }
  });

  it('server: rejects set_config with a named is_local (42883), setting names are case-insensitive, a three-part name is allowed', async () => {
    const pool = newPool();
    const named = await pool
      .query("SELECT set_config('a.b', '1', is_local => true)")
      .catch((error: unknown) => error);
    expect((named as { code?: unknown }).code).toBe('42883');
    const seen = await transactionKeepingFailure(drizzle({ client: pool }), async (tx, client) => {
      await withTenant(tx, 't-7', 'app.context.tenant_id');
      await client.query("SELECT set_config('app.X', '1', true), set_config('app.x', '2', true)");
      return (
        await client.query<{ tenant: string; upper: string }>(
          "SELECT current_setting('app.context.tenant_id') AS tenant, current_setting('APP.X') AS upper",
        )
      ).rows[0];
    });
    expect(seen).toEqual({ tenant: 't-7', upper: '2' });
  });

  it('idle_session_timeout (57P05) arrives with severity FATAL: recognized as a break without a separate code in the list', async () => {
    const client = new Client({ connectionString: database.url });
    const errors: unknown[] = [];
    client.on('error', (error) => errors.push(error));
    await client.connect();
    await client.query('SET idle_session_timeout = 200');
    for (let i = 0; i < 50 && errors.length === 0; i += 1) {
      await pause(100);
    }
    await client.end().catch(() => undefined);
    // The first is the server answer; then pg reports the closed socket.
    expect(errors.length).toBeGreaterThan(0);
    expect([(errors[0] as { code?: unknown }).code, (errors[0] as { severity?: unknown }).severity]).toEqual([
      '57P05',
      'FATAL',
    ]);
    expect(isConnectionFailure(errors[0])).toBe(true);
  });
});
