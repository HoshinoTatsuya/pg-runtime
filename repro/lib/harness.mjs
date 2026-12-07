// Shared plumbing of the reproduction scripts: which drizzle-orm line to load, a fresh database per
// run, and the BEFORE/AFTER report whose failures turn the exit code non-zero.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** drizzle-orm lines, each with its own folder under repro/lines (see repro/package.json). */
export const LINES = { 0.45: '0.45.4', '1.0': '1.0.0-rc.6' };

/** Ceiling on one line of one script: a hang is a failure, never a stuck CI job. */
const LINE_TIMEOUT_MS = 120_000;

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The package, drizzle-orm and pg exactly as the package resolves them from the line's folder: the
 * drizzle the script builds `db` with is the same module instance the package works with.
 */
export function loadLine(line) {
  const lineRequire = createRequire(join(here, '..', 'lines', `drizzle-${line}`, 'package.json'));
  const runtimePath = lineRequire.resolve('@hoshinotatsuya/pg-runtime');
  const runtimeRequire = createRequire(runtimePath);
  const drizzleEntry = runtimeRequire.resolve('drizzle-orm');
  const drizzleVersion = JSON.parse(
    readFileSync(join(dirname(drizzleEntry), 'package.json'), 'utf8'),
  ).version;
  if (drizzleVersion !== LINES[line]) {
    throw new Error(
      `line ${line}: the package resolved drizzle-orm ${drizzleVersion}, expected ${LINES[line]}`,
    );
  }
  const runtimeVersion = JSON.parse(
    readFileSync(join(dirname(runtimePath), '..', 'package.json'), 'utf8'),
  ).version;
  return {
    line,
    drizzleVersion,
    runtimeVersion,
    runtime: lineRequire('@hoshinotatsuya/pg-runtime'),
    drizzle: runtimeRequire('drizzle-orm/node-postgres').drizzle,
    sql: runtimeRequire('drizzle-orm').sql,
    pg: runtimeRequire('pg'),
    // Other entry points of the same drizzle-orm copy (06 loads drizzle-orm/postgres on 1.0).
    load: runtimeRequire,
  };
}

export function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set: run the scripts through repro/run.sh`);
  }
  return value;
}

/** The same server, another database: `postgres://u@h:p/x` -> `postgres://u@h:p/<name>`. */
export function withDatabase(url, name) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

/** A database created for this run (dropped first if a previous run left it). */
export async function freshDatabase(pg, name) {
  const admin = new pg.Client({ connectionString: requiredEnv('REPRO_PG_URL') });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  return withDatabase(requiredEnv('REPRO_PG_URL'), name);
}

/** Resolves to `{ settled: true, value | error }` or, after `ms`, to `{ settled: false }`. */
export function settleWithin(ms, promise) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), ms);
  });
  const outcome = promise.then(
    (value) => ({ settled: true, value }),
    (error) => ({ settled: true, error }),
  );
  return Promise.race([outcome, timeout]).finally(() => clearTimeout(timer));
}

/** The error and its `cause` chain (drizzle wraps driver failures in its own query error). */
export function chainOf(error) {
  const chain = [];
  for (let current = error; current !== undefined && current !== null && chain.length < 10; ) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

/** `ClassName: message` of the innermost error of the chain (what the driver said). */
export function describeError(error) {
  const chain = chainOf(error);
  const outer = chain[0];
  const inner = chain[chain.length - 1];
  const name = (e) => e?.constructor?.name ?? typeof e;
  if (chain.length > 1) {
    return `${name(outer)} (cause: ${name(inner)}: ${inner?.message})`;
  }
  return `${name(outer)}: ${outer?.message}`;
}

const failures = [];

/**
 * One line of the report. `side` is BEFORE (drizzle's db.transaction or the plain approach) or AFTER
 * (this package). `ok` says whether the observed outcome is the one documented for this side and
 * drizzle line; every mismatch makes the script exit with 1.
 */
export function report(side, what, observed, ok) {
  const mark = ok ? 'as expected' : 'UNEXPECTED';
  console.log(`  ${side.padEnd(6)} ${what}`);
  console.log(`         -> ${observed}   [${mark}]`);
  if (!ok) {
    failures.push(`${side}: ${what}`);
  }
}

/**
 * Entry point of a script. With a line argument (`node 01-....mjs 0.45`) it runs `scenario` for that
 * line in this process and exits; without one it runs itself once per line, one after the other, each
 * in its own process (a leaked or deadlocked pool must not leak into the next run).
 */
export async function main(scriptUrl, title, scenario) {
  const line = process.argv[2];
  if (line === undefined) {
    let failed = 0;
    for (const each of Object.keys(LINES)) {
      const child = spawnSync(process.execPath, [fileURLToPath(scriptUrl), each], {
        stdio: 'inherit',
        timeout: LINE_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      });
      if (child.status !== 0) {
        failed += 1;
        if (child.status === null) {
          console.log(`  FAILED: line ${each} did not finish within ${LINE_TIMEOUT_MS} ms (${child.signal})`);
        }
      }
    }
    process.exit(failed === 0 ? 0 : 1);
  }
  if (!(line in LINES)) {
    console.error(`unknown drizzle-orm line ${line}; expected one of ${Object.keys(LINES).join(', ')}`);
    process.exit(2);
  }
  const context = loadLine(line);
  console.log(
    `\n${title}\n  drizzle-orm ${context.drizzleVersion}, @hoshinotatsuya/pg-runtime ${context.runtimeVersion}`,
  );
  try {
    await scenario(context);
  } catch (error) {
    console.log(`  FAILED: the script itself threw: ${error?.stack ?? error}`);
    process.exit(1);
  }
  if (failures.length > 0) {
    console.log(`  FAILED (${failures.length}): ${failures.join('; ')}`);
    process.exit(1);
  }
  console.log('  OK');
  // Pools that drizzle leaked or deadlocked on purpose keep sockets open: do not wait for them.
  process.exit(0);
}
