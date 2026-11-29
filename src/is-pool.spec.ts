import { Client, Pool } from 'pg';

import { isPool } from './is-pool';
import { poolStats } from './pool-stats';
import { transactionKeepingFailure } from './transaction-keeping-failure';

/**
 * The "database over a pool" check, without a database: a client that has `connect` but
 * no pool counters must be rejected BEFORE it is touched (the README
 * promises a refusal, not the driver's "already connected" in the middle of a call).
 */
describe('isPool and the "database not over a pool" refusal', () => {
  const poolShape = { connect: () => undefined, totalCount: 0, idleCount: 0 };

  it('a pool and a pool of another pg copy (by shape): yes', () => {
    const pool = new Pool();
    try {
      expect(isPool(pool)).toBe(true);
      expect(isPool(poolShape)).toBe(true);
    } finally {
      void pool.end();
    }
  });

  it.each([
    ['a pg client', new Client()],
    ['null', null],
    ['a string', 'pool'],
    ['without connect', { totalCount: 0, idleCount: 0 }],
    ['connect is not a function', { connect: 1, totalCount: 0, idleCount: 0 }],
    ['without totalCount', { connect: () => undefined, idleCount: 0 }],
    ['without idleCount', { connect: () => undefined, totalCount: 0 }],
    ['counters as strings', { connect: () => undefined, totalCount: '0', idleCount: '0' }],
  ])('%s: no', (_name, candidate) => {
    expect(isPool(candidate)).toBe(false);
  });

  it('a database over a client: refused with a cause, the client connect is not called', async () => {
    const connect = jest.fn();
    await expect(
      transactionKeepingFailure({ $client: { connect, totalCount: 'x' } } as never, async () => 'no'),
    ).rejects.toThrow('the database must be over a pg pool');
    expect(connect).not.toHaveBeenCalled();
  });

  it('poolStats: a snapshot of the counters of a pool and of a database over it; not a pool: refused', () => {
    const fake = { connect: () => undefined, totalCount: 5, idleCount: 2, waitingCount: 7 };
    expect(poolStats(fake)).toEqual({ total: 5, idle: 2, inUse: 3, waiting: 7 });
    expect(poolStats({ $client: fake })).toEqual({ total: 5, idle: 2, inUse: 3, waiting: 7 });
    expect(() => poolStats({ $client: new Client() })).toThrow('expected a pg pool');
  });
});
