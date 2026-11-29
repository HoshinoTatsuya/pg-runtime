/** A pg pool snapshot: how many connections in total, idle, checked out and how many callers are waiting. */
export interface PoolStats {
  readonly total: number;
  readonly idle: number;
  readonly inUse: number;
  readonly waiting: number;
}
