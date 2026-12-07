import { commitFailure } from './commit-failure';
import { CommitOutcomeUnknownError } from './commit-outcome-unknown.error';
import { RETRY_REASON } from './constants/retry-reason.constant';
import { TRANSACTION_STAGE } from './constants/transaction-stage.constant';
import { isConnectionFailure } from './is-connection-failure';
import { isRetryable } from './is-retryable';
import { resolveRetry } from './resolve-retry';

const server = (severity: string, code: string): Error => Object.assign(new Error(code), { severity, code });

describe('failure classification', () => {
  it.each([
    ['socket error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), true],
    ['Connection terminated', new Error('Connection terminated unexpectedly'), true],
    ['FATAL', server('FATAL', '25P03'), true],
    ['PANIC', server('PANIC', 'XX000'), true],
    ['class 08', server('ERROR', '08006'), true],
    ['57P01', server('ERROR', '57P01'), true],
    ['57P03', server('ERROR', '57P03'), true],
    ['query ERROR', server('ERROR', '23505'), false],
    ['ERROR in cause', Object.assign(new Error('wrapper'), { cause: server('ERROR', '40001') }), false],
    [
      'FATAL in driverError',
      Object.assign(new Error('wrapper'), { driverError: server('FATAL', '57P01') }),
      true,
    ],
  ])('isConnectionFailure: %s → %s', (_name, error, expected) => {
    expect(isConnectionFailure(error)).toBe(expected);
  });

  it.each([
    // Program errors, not network ones: retrying them as a break only wastes time.
    ['TypeError', new TypeError("Cannot read properties of undefined (reading 'x')"), false],
    ['RangeError', new RangeError('Invalid array length'), false],
    ['ReferenceError', new ReferenceError('x is not defined'), false],
    ['TypeError in cause', new Error('wrapper', { cause: new TypeError('x') }), false],
    // A FATAL on connect that a retry will not fix: role, password, database.
    ['FATAL 28P01 wrong password', server('FATAL', '28P01'), false],
    ['FATAL 28000 no login right / pg_hba', server('FATAL', '28000'), false],
    ['FATAL 3D000 no database', server('FATAL', '3D000'), false],
    // Counterparts: transient connection failures are a break, a retry is appropriate.
    ['FATAL 53300 too many connections', server('FATAL', '53300'), true],
    ['FATAL 57P03 the server is starting', server('FATAL', '57P03'), true],
    ['socket break', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), true],
  ])('isRetryable connection-before-work on BEGIN: %s → %s', (_name, error, expected) => {
    const retry = resolveRetry({ attempts: 2, on: [RETRY_REASON.connectionBeforeWork] });
    expect(isRetryable(error, TRANSACTION_STAGE.begin, retry)).toBe(expected);
  });

  it('isConnectionFailure: TypeError means "the server did not answer" (for the COMMIT outcome this is an unknown outcome, not "not written")', () => {
    expect(isConnectionFailure(new TypeError('x'))).toBe(true);
    expect(commitFailure(new TypeError('x'), { ok: false, error: new Error('x') })).toBeInstanceOf(
      CommitOutcomeUnknownError,
    );
  });

  it('commitFailure: a server answer is the refusal itself; a break + rollback of an open transaction is the refusal itself; otherwise unknown', () => {
    const rejected = server('ERROR', '23505');
    const dropped = new Error('Connection terminated unexpectedly');
    expect(commitFailure(rejected, { ok: false, error: new Error('x') })).toBe(rejected);
    const level = (value: unknown): unknown[] => [{ command: 'ROLLBACK' }, { rows: [{ level: value }] }];
    expect(commitFailure(dropped, { ok: true, notices: [], result: level('notice') })).toBe(dropped);
    expect(commitFailure(dropped, { ok: true, notices: [], result: level('WARNING') })).toBe(dropped);
    // No 25P01, but the level suppresses warnings, or could not be read: not a proof, unknown.
    const suppressed = commitFailure(dropped, { ok: true, notices: [], result: level('error') });
    expect(suppressed).toBeInstanceOf(CommitOutcomeUnknownError);
    expect((suppressed as CommitOutcomeUnknownError).detail).toContain('client_min_messages = error');
    for (const result of [undefined, [{ command: 'ROLLBACK' }], level(undefined), level(3)]) {
      expect(commitFailure(dropped, { ok: true, notices: [], result })).toBeInstanceOf(
        CommitOutcomeUnknownError,
      );
    }
    const afterNoTransaction = commitFailure(dropped, {
      ok: true,
      notices: ['25P01'],
      result: level('notice'),
    });
    expect(afterNoTransaction).toBeInstanceOf(CommitOutcomeUnknownError);
    expect((afterNoTransaction as Error).cause).toBe(dropped);
    expect(commitFailure(dropped, { ok: false, error: new Error('not queryable') })).toBeInstanceOf(
      CommitOutcomeUnknownError,
    );
  });

  it('isRetryable: by the on reasons; an unknown COMMIT outcome, never', () => {
    const defaults = resolveRetry({ attempts: 2 });
    const work = TRANSACTION_STAGE.work;
    expect(isRetryable(server('ERROR', '40001'), work, defaults)).toBe(true);
    expect(isRetryable(server('ERROR', '40P01'), work, defaults)).toBe(true);
    expect(isRetryable(server('ERROR', '55P03'), work, defaults)).toBe(false);
    expect(
      isRetryable(Object.assign(new Error('w'), { cause: server('ERROR', '40001') }), work, defaults),
    ).toBe(true);
    expect(isRetryable(new CommitOutcomeUnknownError(server('ERROR', '40001')), work, defaults)).toBe(false);
    const lock = resolveRetry({ attempts: 2, on: [RETRY_REASON.lockTimeout] });
    expect(isRetryable(server('ERROR', '55P03'), work, lock)).toBe(true);
    expect(isRetryable(server('ERROR', '40001'), work, lock)).toBe(false);
  });

  it('isRetryable: a break before the work, only at the BEGIN stage and only a break', () => {
    const retry = resolveRetry({ attempts: 2, on: [RETRY_REASON.connectionBeforeWork] });
    const dropped = new Error('Connection terminated unexpectedly');
    expect(isRetryable(dropped, TRANSACTION_STAGE.begin, retry)).toBe(true);
    expect(isRetryable(dropped, TRANSACTION_STAGE.work, retry)).toBe(false);
    expect(isRetryable(dropped, TRANSACTION_STAGE.commit, retry)).toBe(false);
    expect(isRetryable(server('ERROR', '42501'), TRANSACTION_STAGE.begin, retry)).toBe(false);
  });

  it('isRetryable: the cause chain is no deeper than five links and does not loop', () => {
    const retry = resolveRetry({ attempts: 2 });
    let deep: unknown = server('ERROR', '40001');
    for (let index = 0; index < 4; index += 1) {
      deep = Object.assign(new Error(`link ${index}`), { cause: deep });
    }
    expect(isRetryable(deep, TRANSACTION_STAGE.work, retry)).toBe(true);
    const deeper = Object.assign(new Error('sixth'), { cause: deep });
    expect(isRetryable(deeper, TRANSACTION_STAGE.work, retry)).toBe(false);
    const loop: { message: string; cause?: unknown } = { message: 'loop' };
    loop.cause = loop;
    expect(isRetryable(loop, TRANSACTION_STAGE.work, retry)).toBe(false);
  });

  it('resolveRetry: checked before connecting', () => {
    expect(resolveRetry(undefined).attempts).toBe(1);
    expect(() => resolveRetry({ attempts: 0 })).toThrow(
      'retry.attempts must be an integer greater than zero',
    );
    expect(() => resolveRetry({ attempts: 1.5 })).toThrow(
      'retry.attempts must be an integer greater than zero',
    );
    expect(() => resolveRetry({ attempts: 2, backoffMs: -1 })).toThrow(
      'retry.backoffMs must be a non-negative',
    );
    expect(() => resolveRetry({ attempts: 2, backoffMs: Number.NaN })).toThrow('retry.backoffMs');
    expect(resolveRetry({ attempts: 2, backoffMs: 0 }).backoffMs).toBe(0);
    expect(() => resolveRetry({ attempts: 2, on: [] })).toThrow('nothing to retry');
    expect(() => resolveRetry({ attempts: 2, when: 'x' as never })).toThrow('retry.when must be a function');
  });
});
