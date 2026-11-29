import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool } from 'pg';

import { createTestDatabase } from './testing/test-database';
import { transactionKeepingFailure } from './transaction-keeping-failure';
import { withTenant } from './with-tenant';

const adminUrl = process.env.PG_TEST_URL;
const describeDb = adminUrl ? describe : describe.skip;

/**
 * The RLS context, under the APPLICATION role, without superuser rights: a superuser bypasses
 * the policies, and an isolation check under it is green with any implementation. Pool max=1:
 * the next transaction runs on the same connection and would see the context
 * left over from the previous one: exactly the "a session SET goes to the neighbour" defect.
 */
describeDb('withTenant and localSettings under RLS [requires PG_TEST_URL]', () => {
  const role = `app_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let database: { url: string; drop(): Promise<void> };
  let pool: Pool;

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl as string, [
      'CREATE TABLE notes (tenant text NOT NULL, body text NOT NULL)',
      "INSERT INTO notes VALUES ('a', 'a.1'), ('a', 'a.2'), ('b', 'b.1')",
      'ALTER TABLE notes ENABLE ROW LEVEL SECURITY',
      "CREATE POLICY own ON notes USING (tenant = current_setting('app.tenant_id', true))",
      `CREATE ROLE ${role} LOGIN PASSWORD 'app' NOSUPERUSER NOBYPASSRLS`,
      `GRANT SELECT, INSERT ON notes TO ${role}`,
    ]);
    const url = new URL(database.url);
    url.username = role;
    url.password = 'app';
    pool = new Pool({ connectionString: url.toString(), max: 1 });
  });
  afterAll(async () => {
    await pool?.end();
    await database?.drop();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  });

  const visible = (tenant?: string) =>
    transactionKeepingFailure(drizzle({ client: pool }), async (tx) => {
      if (tenant !== undefined) {
        await withTenant(tx, tenant);
      }
      const result = await tx.execute<{ body: string }>(sql`SELECT body FROM notes ORDER BY body`);
      return result.rows.map((row) => row.body);
    });

  it('the application role does not bypass RLS (otherwise the check below proves nothing)', async () => {
    const { rows } = await pool.query<{ superuser: boolean; bypass: boolean }>(
      'SELECT rolsuper AS superuser, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user',
    );
    expect(rows).toEqual([{ superuser: false, bypass: false }]);
  });

  it('a tenant sees only its own rows, and the context does not outlive the transaction', async () => {
    expect(await visible('a')).toEqual(['a.1', 'a.2']);
    // The same session (pool max=1), no context: nothing is visible, not the "a" rows.
    expect(await visible()).toEqual([]);
    expect(await visible('b')).toEqual(['b.1']);
    expect(await visible()).toEqual([]);
  });

  it('localSettings: the same context without a separate query', async () => {
    const queries: string[] = [];
    pool.once('acquire', (client) => {
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      const spy = (...args: unknown[]): unknown => {
        const first = args[0] as string | { text?: string };
        queries.push(typeof first === 'string' ? first : (first.text ?? ''));
        return original(...args);
      };
      // biome-ignore lint/suspicious/noExplicitAny: replacing an overloaded driver method for one transaction
      (client as any).query = spy;
      pool.once('release', () => {
        // biome-ignore lint/suspicious/noExplicitAny: returning a prototype method
        delete (client as any).query;
      });
    });
    const rows = await transactionKeepingFailure(
      drizzle({ client: pool }),
      async (tx) => (await tx.execute<{ body: string }>(sql`SELECT body FROM notes ORDER BY body`)).rows,
      { localSettings: { 'app.tenant_id': 'a' }, lockTimeoutMs: 1_000 },
    );
    expect(rows.map((row) => row.body)).toEqual(['a.1', 'a.2']);
    // BEGIN, one set_config for everything, the work query, COMMIT.
    expect(queries.filter((text) => text.includes('set_config'))).toHaveLength(1);
    expect(queries).toHaveLength(4);
    expect(await visible()).toEqual([]);
  });

  it('an empty tenant and a setting without a prefix: refused before the query', async () => {
    await expect(visible('')).rejects.toThrow('the tenant identifier is empty');
    await expect(visible('  ')).rejects.toThrow('the tenant identifier is empty');
    await expect(
      transactionKeepingFailure(drizzle({ client: pool }), async (tx) => withTenant(tx, 'a', 'tenant_id')),
    ).rejects.toThrow('must look like prefix.name');
  });

  it('localSettings with an invalid name or a repeated timeout: refused before connecting', async () => {
    await expect(
      transactionKeepingFailure(drizzle({ client: pool }), async () => 'x', {
        localSettings: { 'a b': '1' },
      }),
    ).rejects.toThrow('invalid setting name "a b"');
    await expect(
      transactionKeepingFailure(drizzle({ client: pool }), async () => 'x', {
        lockTimeoutMs: 100,
        localSettings: { lock_timeout: '5s' },
      }),
    ).rejects.toThrow('localSettings.lock_timeout is also set by a timeout option');
  });
});
