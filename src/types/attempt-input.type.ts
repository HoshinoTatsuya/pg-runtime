import type { Pool, PoolClient } from 'pg';

import type { AttemptFailure } from './attempt-failure.type';
import type { DrizzleSessionSource } from './drizzle-session-source.type';
import type { TransactionOptions } from './transaction-options.type';

/** Everything a transaction attempt gets from the checked call. */
export interface AttemptInput<T, Tx> {
  readonly pool: Pool;
  readonly source: DrizzleSessionSource | undefined;
  readonly begin: string;
  readonly settings: readonly [string, string][];
  /** Own settings reset at the end of the work (`resetAppSettings`), checked. */
  readonly appSettings: readonly string[];
  readonly work: (tx: Tx, client: PoolClient) => Promise<T>;
  readonly options: TransactionOptions;
  readonly rollbackTimeoutMs: number;
  readonly failure: AttemptFailure;
}
