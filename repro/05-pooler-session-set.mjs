// 5. A session-level SET behind PgBouncer in transaction mode. `SET` without LOCAL outlives the
// transaction and stays on the SERVER connection; the pooler hands that connection to the next client
// (here: another application instance with its own pg Pool). For an RLS tenant id that means the
// neighbour reads with someone else's tenant.
//
// The diagnostic query, run where the wrong value shows up:
//   SELECT current_setting('app.tenant_id', true) AS v, (now() = statement_timestamp()) AS own_tx
// Run it as a standalone statement without parameters (the simple query protocol), outside a transaction
// of your own: with bind parameters Parse/Bind/Execute restart statement_timestamp(), and own_tx comes
// out false even in the statement's own transaction. Run that way, own_tx = true: this statement runs in
// its OWN transaction, so a non-empty v is session state left on the server connection (look for SET
// without LOCAL); own_tx = false: the connection already had an open transaction, left by an earlier user
// of the same pg Pool (PgBouncer never hands a server connection with an open transaction to another
// client).
import { describeError, main, report, requiredEnv, withDatabase } from './lib/harness.mjs';

const DIAGNOSTIC =
  "SELECT current_setting('app.tenant_id', true) AS v, (now() = statement_timestamp()) AS own_tx";

await main(
  import.meta.url,
  '[5] Session SET behind PgBouncer (transaction mode, one server connection)',
  async (ctx) => {
    const { drizzle, sql, pg, runtime } = ctx;
    // A database per side: PgBouncer keeps one server connection per database, so the AFTER side starts
    // on a server connection the BEFORE side never touched.
    const pooled = async (name) => {
      const admin = new pg.Client({ connectionString: requiredEnv('REPRO_PG_URL') });
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${name}`);
      await admin.end();
      const url = withDatabase(requiredEnv('REPRO_POOLER_URL'), name);
      // Two application instances behind the same pooler, each with its own pg Pool.
      return {
        tenantApp: new pg.Pool({ connectionString: url, max: 1 }),
        neighbour: new pg.Pool({ connectionString: url, max: 1 }),
      };
    };
    const diagnose = async (pool) => {
      const { v, own_tx } = (await pool.query(DIAGNOSTIC)).rows[0];
      return { v, ownTx: own_tx, text: `v = ${v === null ? 'NULL' : `'${v}'`}, own_tx = ${own_tx}` };
    };
    const suffix = ctx.line.replace('.', '_');

    const before = await pooled(`repro_pooler_before_${suffix}`);
    await drizzle({ client: before.tenantApp }).transaction(async (tx) => {
      await tx.execute(sql`SET app.tenant_id = 'tenant-a'`);
      await tx.execute(sql`SELECT 1`);
    });
    const leaked = await diagnose(before.neighbour);
    report(
      'BEFORE',
      "instance A: db.transaction with SET app.tenant_id = 'tenant-a'; then instance B runs the diagnostic query",
      `B sees ${leaked.text}${leaked.v === 'tenant-a' && leaked.ownTx ? ' -> session state left on the server connection by A' : ''}`,
      leaked.v === 'tenant-a' && leaked.ownTx === true,
    );

    const after = await pooled(`repro_pooler_after_${suffix}`);
    runtime.assertPoolerCompatible(after.tenantApp);
    const db = drizzle({ client: after.tenantApp });
    const refused = await runtime
      .transactionKeepingFailure(
        db,
        async (tx) => {
          await tx.execute(sql`SET app.tenant_id = 'tenant-a'`);
          await tx.execute(sql`SELECT 1`);
        },
        { transactionPooler: true },
      )
      .then(
        () => ({}),
        (error) => ({ error }),
      );
    // The SET went through tx.execute, so drizzle wrapped the refusal in its DrizzleQueryError; the package
    // takes its own error out of that wrapper, so the caller's instanceof holds, and keeps drizzle's one
    // in `queryError`.
    const refusal = refused.error instanceof runtime.PoolerIncompatibleError ? refused.error : undefined;
    const afterRefused = await diagnose(after.neighbour);
    report(
      'AFTER',
      'the same work in transactionKeepingFailure(..., { transactionPooler: true })',
      `${refusal ? `rejected before sending: ${describeError(refusal)}; problems: ${JSON.stringify(refusal.problems)}; queryError.query: ${JSON.stringify(refusal.queryError?.query)}` : `not refused as PoolerIncompatibleError: ${refused.error ? describeError(refused.error) : 'resolved'}`}; B sees ${afterRefused.text}`,
      refusal !== undefined && afterRefused.v !== 'tenant-a',
    );

    const inside = await runtime.transactionKeepingFailure(
      db,
      async (tx) => {
        await runtime.withTenant(tx, 'tenant-a');
        return (await tx.execute(sql`SELECT current_setting('app.tenant_id', true) AS v`)).rows[0].v;
      },
      { transactionPooler: true },
    );
    const afterTenant = await diagnose(after.neighbour);
    report(
      'AFTER',
      "withTenant(tx, 'tenant-a') instead (set_config(..., true): this transaction only)",
      `inside the transaction v = '${inside}'; B sees ${afterTenant.text}`,
      inside === 'tenant-a' && afterTenant.v !== 'tenant-a',
    );
  },
);
