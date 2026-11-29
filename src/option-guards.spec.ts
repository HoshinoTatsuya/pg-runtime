import type { SQL } from 'drizzle-orm';
import { Client, type Pool, type PoolClient } from 'pg';

import { advisoryLockKeySql } from './advisory-lock-key-sql';
import { AdvisoryLockTimeoutError } from './advisory-lock-timeout.error';
import { assertPoolerCompatible } from './assert-pooler-compatible';
import { codeTail } from './code-tail';
import { CommitOutcomeUnknownError } from './commit-outcome-unknown.error';
import { connectAbortable } from './connect-abortable';
import { RETRY_REASON } from './constants/retry-reason.constant';
import { SQL_LEXEME } from './constants/sql-lexeme.constant';
import { TRANSACTION_STAGE } from './constants/transaction-stage.constant';
import { errorChain } from './error-chain';
import { isRetryable } from './is-retryable';
import { localSettings } from './local-settings';
import { poolStats } from './pool-stats';
import { resolveRetry } from './resolve-retry';
import { safeText } from './safe-text';
import { sqlCode } from './sql-code';
import { toError } from './to-error';
import { TransactionCallbackError } from './transaction-callback.error';
import { TransactionConnectionLostError } from './transaction-connection-lost.error';
import { transactionKeepingFailure } from './transaction-keeping-failure';
import { TransactionLeftOpenError } from './transaction-left-open.error';
import { TransactionRetryAbortedError } from './transaction-retry-aborted.error';
import { withAdvisoryLock } from './with-advisory-lock';
import { withSessionAdvisoryLock } from './with-session-advisory-lock';
import { withTenant } from './with-tenant';

const rollbackNever = (): never => {
  throw new Error('rollback');
};

/** Option and classification checks without a database: each one on the shape the audit named. */
describe('options and failure classification', () => {
  it('localSettings: one Postgres setting under two spellings: refused (names are case-insensitive)', () => {
    expect(() => localSettings({ lockTimeoutMs: 5, localSettings: { LOCK_TIMEOUT: '1s' } })).toThrow(
      'is also set by a timeout option or another own setting (lock_timeout;',
    );
    expect(() => localSettings({ localSettings: { 'app.X': '1', 'app.x': '2' } })).toThrow(
      'is also set by a timeout option or another own setting (app.X;',
    );
    // The counterpart: different settings pass.
    expect(localSettings({ lockTimeoutMs: 5, localSettings: { 'app.x': '1', 'app.y': '2' } })).toEqual([
      ['lock_timeout', '5ms'],
      ['app.x', '1'],
      ['app.y', '2'],
    ]);
  });

  it('withTenant: a setting of several parts (app.context.tenant_id) is accepted, without a dot and with an empty part: refused', async () => {
    const sent: SQL[] = [];
    const tx = { execute: async (query: SQL) => sent.push(query), rollback: rollbackNever };
    await withTenant(tx, 't1', 'app.context.tenant_id');
    await withTenant(tx, 't1', 'app.tenant_id');
    expect(sent).toHaveLength(2);
    for (const bad of ['tenant_id', 'app..tenant', 'app.', '.app', 'app.1x', 'app.x y']) {
      await expect(withTenant(tx, 't1', bad)).rejects.toThrow('must look like prefix.name');
    }
    expect(sent).toHaveLength(2);
  });

  it("AdvisoryLockTimeoutError is 55P03: retry.on ['lock-timeout'] retries, by default it does not", () => {
    const timeout = new AdvisoryLockTimeoutError('«job»', 100);
    expect(timeout.code).toBe('55P03');
    const lockTimeout = resolveRetry({ attempts: 2, on: [RETRY_REASON.lockTimeout] });
    expect(isRetryable(timeout, TRANSACTION_STAGE.work, lockTimeout)).toBe(true);
    expect(isRetryable(new Error('wrapped', { cause: timeout }), TRANSACTION_STAGE.work, lockTimeout)).toBe(
      true,
    );
    expect(isRetryable(timeout, TRANSACTION_STAGE.work, resolveRetry({ attempts: 2 }))).toBe(false);
  });

  it('connectAbortable: the connection arrived after cancellation and its release failed: no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let deliver: (client: PoolClient) => void = () => undefined;
      const pool = {
        connect: () =>
          new Promise<PoolClient>((resolve) => {
            deliver = resolve;
          }),
      } as unknown as Pool;
      const controller = new AbortController();
      const pending = connectAbortable(pool, controller.signal);
      controller.abort(new Error('cancelled'));
      await expect(pending).rejects.toThrow('cancelled');
      let released = 0;
      deliver({
        release: () => {
          released += 1;
          throw new Error('release called on already released client');
        },
      } as unknown as PoolClient);
      // Two loop turns: the release of the late connection and the processing of unhandled rejections.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect([released, unhandled]).toEqual([1, []]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('errorChain is no deeper than five links: a loop does not hang the walk, a chain of 2-3 wrappers fits', () => {
    const looped = new Error('loop') as Error & { cause?: unknown };
    looped.cause = looped;
    expect(errorChain(looped)).toHaveLength(5);
    const server = Object.assign(new Error('deadlock'), { code: '40P01' });
    const drizzleError = new Error('Failed query', { cause: server });
    expect(errorChain(new Error('wrapFailure', { cause: drizzleError }))).toEqual([
      expect.any(Error),
      drizzleError,
      server,
    ]);
  });

  it('pg does not parse a "key=value" string as parameters: statement_timeout from it is not sent to the server', () => {
    const client = new Client({ connectionString: 'host=localhost statement_timeout=5000 dbname=x' });
    const startup = (client as unknown as { getStartupConf(): Record<string, unknown> }).getStartupConf();
    expect(startup.statement_timeout).toBeUndefined();
    expect(startup.database).toBe('host=localhost statement_timeout=5000 dbname=x');
    // Control: the same setting as a URL string is sent.
    const url = new Client({ connectionString: 'postgres://u@h/db?statement_timeout=5000' });
    expect(
      (url as unknown as { getStartupConf(): Record<string, unknown> }).getStartupConf().statement_timeout,
    ).toBe('5000');
  });

  it('withTenant: the root client (without rollback): refused before the query: a transaction-level context cannot be set on it', async () => {
    const sent: SQL[] = [];
    const root = { execute: async (query: SQL) => sent.push(query) };
    await expect(withTenant(root as never, 't1')).rejects.toThrow('withTenant: a transaction is required');
    expect(sent).toEqual([]);
  });

  it.each([
    ['NUL', 't\u00001'],
    ['a lone surrogate', 't\ud800'],
  ])(
    'withTenant: a tenant identifier with %s: RangeError before the query (the server would reject it or silently replace it)',
    async (_name, tenant) => {
      const sent: SQL[] = [];
      const tx = { execute: async (query: SQL) => sent.push(query), rollback: rollbackNever };
      await expect(withTenant(tx, tenant)).rejects.toThrow(RangeError);
      await expect(withTenant(tx, tenant)).rejects.toThrow('withTenant: the tenant identifier');
      expect(sent).toEqual([]);
    },
  );

  it.each([
    ['NUL', 'a\u0000b'],
    ['a lone surrogate', 'a\udc00'],
  ])('localSettings: a value with %s: RangeError with the setting name before connecting', (_name, value) => {
    expect(() => localSettings({ localSettings: { 'app.x': value } })).toThrow(RangeError);
    expect(() => localSettings({ localSettings: { 'app.x': value } })).toThrow('localSettings.app.x');
  });

  it.each([
    ['NUL', 'job\u0000a'],
    ['a lone surrogate', 'job\ud800'],
  ])('an advisory lock key with %s: refused before connecting', (_name, key) => {
    expect(() => advisoryLockKeySql(key)).toThrow(RangeError);
    expect(() => advisoryLockKeySql(key)).toThrow('withAdvisoryLock: the key');
  });

  it('two keys with different lone surrogates do not become one lock: both are refused', () => {
    // The driver encodes a lone surrogate as U+FFFD: "job\ud800" and "job\udbff" would give one lock.
    expect(Buffer.from('job\ud800').equals(Buffer.from('job\udbff'))).toBe(true);
    expect(() => advisoryLockKeySql('job\ud800')).toThrow(RangeError);
    expect(() => advisoryLockKeySql('job\udbff')).toThrow(RangeError);
    expect(advisoryLockKeySql('job😀').value).toBe('job😀');
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('database %s: a clear refusal, not a TypeError reading $client', async (_name, db) => {
    const work = async (): Promise<string> => 'x';
    await expect(transactionKeepingFailure(db as never, work)).rejects.toThrow(
      'transactionKeepingFailure: the database must be over a pg pool',
    );
    await expect(withAdvisoryLock(db as never, 'k', work, { timeoutMs: 100 })).rejects.toThrow(
      'transactionKeepingFailure: the database must be over a pg pool',
    );
    await expect(withSessionAdvisoryLock(db as never, 'k', work, { timeoutMs: 100 })).rejects.toThrow(
      'withSessionAdvisoryLock: the database must be a pg pool',
    );
    expect(() => assertPoolerCompatible(db as never)).toThrow('assertPoolerCompatible: expected a pg pool');
    expect(() => poolStats(db as never)).toThrow('expected a pg pool');
  });

  it('safeText and package errors: a prototype-less value, a throwing toPrimitive and a message getter do not break building the message', () => {
    const bare = Object.create(null) as object;
    const hostile = {
      [Symbol.toPrimitive]: () => {
        throw new Error('toPrimitive');
      },
    };
    const getter = Object.defineProperty({}, 'message', {
      get: () => {
        throw new Error('getter');
      },
    });
    expect([safeText(bare), safeText(hostile), safeText(getter)]).toEqual([
      '[object Object]',
      '[object Object]',
      '[object Object]',
    ]);
    expect(safeText(new Error('text'))).toBe('text');
    expect(safeText(42)).toBe('42');
    const asError = toError(bare);
    expect([asError instanceof Error, asError.message, asError.cause]).toEqual([
      true,
      '[object Object]',
      bare,
    ]);
    expect(new TransactionRetryAbortedError(bare, hostile).message).toBe(
      'transaction retry cancelled ([object Object]); last failure: [object Object]',
    );
    expect(new TransactionConnectionLostError('work', bare).message).toContain('[object Object]');
    expect(new CommitOutcomeUnknownError(bare).message).toContain('[object Object]');
    expect(new TransactionLeftOpenError('«k»', bare).message).toContain('[object Object]');
    expect(new TransactionCallbackError('retry.when', bare, hostile).message).toContain('[object Object]');
  });

  it('retry.when threw: TransactionCallbackError from isRetryable, the original failure in cause', () => {
    const failure = new Error('attempt failure');
    const broken = new Error('when');
    const retry = resolveRetry({
      attempts: 2,
      on: [],
      when: () => {
        throw broken;
      },
    });
    let thrown: unknown;
    try {
      isRetryable(failure, TRANSACTION_STAGE.work, retry);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TransactionCallbackError);
    expect([(thrown as Error).cause, (thrown as TransactionCallbackError).callbackError]).toEqual([
      failure,
      broken,
    ]);
  });

  it('sqlCode: thousands of $$ strings: the "code position" check is linear in the text length (counting characters fed to the regex, not time)', () => {
    const scanned = (count: number): number => {
      const text = `SELECT ${Array.from({ length: count }, (_, i) => `$$s${i}$$`).join(', ')}`;
      const original = RegExp.prototype.test;
      let total = 0;
      const spy = jest.spyOn(RegExp.prototype, 'test').mockImplementation(function (
        this: RegExp,
        input: string,
      ) {
        total += input.length;
        return original.call(this, input);
      });
      try {
        expect(sqlCode(text)).toBe(`SELECT ${Array.from({ length: count }, () => "''").join(', ')}`);
      } finally {
        spy.mockRestore();
      }
      return total / text.length;
    };
    // Regex characters per text character: at 750 and 7500 strings, equally few.
    // A quadratic check over the whole accumulated output gives hundreds and thousands.
    expect(scanned(750)).toBeLessThan(5);
    expect(scanned(7500)).toBeLessThan(5);
  });

  it('codeTail: the "code position" by the tail matches the check over the whole text (with long spaces, LANGUAGE and a word boundary)', () => {
    const outs = [
      'DO ',
      'DO',
      `DO${' '.repeat(5_000)}`,
      'SELECT 1; DO LANGUAGE plpgsql ',
      "SELECT 1; DO LANGUAGE '' ",
      'CREATE FUNCTION f() RETURNS int AS ',
      'x AS',
      'xAS ',
      'FOO_DO ',
      '$DO ',
      'BEGIN EXECUTE ',
      "SELECT '' , ",
      'DO LANGUAGE',
      'SELECT ',
      '',
      `${'a'.repeat(3_000)} DO\n\t `,
      'ALIAS DO LANGUAGE x y ',
    ];
    for (const out of outs) {
      expect([out.slice(0, 40), SQL_LEXEME.codePosition.test(codeTail(out))]).toEqual([
        out.slice(0, 40),
        SQL_LEXEME.codePosition.test(out),
      ]);
    }
    expect(outs.filter((out) => SQL_LEXEME.codePosition.test(out)).length).toBeGreaterThanOrEqual(6);
  });
});
